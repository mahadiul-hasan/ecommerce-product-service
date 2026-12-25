import type { Category, Product, ProductStatus, ProductVariant } from "../domain/product.js";

// Repository contract shared by Postgres and in-memory implementations.
// Postgres writes domain events to the transactional outbox in the same
// transaction; in-memory mode publishes directly from the service layer.

export interface ProductWithVariants {
  product: Product;
  variants: ProductVariant[];
}

export interface VariantInput {
  sku: string;
  name: string;
  attributes: Record<string, string>;
  priceMinor: number | null;
  compareAtPriceMinor: number | null;
}

export interface CreateProductInput {
  storeId: string;
  categoryId: string;
  brand: string;
  slug: string;
  title: string;
  description: string;
  status: ProductStatus;
  priceMinor: number;
  compareAtPriceMinor: number | null;
  currency: string;
  imageUrls: string[];
  attributes: Record<string, string>;
  variants: VariantInput[];
}

export interface ProductPatch {
  categoryId?: string;
  brand?: string;
  title?: string;
  description?: string;
  status?: ProductStatus;
  priceMinor?: number;
  compareAtPriceMinor?: number | null;
  currency?: string;
  imageUrls?: string[];
  attributes?: Record<string, string>;
  /** When present, replaces the whole variant set. */
  variants?: VariantInput[];
}

export interface PriceItem {
  productId: string;
  variantId: string;
  storeId: string;
  priceMinor: number;
  currency: string;
  purchasable: boolean;
}

export type ProductSort = "newest" | "price_asc" | "price_desc" | "name";

export interface ProductRepositoryInterface {
  createProduct(input: CreateProductInput): Promise<ProductWithVariants>;
  getProduct(productId: string): Promise<ProductWithVariants | null>;
  getProductBySlug(slug: string): Promise<ProductWithVariants | null>;
  getProductByStoreSlug(storeId: string, slug: string): Promise<ProductWithVariants | null>;
  listProducts(opts: {
    storeId?: string;
    categoryId?: string;
    search?: string;
    status?: ProductStatus;
    minPriceMinor?: number;
    maxPriceMinor?: number;
    sort: ProductSort;
    limit: number;
    offset: number;
  }): Promise<{ products: ProductWithVariants[]; total: number }>;
  updateProduct(
    productId: string,
    patch: ProductPatch,
    changedFields: string[],
  ): Promise<ProductWithVariants | null>;
  deleteProduct(productId: string): Promise<boolean>;
  createCategory(input: {
    parentId: string | null;
    name: string;
    slug: string;
    sortOrder: number;
  }): Promise<Category>;
  updateCategory(
    categoryId: string,
    patch: { parentId?: string | null; name?: string; sortOrder?: number; isActive?: boolean },
  ): Promise<Category | null>;
  getCategory(categoryId: string): Promise<Category | null>;
  getCategoryBySlug(slug: string): Promise<Category | null>;
  listCategories(opts: {
    parentId?: string;
    onlyActive: boolean;
  }): Promise<Category[]>;
  getPrices(productIds: string[], variantIds: string[]): Promise<PriceItem[]>;
}
