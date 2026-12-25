import type pg from "pg";
import type { Product, ProductVariant } from "../domain/product.js";
import { publishEvent } from "../events/outbox.js";

// Repository layer: parameterized SQL only ($1, $2, ...), never interpolation.
// Search text is also bound as a parameter (plainto_tsquery), so user input
// can never break out into SQL or tsquery syntax.

type Row = Record<string, unknown>;

function toProduct(r: Row): Product {
  return {
    id: r.id as string,
    storeId: r.store_id as string,
    categoryId: r.category_id as string,
    brandId: (r.brand_id as string | null) ?? null,
    slug: r.slug as string,
    title: r.title as string,
    description: r.description as string,
    status: r.status as Product["status"],
    priceMinor: Number(r.price_minor),
    compareAtPriceMinor:
      r.compare_at_price_minor == null ? null : Number(r.compare_at_price_minor),
    currency: r.currency as string,
    createdAt: r.created_at as Date,
    updatedAt: r.updated_at as Date,
  };
}

const PRODUCT_COLUMNS =
  "id, store_id, category_id, brand_id, slug, title, description, status, " +
  "price_minor, compare_at_price_minor, currency, created_at, updated_at";

export class ProductRepository {
  constructor(private readonly pool: pg.Pool) {}

  async getProduct(productId: string): Promise<Product | null> {
    const { rows } = await this.pool.query(
      `SELECT ${PRODUCT_COLUMNS} FROM products WHERE id = $1`,
      [productId],
    );
    return rows[0] ? toProduct(rows[0]) : null;
  }

  /**
   * Server-side price lookup for cart/order at checkout. This - never a
   * client-sent value - is what gets charged.
   */
  async getServerSidePrice(
    productId: string,
    variantId?: string,
  ): Promise<{ priceMinor: number; currency: string } | null> {
    const { rows } = await this.pool.query(
      `SELECT COALESCE(v.price_minor, p.price_minor) AS price_minor, p.currency
         FROM products p
         LEFT JOIN product_variants v
           ON v.id = $2 AND v.product_id = p.id AND v.is_active
        WHERE p.id = $1 AND p.status = 'active'`,
      [productId, variantId ?? null],
    );
    if (!rows[0]) return null;
    return { priceMinor: Number(rows[0].price_minor), currency: rows[0].currency as string };
  }

  async listByStore(storeId: string, limit: number, offset: number): Promise<Product[]> {
    const { rows } = await this.pool.query(
      `SELECT ${PRODUCT_COLUMNS} FROM products
        WHERE store_id = $1 AND status = 'active'
        ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
      [storeId, Math.min(limit, 50), Math.max(offset, 0)],
    );
    return rows.map(toProduct);
  }

  async listByCategory(categoryId: string, limit: number, offset: number): Promise<Product[]> {
    const { rows } = await this.pool.query(
      `SELECT ${PRODUCT_COLUMNS} FROM products
        WHERE category_id = $1 AND status = 'active'
        ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
      [categoryId, Math.min(limit, 50), Math.max(offset, 0)],
    );
    return rows.map(toProduct);
  }

  /**
   * Phase 1 search: Postgres full-text over title + description, ranked.
   * Phase 2 replaces this with Elasticsearch (search-service) fed by
   * product.created / product.updated events; this method stays as fallback.
   */
  async search(queryText: string, limit: number, offset: number): Promise<Product[]> {
    const { rows } = await this.pool.query(
      `SELECT ${PRODUCT_COLUMNS},
              ts_rank(search_vector, plainto_tsquery('simple', $1)) AS rank
         FROM products
        WHERE status = 'active'
          AND search_vector @@ plainto_tsquery('simple', $1)
        ORDER BY rank DESC, created_at DESC
        LIMIT $2 OFFSET $3`,
      [queryText, Math.min(limit, 50), Math.max(offset, 0)],
    );
    return rows.map(toProduct);
  }

  /** Create product + product.created event, atomically via outbox. */
  async createProduct(input: Omit<Product, "id" | "createdAt" | "updatedAt">): Promise<Product> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        `INSERT INTO products
           (store_id, category_id, brand_id, slug, title, description,
            status, price_minor, compare_at_price_minor, currency)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         RETURNING ${PRODUCT_COLUMNS}`,
        [
          input.storeId, input.categoryId, input.brandId, input.slug,
          input.title, input.description, input.status, input.priceMinor,
          input.compareAtPriceMinor, input.currency,
        ],
      );
      const product = toProduct(rows[0]);
      await publishEvent(client, {
        type: "product.created",
        aggregateId: product.id,
        payload: {
          productId: product.id, storeId: product.storeId,
          categoryId: product.categoryId, title: product.title,
          priceMinor: product.priceMinor, currency: product.currency,
        },
      });
      await client.query("COMMIT");
      return product;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  /** Update mutable fields + product.updated (and price.changed) events. */
  async updateProduct(
    productId: string,
    patch: Partial<Pick<Product, "title" | "description" | "status" | "priceMinor" | "compareAtPriceMinor">>,
  ): Promise<Product | null> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const before = await client.query(
        `SELECT price_minor FROM products WHERE id = $1 FOR UPDATE`,
        [productId],
      );
      if (!before.rows[0]) {
        await client.query("ROLLBACK");
        return null;
      }
      const { rows } = await client.query(
        `UPDATE products SET
           title = COALESCE($2, title),
           description = COALESCE($3, description),
           status = COALESCE($4, status),
           price_minor = COALESCE($5, price_minor),
           compare_at_price_minor = $6,
           updated_at = now()
         WHERE id = $1
         RETURNING ${PRODUCT_COLUMNS}`,
        [
          productId, patch.title ?? null, patch.description ?? null,
          patch.status ?? null, patch.priceMinor ?? null,
          patch.compareAtPriceMinor ?? null,
        ],
      );
      const product = toProduct(rows[0]);
      await publishEvent(client, {
        type: "product.updated",
        aggregateId: product.id,
        payload: { productId: product.id, storeId: product.storeId },
      });
      if (patch.priceMinor !== undefined &&
          Number(before.rows[0].price_minor) !== patch.priceMinor) {
        await publishEvent(client, {
          type: "product.price.changed",
          aggregateId: product.id,
          payload: {
            productId: product.id,
            oldPriceMinor: Number(before.rows[0].price_minor),
            newPriceMinor: patch.priceMinor,
            currency: product.currency,
          },
        });
      }
      await client.query("COMMIT");
      return product;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async listVariants(productId: string): Promise<ProductVariant[]> {
    const { rows } = await this.pool.query(
      `SELECT id, product_id, sku, attributes, price_minor, is_active
         FROM product_variants WHERE product_id = $1 AND is_active
         ORDER BY sku ASC`,
      [productId],
    );
    return rows.map((r) => ({
      id: r.id as string,
      productId: r.product_id as string,
      sku: r.sku as string,
      attributes: r.attributes as Record<string, string>,
      priceMinor: r.price_minor == null ? null : Number(r.price_minor),
      isActive: r.is_active as boolean,
    }));
  }
}
