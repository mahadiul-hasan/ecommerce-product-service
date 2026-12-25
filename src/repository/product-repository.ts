import type pg from "pg";
import type { Category, Product, ProductVariant } from "../domain/product.js";
import { publishEvent } from "../events/outbox.js";
import { resolvePrices } from "./prices.js";
import type {
  CreateProductInput,
  PriceItem,
  ProductPatch,
  ProductRepositoryInterface,
  ProductSort,
  ProductWithVariants,
  VariantInput,
} from "./types.js";

// Repository layer: parameterized SQL only ($1, $2, ...), never interpolation.
// Search text is also bound as a parameter (plainto_tsquery), so user input
// can never break out into SQL or tsquery syntax. Events go to the
// transactional outbox in the same transaction as the write.

type Row = Record<string, unknown>;

function toProduct(r: Row): Product {
  return {
    id: r.id as string,
    storeId: r.store_id as string,
    categoryId: r.category_id as string,
    brandId: (r.brand_id as string | null) ?? null,
    brand: (r.brand as string | null) ?? "",
    slug: r.slug as string,
    title: r.title as string,
    description: r.description as string,
    status: r.status as Product["status"],
    priceMinor: Number(r.price_minor),
    compareAtPriceMinor:
      r.compare_at_price_minor == null ? null : Number(r.compare_at_price_minor),
    currency: r.currency as string,
    imageUrls: Array.isArray(r.image_urls) ? (r.image_urls as string[]) : [],
    attributes:
      r.attributes && typeof r.attributes === "object"
        ? (r.attributes as Record<string, string>)
        : {},
    createdAt: r.created_at as Date,
    updatedAt: r.updated_at as Date,
  };
}

function toVariant(r: Row): ProductVariant {
  return {
    id: r.id as string,
    productId: r.product_id as string,
    sku: r.sku as string,
    name: (r.name as string | null) ?? "",
    attributes: (r.attributes as Record<string, string>) ?? {},
    priceMinor: r.price_minor == null ? null : Number(r.price_minor),
    compareAtPriceMinor:
      r.compare_at_price_minor == null ? null : Number(r.compare_at_price_minor),
    isActive: r.is_active as boolean,
  };
}

function toCategory(r: Row): Category {
  return {
    id: r.id as string,
    parentId: (r.parent_id as string | null) ?? null,
    slug: r.slug as string,
    name: r.name as string,
    sortOrder: (r.sort_order as number | null) ?? 0,
    isActive: (r.is_active as boolean | null) ?? true,
  };
}

const PRODUCT_COLUMNS =
  "id, store_id, category_id, brand_id, brand, slug, title, description, status, " +
  "price_minor, compare_at_price_minor, currency, image_urls, attributes, created_at, updated_at";
const VARIANT_COLUMNS =
  "id, product_id, sku, name, attributes, price_minor, compare_at_price_minor, is_active";
const CATEGORY_COLUMNS = "id, parent_id, slug, name, sort_order, is_active";

export class ProductRepository implements ProductRepositoryInterface {
  constructor(private readonly pool: pg.Pool) {}

  private async attachVariants(products: Product[]): Promise<ProductWithVariants[]> {
    if (products.length === 0) return [];
    const { rows } = await this.pool.query(
      `SELECT ${VARIANT_COLUMNS} FROM product_variants
        WHERE product_id = ANY($1::uuid[]) AND is_active ORDER BY sku ASC`,
      [products.map((p) => p.id)],
    );
    const byProduct = new Map<string, ProductVariant[]>();
    for (const row of rows) {
      const variant = toVariant(row);
      const list = byProduct.get(variant.productId) ?? [];
      list.push(variant);
      byProduct.set(variant.productId, list);
    }
    return products.map((product) => ({ product, variants: byProduct.get(product.id) ?? [] }));
  }

  private async insertVariants(
    client: pg.PoolClient,
    productId: string,
    variants: VariantInput[],
  ): Promise<void> {
    for (const variant of variants) {
      await client.query(
        `INSERT INTO product_variants
           (product_id, sku, name, attributes, price_minor, compare_at_price_minor)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6)`,
        [
          productId,
          variant.sku,
          variant.name,
          JSON.stringify(variant.attributes),
          variant.priceMinor,
          variant.compareAtPriceMinor,
        ],
      );
    }
  }

  async getProduct(productId: string): Promise<ProductWithVariants | null> {
    const { rows } = await this.pool.query(
      `SELECT ${PRODUCT_COLUMNS} FROM products WHERE id = $1`,
      [productId],
    );
    if (!rows[0]) return null;
    return (await this.attachVariants([toProduct(rows[0])]))[0] ?? null;
  }

  async getProductBySlug(slug: string): Promise<ProductWithVariants | null> {
    // Slug is unique per store, not globally; earliest match wins.
    const { rows } = await this.pool.query(
      `SELECT ${PRODUCT_COLUMNS} FROM products WHERE slug = $1
        ORDER BY created_at ASC LIMIT 1`,
      [slug],
    );
    if (!rows[0]) return null;
    return (await this.attachVariants([toProduct(rows[0])]))[0] ?? null;
  }

  async getProductByStoreSlug(
    storeId: string,
    slug: string,
  ): Promise<ProductWithVariants | null> {
    const { rows } = await this.pool.query(
      `SELECT ${PRODUCT_COLUMNS} FROM products WHERE store_id = $1 AND slug = $2`,
      [storeId, slug],
    );
    if (!rows[0]) return null;
    return (await this.attachVariants([toProduct(rows[0])]))[0] ?? null;
  }

  async listProducts(opts: {
    storeId?: string;
    categoryId?: string;
    search?: string;
    status?: Product["status"];
    minPriceMinor?: number;
    maxPriceMinor?: number;
    sort: ProductSort;
    limit: number;
    offset: number;
  }): Promise<{ products: ProductWithVariants[]; total: number }> {
    const orderBy = {
      newest: "created_at DESC",
      price_asc: "price_minor ASC",
      price_desc: "price_minor DESC",
      name: "title ASC",
    }[opts.sort];
    const { rows } = await this.pool.query(
      `SELECT ${PRODUCT_COLUMNS}, count(*) OVER () AS total_count
         FROM products
        WHERE ($1::uuid IS NULL OR store_id = $1)
          AND ($2::uuid IS NULL OR category_id = $2)
          AND ($3::text IS NULL OR status = $3)
          AND ($4::bigint IS NULL OR price_minor >= $4)
          AND ($5::bigint IS NULL OR price_minor <= $5)
          AND ($6::text IS NULL OR search_vector @@ plainto_tsquery('simple', $6))
        ORDER BY ${orderBy}
        LIMIT $7 OFFSET $8`,
      [
        opts.storeId ?? null,
        opts.categoryId ?? null,
        opts.status ?? null,
        opts.minPriceMinor ?? null,
        opts.maxPriceMinor ?? null,
        opts.search ?? null,
        opts.limit,
        opts.offset,
      ],
    );
    return {
      products: await this.attachVariants(rows.map(toProduct)),
      total: rows[0] ? Number(rows[0].total_count) : 0,
    };
  }

  async listByStore(storeId: string, limit: number, offset: number): Promise<Product[]> {
    const { products } = await this.listProducts({
      storeId, status: "active", sort: "newest", limit, offset,
    });
    return products.map((p) => p.product);
  }

  async listByCategory(categoryId: string, limit: number, offset: number): Promise<Product[]> {
    const { products } = await this.listProducts({
      categoryId, status: "active", sort: "newest", limit, offset,
    });
    return products.map((p) => p.product);
  }

  /** Phase 1 full-text search (Elasticsearch replaces this later). */
  async search(queryText: string, limit: number, offset: number): Promise<Product[]> {
    const { products } = await this.listProducts({
      search: queryText, status: "active", sort: "newest", limit, offset,
    });
    return products.map((p) => p.product);
  }

  /**
   * Server-side price lookup for cart/order at checkout. This - never a
   * client-sent value - is what gets charged.
   */
  async getServerSidePrice(
    productId: string,
    variantId?: string,
  ): Promise<{ priceMinor: number; currency: string } | null> {
    const [item] = await this.getPrices([productId], variantId ? [variantId] : []);
    if (!item || !item.purchasable) return null;
    return { priceMinor: item.priceMinor, currency: item.currency };
  }

  async getPrices(productIds: string[], variantIds: string[]): Promise<PriceItem[]> {
    const variantsById = new Map<string, ProductVariant>();
    if (variantIds.length > 0) {
      const { rows } = await this.pool.query(
        `SELECT ${VARIANT_COLUMNS} FROM product_variants WHERE id = ANY($1::uuid[])`,
        [variantIds],
      );
      for (const row of rows) {
        const variant = toVariant(row);
        variantsById.set(variant.id, variant);
      }
    }
    const neededProductIds = [
      ...new Set([
        ...productIds,
        ...[...variantsById.values()].map((v) => v.productId),
      ]),
    ];
    const productsById = new Map<string, Product>();
    if (neededProductIds.length > 0) {
      const { rows } = await this.pool.query(
        `SELECT ${PRODUCT_COLUMNS} FROM products WHERE id = ANY($1::uuid[])`,
        [neededProductIds],
      );
      for (const row of rows) {
        const product = toProduct(row);
        productsById.set(product.id, product);
      }
    }
    return resolvePrices(productIds, variantIds, productsById, variantsById);
  }

  /** Create product + variants + product.created event, atomically. */
  async createProduct(input: CreateProductInput): Promise<ProductWithVariants> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        `INSERT INTO products
           (store_id, category_id, brand, slug, title, description, status,
            price_minor, compare_at_price_minor, currency, image_urls, attributes)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12::jsonb)
         RETURNING ${PRODUCT_COLUMNS}`,
        [
          input.storeId,
          input.categoryId,
          input.brand,
          input.slug,
          input.title,
          input.description,
          input.status,
          input.priceMinor,
          input.compareAtPriceMinor,
          input.currency,
          JSON.stringify(input.imageUrls),
          JSON.stringify(input.attributes),
        ],
      );
      const product = toProduct(rows[0]);
      await this.insertVariants(client, product.id, input.variants);
      // Payload matches master/contracts/events/product.created.json.
      await publishEvent(client, {
        type: "product.created",
        aggregateId: product.id,
        payload: {
          productId: product.id,
          storeId: product.storeId,
          categoryId: product.categoryId,
          name: product.title,
          slug: product.slug,
          priceMinor: product.priceMinor,
          currency: product.currency,
          status: product.status,
        },
      });
      await client.query("COMMIT");
      return (await this.getProduct(product.id))!;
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
    patch: ProductPatch,
    changedFields: string[],
  ): Promise<ProductWithVariants | null> {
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
           category_id = COALESCE($2, category_id),
           brand = COALESCE($3, brand),
           title = COALESCE($4, title),
           description = COALESCE($5, description),
           status = COALESCE($6, status),
           price_minor = COALESCE($7, price_minor),
           compare_at_price_minor = COALESCE($8, compare_at_price_minor),
           currency = COALESCE($9, currency),
           image_urls = COALESCE($10::jsonb, image_urls),
           attributes = COALESCE($11::jsonb, attributes),
           updated_at = now()
         WHERE id = $1
         RETURNING ${PRODUCT_COLUMNS}`,
        [
          productId,
          patch.categoryId ?? null,
          patch.brand ?? null,
          patch.title ?? null,
          patch.description ?? null,
          patch.status ?? null,
          patch.priceMinor ?? null,
          patch.compareAtPriceMinor ?? null,
          patch.currency ?? null,
          patch.imageUrls ? JSON.stringify(patch.imageUrls) : null,
          patch.attributes ? JSON.stringify(patch.attributes) : null,
        ],
      );
      const product = toProduct(rows[0]);
      if (patch.variants) {
        await client.query(`DELETE FROM product_variants WHERE product_id = $1`, [productId]);
        await this.insertVariants(client, productId, patch.variants);
      }
      // Payload matches master/contracts/events/product.updated.json.
      await publishEvent(client, {
        type: "product.updated",
        aggregateId: product.id,
        payload: {
          productId: product.id,
          storeId: product.storeId,
          categoryId: product.categoryId,
          name: product.title,
          slug: product.slug,
          priceMinor: product.priceMinor,
          currency: product.currency,
          status: product.status,
          changedFields,
        },
      });
      if (
        patch.priceMinor !== undefined &&
        Number(before.rows[0].price_minor) !== patch.priceMinor
      ) {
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
      return (await this.getProduct(productId))!;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async deleteProduct(productId: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `DELETE FROM products WHERE id = $1`,
      [productId],
    );
    return (rowCount ?? 0) > 0;
  }

  async createCategory(input: {
    parentId: string | null;
    name: string;
    slug: string;
    sortOrder: number;
  }): Promise<Category> {
    const { rows } = await this.pool.query(
      `INSERT INTO categories (parent_id, name, slug, sort_order)
       VALUES ($1, $2, $3, $4) RETURNING ${CATEGORY_COLUMNS}`,
      [input.parentId, input.name, input.slug, input.sortOrder],
    );
    return toCategory(rows[0]);
  }

  async updateCategory(
    categoryId: string,
    patch: { parentId?: string | null; name?: string; sortOrder?: number; isActive?: boolean },
  ): Promise<Category | null> {
    const { rows } = await this.pool.query(
      `UPDATE categories SET
         parent_id = CASE WHEN $2::boolean THEN $3 ELSE parent_id END,
         name = COALESCE($4, name),
         sort_order = COALESCE($5, sort_order),
         is_active = COALESCE($6, is_active)
       WHERE id = $1
       RETURNING ${CATEGORY_COLUMNS}`,
      [
        categoryId,
        patch.parentId !== undefined,
        patch.parentId ?? null,
        patch.name ?? null,
        patch.sortOrder ?? null,
        patch.isActive ?? null,
      ],
    );
    return rows[0] ? toCategory(rows[0]) : null;
  }

  async getCategory(categoryId: string): Promise<Category | null> {
    const { rows } = await this.pool.query(
      `SELECT ${CATEGORY_COLUMNS} FROM categories WHERE id = $1`,
      [categoryId],
    );
    return rows[0] ? toCategory(rows[0]) : null;
  }

  async getCategoryBySlug(slug: string): Promise<Category | null> {
    const { rows } = await this.pool.query(
      `SELECT ${CATEGORY_COLUMNS} FROM categories WHERE slug = $1`,
      [slug],
    );
    return rows[0] ? toCategory(rows[0]) : null;
  }

  async listCategories(opts: { parentId?: string; onlyActive: boolean }): Promise<Category[]> {
    const { rows } = await this.pool.query(
      `SELECT ${CATEGORY_COLUMNS} FROM categories
        WHERE ($1::uuid IS NULL OR parent_id = $1)
          AND (NOT $2::boolean OR is_active)
        ORDER BY sort_order ASC, name ASC`,
      [opts.parentId ?? null, opts.onlyActive],
    );
    return rows.map(toCategory);
  }

  async listVariants(productId: string): Promise<ProductVariant[]> {
    const { rows } = await this.pool.query(
      `SELECT ${VARIANT_COLUMNS} FROM product_variants
        WHERE product_id = $1 AND is_active ORDER BY sku ASC`,
      [productId],
    );
    return rows.map(toVariant);
  }
}
