import {
  assertValidPriceMinor,
  type Category,
  type ProductStatus,
} from "../domain/product.js";
import { makeEnvelope, type EventPublisher } from "../events/publisher.js";
import {
  hasAnyPermission,
  isPlatformAdmin,
  requireCaller,
  type CallerContext,
  type Page,
} from "../grpc/context.js";
import { conflict, forbidden, notFound, validation } from "../grpc/errors.js";
import type {
  PriceItem,
  ProductPatch,
  ProductRepositoryInterface,
  ProductSort,
  ProductWithVariants,
  VariantInput,
} from "../repository/types.js";

// Service layer: authorization + validation, then repository.
// Store scope comes from caller metadata claims (x-store-ids +
// x-permissions, verified by store-service/gateway): product writes need
// membership of the product's store with product:create/update/delete.
// Prices are set by the seller on their own product and read back
// server-side via GetPrices; a buyer/checkout price is never accepted.

export interface MoneyInput {
  amountMinor: number;
  currency: string;
}

export interface VariantRequest {
  sku: string;
  name?: string;
  options?: Record<string, string>;
  price?: MoneyInput;
  compareAtPrice?: MoneyInput;
}

function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

function assertSlug(slug: string): void {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || slug.length > 80) {
    throw validation("slug must be lowercase kebab-case, max 80 chars");
  }
}

function assertMoney(money: MoneyInput, field: string): void {
  try {
    assertValidPriceMinor(money.amountMinor);
  } catch {
    throw validation(`${field}.amount_minor must be a non-negative integer`);
  }
  if (money.currency && !/^[A-Z]{3}$/.test(money.currency)) {
    throw validation(`${field}.currency must be an ISO 4217 code`);
  }
}

export class ProductService {
  constructor(
    private readonly repo: ProductRepositoryInterface,
    private readonly publisher: EventPublisher,
    private readonly opts: {
      producer?: string;
      publishDirect?: boolean;
      defaultCurrency?: string;
    } = {},
  ) {}

  private async emit(eventType: string, payload: Record<string, unknown>): Promise<void> {
    if (!this.opts.publishDirect) return; // Postgres: outbox + relay instead
    await this.publisher.publish(
      makeEnvelope(this.opts.producer ?? "product-service", eventType, payload),
    );
  }

  private assertStorePermission(
    caller: CallerContext,
    storeId: string,
    permission: "product:create" | "product:update" | "product:delete",
  ): void {
    requireCaller(caller);
    if (isPlatformAdmin(caller)) return;
    if (caller.storeIds.has(storeId) && hasAnyPermission(caller, permission)) return;
    throw forbidden(`Missing store permission: ${permission} for store ${storeId}`);
  }

  private assertActor(caller: CallerContext, actorUserId: string | undefined): void {
    requireCaller(caller);
    if (actorUserId && actorUserId !== caller.userId && !isPlatformAdmin(caller)) {
      throw forbidden("actor_user_id does not match caller identity");
    }
  }

  private toVariantInputs(
    variants: VariantRequest[] | undefined,
    currency: string,
  ): VariantInput[] {
    const seenSkus = new Set<string>();
    return (variants ?? []).map((variant) => {
      const sku = variant.sku?.trim();
      if (!sku) throw validation("variant.sku is required");
      if (seenSkus.has(sku)) throw validation(`Duplicate variant sku: ${sku}`);
      seenSkus.add(sku);
      if (variant.price) {
        assertMoney(variant.price, "variant.price");
        if (variant.price.currency && variant.price.currency !== currency) {
          throw validation("variant.price.currency must match product currency");
        }
      }
      if (variant.compareAtPrice) assertMoney(variant.compareAtPrice, "variant.compare_at_price");
      return {
        sku,
        name: variant.name ?? "",
        attributes: variant.options ?? {},
        priceMinor: variant.price ? variant.price.amountMinor : null,
        compareAtPriceMinor: variant.compareAtPrice
          ? variant.compareAtPrice.amountMinor
          : null,
      };
    });
  }

  async createProduct(
    caller: CallerContext,
    input: {
      actorUserId?: string;
      storeId: string;
      categoryId: string;
      brand?: string;
      name: string;
      slug?: string;
      description?: string;
      price: MoneyInput;
      compareAtPrice?: MoneyInput;
      variants?: VariantRequest[];
      imageUrls?: string[];
      attributes?: Record<string, string>;
    },
  ): Promise<ProductWithVariants> {
    this.assertActor(caller, input.actorUserId);
    if (!input.storeId) throw validation("store_id is required");
    this.assertStorePermission(caller, input.storeId, "product:create");
    const name = input.name?.trim();
    if (!name || name.length > 200) throw validation("name must be 1-200 characters");
    if (!input.categoryId) throw validation("category_id is required");
    if (!(await this.repo.getCategory(input.categoryId))) {
      throw validation("category_id does not exist");
    }
    assertMoney(input.price, "price");
    if (input.compareAtPrice) assertMoney(input.compareAtPrice, "compare_at_price");
    const currency = input.price.currency || this.opts.defaultCurrency || "BDT";
    const slug = input.slug?.trim() || slugify(name);
    assertSlug(slug);
    if (await this.repo.getProductByStoreSlug(input.storeId, slug)) {
      throw conflict(`Product slug already exists in this store: ${slug}`);
    }
    const created = await this.repo.createProduct({
      storeId: input.storeId,
      categoryId: input.categoryId,
      brand: input.brand ?? "",
      slug,
      title: name,
      description: input.description ?? "",
      status: "draft", // CreateProduct has no status field; activate via update
      priceMinor: input.price.amountMinor,
      compareAtPriceMinor: input.compareAtPrice ? input.compareAtPrice.amountMinor : null,
      currency,
      imageUrls: input.imageUrls ?? [],
      attributes: input.attributes ?? {},
      variants: this.toVariantInputs(input.variants, currency),
    });
    const p = created.product;
    // Payload matches master/contracts/events/product.created.json.
    await this.emit("product.created", {
      productId: p.id,
      storeId: p.storeId,
      categoryId: p.categoryId,
      name: p.title,
      slug: p.slug,
      priceMinor: p.priceMinor,
      currency: p.currency,
      status: p.status,
    });
    return created;
  }

  private assertVisible(caller: CallerContext, found: ProductWithVariants): void {
    if (found.product.status === "active" || isPlatformAdmin(caller)) return;
    if (caller.storeIds.has(found.product.storeId)) return;
    throw notFound("Product");
  }

  async getProduct(caller: CallerContext, productId: string): Promise<ProductWithVariants> {
    if (!productId) throw validation("product_id is required");
    const found = await this.repo.getProduct(productId);
    if (!found) throw notFound("Product");
    this.assertVisible(caller, found);
    return found;
  }

  async getProductBySlug(caller: CallerContext, slug: string): Promise<ProductWithVariants> {
    if (!slug) throw validation("slug is required");
    const found = await this.repo.getProductBySlug(slug);
    if (!found) throw notFound("Product");
    this.assertVisible(caller, found);
    return found;
  }

  async listProducts(
    caller: CallerContext,
    opts: {
      storeId?: string;
      categoryId?: string;
      search?: string;
      status?: ProductStatus;
      minPrice?: MoneyInput;
      maxPrice?: MoneyInput;
      sortBy?: string;
      page: Page;
    },
  ): Promise<{ products: ProductWithVariants[]; total: number }> {
    const sort = (opts.sortBy || "newest") as ProductSort;
    if (!["newest", "price_asc", "price_desc", "name"].includes(sort)) {
      throw validation("sort_by must be newest, price_asc, price_desc or name");
    }
    if (opts.minPrice) assertMoney(opts.minPrice, "min_price");
    if (opts.maxPrice) assertMoney(opts.maxPrice, "max_price");
    // Non-active products are visible only to admins and to members of the
    // filtered store; everyone else sees active products only.
    const privileged =
      isPlatformAdmin(caller) ||
      (!!opts.storeId && caller.storeIds.has(opts.storeId));
    const status = privileged ? opts.status : "active";
    return this.repo.listProducts({
      storeId: opts.storeId || undefined,
      categoryId: opts.categoryId || undefined,
      search: opts.search || undefined,
      status,
      minPriceMinor: opts.minPrice?.amountMinor,
      maxPriceMinor: opts.maxPrice?.amountMinor,
      sort,
      limit: opts.page.limit,
      offset: opts.page.offset,
    });
  }

  async updateProduct(
    caller: CallerContext,
    input: {
      actorUserId?: string;
      productId: string;
      categoryId?: string;
      brand?: string;
      name?: string;
      description?: string;
      status?: ProductStatus;
      price?: MoneyInput;
      compareAtPrice?: MoneyInput;
      variants?: VariantRequest[];
      imageUrls?: string[];
      attributes?: Record<string, string>;
    },
  ): Promise<ProductWithVariants> {
    this.assertActor(caller, input.actorUserId);
    if (!input.productId) throw validation("product_id is required");
    const existing = await this.repo.getProduct(input.productId);
    if (!existing) throw notFound("Product");
    this.assertStorePermission(caller, existing.product.storeId, "product:update");
    if (input.categoryId && !(await this.repo.getCategory(input.categoryId))) {
      throw validation("category_id does not exist");
    }
    if (input.name !== undefined && (!input.name.trim() || input.name.length > 200)) {
      throw validation("name must be 1-200 characters");
    }
    if (input.price) assertMoney(input.price, "price");
    if (input.compareAtPrice) assertMoney(input.compareAtPrice, "compare_at_price");
    const currency =
      input.price?.currency || existing.product.currency;
    const patch: ProductPatch = {
      categoryId: input.categoryId,
      brand: input.brand,
      title: input.name?.trim(),
      description: input.description,
      status: input.status,
      priceMinor: input.price?.amountMinor,
      compareAtPriceMinor: input.compareAtPrice
        ? input.compareAtPrice.amountMinor
        : undefined,
      currency: input.price?.currency || undefined,
      imageUrls: input.imageUrls,
      attributes: input.attributes,
      variants:
        input.variants && input.variants.length > 0
          ? this.toVariantInputs(input.variants, currency)
          : undefined,
    };
    const changedFields = Object.entries({
      categoryId: patch.categoryId,
      brand: patch.brand,
      name: patch.title,
      description: patch.description,
      status: patch.status,
      priceMinor: patch.priceMinor,
      compareAtPriceMinor: patch.compareAtPriceMinor,
      imageUrls: patch.imageUrls,
      attributes: patch.attributes,
      variants: patch.variants,
    })
      .filter(([, value]) => value !== undefined)
      .map(([field]) => field);
    const updated = await this.repo.updateProduct(input.productId, patch, changedFields);
    if (!updated) throw notFound("Product");
    const p = updated.product;
    // Payload matches master/contracts/events/product.updated.json.
    await this.emit("product.updated", {
      productId: p.id,
      storeId: p.storeId,
      categoryId: p.categoryId,
      name: p.title,
      slug: p.slug,
      priceMinor: p.priceMinor,
      currency: p.currency,
      status: p.status,
      changedFields,
    });
    if (
      patch.priceMinor !== undefined &&
      patch.priceMinor !== existing.product.priceMinor
    ) {
      await this.emit("product.price.changed", {
        productId: p.id,
        oldPriceMinor: existing.product.priceMinor,
        newPriceMinor: patch.priceMinor,
        currency: p.currency,
      });
    }
    return updated;
  }

  async deleteProduct(
    caller: CallerContext,
    actorUserId: string | undefined,
    productId: string,
  ): Promise<void> {
    this.assertActor(caller, actorUserId);
    if (!productId) throw validation("product_id is required");
    const existing = await this.repo.getProduct(productId);
    if (!existing) throw notFound("Product");
    this.assertStorePermission(caller, existing.product.storeId, "product:delete");
    await this.repo.deleteProduct(productId);
  }

  private assertCategoryAdmin(caller: CallerContext, permission: string): void {
    requireCaller(caller);
    if (isPlatformAdmin(caller) || hasAnyPermission(caller, permission)) return;
    throw forbidden(`Missing permission: ${permission} (admin only)`);
  }

  async createCategory(
    caller: CallerContext,
    input: { parentCategoryId?: string; name: string; slug?: string; sortOrder?: number },
  ): Promise<Category> {
    this.assertCategoryAdmin(caller, "category:create");
    const name = input.name?.trim();
    if (!name) throw validation("name is required");
    const slug = input.slug?.trim() || slugify(name);
    assertSlug(slug);
    if (input.parentCategoryId && !(await this.repo.getCategory(input.parentCategoryId))) {
      throw validation("parent_category_id does not exist");
    }
    if (await this.repo.getCategoryBySlug(slug)) {
      throw conflict(`Category slug already exists: ${slug}`);
    }
    return this.repo.createCategory({
      parentId: input.parentCategoryId || null,
      name,
      slug,
      sortOrder: input.sortOrder ?? 0,
    });
  }

  async updateCategory(
    caller: CallerContext,
    input: {
      categoryId: string;
      parentCategoryId?: string;
      name?: string;
      sortOrder?: number;
      isActive?: boolean;
    },
  ): Promise<Category> {
    this.assertCategoryAdmin(caller, "category:update");
    if (!input.categoryId) throw validation("category_id is required");
    if (
      input.parentCategoryId &&
      !(await this.repo.getCategory(input.parentCategoryId))
    ) {
      throw validation("parent_category_id does not exist");
    }
    const updated = await this.repo.updateCategory(input.categoryId, {
      // Empty parent in proto means "leave unchanged" here; clearing a
      // parent to top-level is not expressible in the current contract.
      parentId: input.parentCategoryId || undefined,
      name: input.name?.trim() || undefined,
      sortOrder: input.sortOrder,
      isActive: input.isActive,
    });
    if (!updated) throw notFound("Category");
    return updated;
  }

  async listCategories(opts: {
    parentCategoryId?: string;
    onlyActive: boolean;
  }): Promise<Category[]> {
    return this.repo.listCategories({
      parentId: opts.parentCategoryId || undefined,
      onlyActive: opts.onlyActive,
    });
  }

  /**
   * Batch server-side price lookup for checkout (order-service). Prices
   * come only from stored product/variant data; nothing in the request can
   * influence the amount. Internal callers should present an identity.
   */
  async getPrices(
    caller: CallerContext,
    productIds: string[],
    variantIds: string[],
  ): Promise<PriceItem[]> {
    requireCaller(caller);
    if (productIds.length === 0 && variantIds.length === 0) {
      throw validation("product_ids or variant_ids is required");
    }
    if (productIds.length + variantIds.length > 200) {
      throw validation("too many ids in one GetPrices request (max 200)");
    }
    return this.repo.getPrices(productIds.filter(Boolean), variantIds.filter(Boolean));
  }
}
