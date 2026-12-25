import { effectivePriceMinor, type Product, type ProductVariant } from "../domain/product.js";
import type { PriceItem } from "./types.js";

// GetPrices resolution, shared by both repository implementations.
// Request shape (product.proto): repeated product_ids + repeated variant_ids.
// Semantics: one item per requested product; a requested variant that
// belongs to the product selects that variant's price (variant override
// wins over base). Requested variants whose product was not listed get
// their own item. Unknown products/variants come back purchasable=false
// (never silently dropped) so checkout must reject them.
// NOTE: purchasable reflects product status only; this service cannot see
// store status, so "active product in an active store" is only half-checked
// here (order-service should also verify the store via store-service).

export function resolvePrices(
  requestedProductIds: string[],
  requestedVariantIds: string[],
  productsById: Map<string, Product>,
  variantsById: Map<string, ProductVariant>,
): PriceItem[] {
  const items: PriceItem[] = [];
  const coveredVariantIds = new Set<string>();
  const seenProductIds = new Set<string>();

  for (const productId of requestedProductIds) {
    if (seenProductIds.has(productId)) continue;
    seenProductIds.add(productId);
    const product = productsById.get(productId);
    if (!product) {
      items.push({
        productId,
        variantId: "",
        storeId: "",
        priceMinor: 0,
        currency: "",
        purchasable: false,
      });
      continue;
    }
    const variantId = requestedVariantIds.find((id) => {
      const variant = variantsById.get(id);
      return variant?.productId === productId;
    });
    if (variantId) {
      coveredVariantIds.add(variantId);
      const variant = variantsById.get(variantId)!;
      items.push({
        productId,
        variantId,
        storeId: product.storeId,
        priceMinor: effectivePriceMinor(product, variant),
        currency: product.currency,
        purchasable: product.status === "active" && variant.isActive,
      });
    } else {
      // A variant was requested but none belongs to this product: if the
      // caller asked for variants at all and this product has an unmatched
      // one pending, we cannot know pairing; base price + purchasable by
      // status is returned and unmatched variants get their own items.
      items.push({
        productId,
        variantId: "",
        storeId: product.storeId,
        priceMinor: product.priceMinor,
        currency: product.currency,
        purchasable: product.status === "active",
      });
    }
  }

  for (const variantId of requestedVariantIds) {
    if (coveredVariantIds.has(variantId)) continue;
    coveredVariantIds.add(variantId);
    const variant = variantsById.get(variantId);
    const product = variant ? productsById.get(variant.productId) : undefined;
    if (!variant || !product) {
      items.push({
        productId: variant?.productId ?? "",
        variantId,
        storeId: product?.storeId ?? "",
        priceMinor: 0,
        currency: product?.currency ?? "",
        purchasable: false,
      });
      continue;
    }
    items.push({
      productId: product.id,
      variantId,
      storeId: product.storeId,
      priceMinor: effectivePriceMinor(product, variant),
      currency: product.currency,
      purchasable: product.status === "active" && variant.isActive,
    });
  }
  return items;
}
