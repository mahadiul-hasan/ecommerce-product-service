// Domain models for product-service.

export type ProductStatus = "draft" | "active" | "paused" | "archived";

export interface Category {
  id: string;
  parentId: string | null;
  slug: string;
  name: string;
  sortOrder: number;
  isActive: boolean;
}

export interface Brand {
  id: string;
  slug: string;
  name: string;
}

export interface Product {
  id: string;
  storeId: string;
  categoryId: string;
  brandId: string | null;
  /** Brand display name (proto Product.brand is a plain string). */
  brand: string;
  slug: string;
  title: string;
  description: string;
  status: ProductStatus;
  /**
   * Server-side price in integer minor units (poisha for BDT).
   * This is the single source of truth for price. The frontend only ever
   * DISPLAYS it; checkout re-reads it from this service. Money is never a
   * float and never trusted from the client.
   */
  priceMinor: number;
  compareAtPriceMinor: number | null;
  currency: string; // ISO 4217, e.g. "BDT"
  imageUrls: string[];
  attributes: Record<string, string>;
  createdAt: Date;
  updatedAt: Date;
}

export interface ProductVariant {
  id: string;
  productId: string;
  sku: string;
  name: string;
  /** Proto "options", e.g. { size: "L", color: "Black" }. */
  attributes: Record<string, string>;
  /** Variant price override in minor units; null = use product price. */
  priceMinor: number | null;
  compareAtPriceMinor: number | null;
  isActive: boolean;
}

/** Effective server-side price for a variant (variant override wins). */
export function effectivePriceMinor(product: Product, variant?: ProductVariant): number {
  return variant?.priceMinor ?? product.priceMinor;
}

export function assertValidPriceMinor(priceMinor: number): void {
  if (!Number.isInteger(priceMinor) || priceMinor < 0) {
    throw new Error("priceMinor must be a non-negative integer (minor units)");
  }
}
