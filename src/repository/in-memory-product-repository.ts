import { randomUUID } from "node:crypto";
import type { Category, Product, ProductVariant } from "../domain/product.js";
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

// In-memory repository for standalone dev/test mode (no DATABASE_URL).

export class InMemoryProductRepository implements ProductRepositoryInterface {
  private products = new Map<string, Product>();
  private variants = new Map<string, ProductVariant>();
  private categories = new Map<string, Category>();

  private withVariants(product: Product): ProductWithVariants {
    return {
      product: { ...product, imageUrls: [...product.imageUrls], attributes: { ...product.attributes } },
      variants: [...this.variants.values()]
        .filter((v) => v.productId === product.id && v.isActive)
        .map((v) => ({ ...v, attributes: { ...v.attributes } })),
    };
  }

  private makeVariants(productId: string, inputs: VariantInput[]): ProductVariant[] {
    return inputs.map((input) => ({
      id: randomUUID(),
      productId,
      sku: input.sku,
      name: input.name,
      attributes: { ...input.attributes },
      priceMinor: input.priceMinor,
      compareAtPriceMinor: input.compareAtPriceMinor,
      isActive: true,
    }));
  }

  async createProduct(input: CreateProductInput): Promise<ProductWithVariants> {
    const now = new Date();
    const product: Product = {
      id: randomUUID(),
      storeId: input.storeId,
      categoryId: input.categoryId,
      brandId: null,
      brand: input.brand,
      slug: input.slug,
      title: input.title,
      description: input.description,
      status: input.status,
      priceMinor: input.priceMinor,
      compareAtPriceMinor: input.compareAtPriceMinor,
      currency: input.currency,
      imageUrls: [...input.imageUrls],
      attributes: { ...input.attributes },
      createdAt: now,
      updatedAt: now,
    };
    this.products.set(product.id, product);
    for (const variant of this.makeVariants(product.id, input.variants)) {
      this.variants.set(variant.id, variant);
    }
    return this.withVariants(product);
  }

  async getProduct(productId: string): Promise<ProductWithVariants | null> {
    const product = this.products.get(productId);
    return product ? this.withVariants(product) : null;
  }

  async getProductBySlug(slug: string): Promise<ProductWithVariants | null> {
    const product = [...this.products.values()]
      .filter((p) => p.slug === slug)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0];
    return product ? this.withVariants(product) : null;
  }

  async getProductByStoreSlug(
    storeId: string,
    slug: string,
  ): Promise<ProductWithVariants | null> {
    const product = [...this.products.values()].find(
      (p) => p.storeId === storeId && p.slug === slug,
    );
    return product ? this.withVariants(product) : null;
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
    let products = [...this.products.values()];
    if (opts.storeId) products = products.filter((p) => p.storeId === opts.storeId);
    if (opts.categoryId) products = products.filter((p) => p.categoryId === opts.categoryId);
    if (opts.status) products = products.filter((p) => p.status === opts.status);
    if (opts.minPriceMinor !== undefined) {
      products = products.filter((p) => p.priceMinor >= opts.minPriceMinor!);
    }
    if (opts.maxPriceMinor !== undefined) {
      products = products.filter((p) => p.priceMinor <= opts.maxPriceMinor!);
    }
    if (opts.search) {
      const needle = opts.search.toLowerCase();
      products = products.filter(
        (p) =>
          p.title.toLowerCase().includes(needle) ||
          p.description.toLowerCase().includes(needle),
      );
    }
    switch (opts.sort) {
      case "price_asc":
        products.sort((a, b) => a.priceMinor - b.priceMinor);
        break;
      case "price_desc":
        products.sort((a, b) => b.priceMinor - a.priceMinor);
        break;
      case "name":
        products.sort((a, b) => a.title.localeCompare(b.title));
        break;
      default:
        products.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    }
    return {
      products: products.slice(opts.offset, opts.offset + opts.limit).map((p) => this.withVariants(p)),
      total: products.length,
    };
  }

  async updateProduct(
    productId: string,
    patch: ProductPatch,
    _changedFields: string[],
  ): Promise<ProductWithVariants | null> {
    const product = this.products.get(productId);
    if (!product) return null;
    const { variants, ...fields } = patch;
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined) (product as unknown as Record<string, unknown>)[key] = value;
    }
    product.updatedAt = new Date();
    if (variants) {
      for (const variant of [...this.variants.values()]) {
        if (variant.productId === productId) this.variants.delete(variant.id);
      }
      for (const variant of this.makeVariants(productId, variants)) {
        this.variants.set(variant.id, variant);
      }
    }
    return this.withVariants(product);
  }

  async deleteProduct(productId: string): Promise<boolean> {
    for (const variant of [...this.variants.values()]) {
      if (variant.productId === productId) this.variants.delete(variant.id);
    }
    return this.products.delete(productId);
  }

  async createCategory(input: {
    parentId: string | null;
    name: string;
    slug: string;
    sortOrder: number;
  }): Promise<Category> {
    const category: Category = { id: randomUUID(), isActive: true, ...input };
    this.categories.set(category.id, category);
    return { ...category };
  }

  async updateCategory(
    categoryId: string,
    patch: { parentId?: string | null; name?: string; sortOrder?: number; isActive?: boolean },
  ): Promise<Category | null> {
    const category = this.categories.get(categoryId);
    if (!category) return null;
    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined) (category as unknown as Record<string, unknown>)[key] = value;
    }
    return { ...category };
  }

  async getCategory(categoryId: string): Promise<Category | null> {
    const category = this.categories.get(categoryId);
    return category ? { ...category } : null;
  }

  async getCategoryBySlug(slug: string): Promise<Category | null> {
    const category = [...this.categories.values()].find((c) => c.slug === slug);
    return category ? { ...category } : null;
  }

  async listCategories(opts: { parentId?: string; onlyActive: boolean }): Promise<Category[]> {
    return [...this.categories.values()]
      .filter((c) => !opts.onlyActive || c.isActive)
      .filter((c) => opts.parentId === undefined || c.parentId === opts.parentId)
      .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name))
      .map((c) => ({ ...c }));
  }

  async getPrices(productIds: string[], variantIds: string[]): Promise<PriceItem[]> {
    const variantsById = new Map<string, ProductVariant>();
    for (const id of variantIds) {
      const variant = this.variants.get(id);
      if (variant) variantsById.set(id, variant);
    }
    const productsById = new Map<string, Product>();
    for (const id of productIds) {
      const product = this.products.get(id);
      if (product) productsById.set(id, product);
    }
    for (const variant of variantsById.values()) {
      const product = this.products.get(variant.productId);
      if (product) productsById.set(product.id, product);
    }
    return resolvePrices(productIds, variantIds, productsById, variantsById);
  }
}
