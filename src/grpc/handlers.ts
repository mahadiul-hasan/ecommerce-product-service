import * as grpc from "@grpc/grpc-js";
import type { Category, ProductStatus } from "../domain/product.js";
import type {
  MoneyInput,
  ProductService,
  VariantRequest,
} from "../service/product-service.js";
import type { ProductWithVariants } from "../repository/types.js";
import {
  callerFromMetadata,
  paginationResponse,
  parsePagination,
  unixSeconds,
} from "./context.js";
import { unary, validation } from "./errors.js";
import { loadProto } from "./proto.js";

// gRPC handlers for every rpc in contracts/product.proto. Money amount_minor
// is int64, arriving as string (longs:String); it is parsed to a safe
// integer number of minor units and never accepted from buyers.

type Req = Record<string, any>;

const STATUS_TO_PROTO: Record<ProductStatus, string> = {
  draft: "PRODUCT_STATUS_DRAFT",
  active: "PRODUCT_STATUS_ACTIVE",
  paused: "PRODUCT_STATUS_PAUSED",
  archived: "PRODUCT_STATUS_ARCHIVED",
};

function fromProtoStatus(status: string | undefined): ProductStatus | undefined {
  switch (status) {
    case "PRODUCT_STATUS_DRAFT":
      return "draft";
    case "PRODUCT_STATUS_ACTIVE":
      return "active";
    case "PRODUCT_STATUS_PAUSED":
      return "paused";
    case "PRODUCT_STATUS_ARCHIVED":
      return "archived";
    default:
      return undefined;
  }
}

function parseMoney(money: Req | null | undefined, field: string): MoneyInput | undefined {
  if (!money) return undefined;
  const amount = Number(money.amountMinor ?? "0");
  if (!Number.isSafeInteger(amount)) {
    throw validation(`${field}.amount_minor is out of range`);
  }
  return { amountMinor: amount, currency: money.currency ?? "" };
}

/**
 * For patch fields, an all-default Money (0, "") means "not set" in proto3.
 * Setting a price to exactly 0 on update therefore requires currency set.
 */
function parsePatchMoney(money: Req | null | undefined, field: string): MoneyInput | undefined {
  const parsed = parseMoney(money, field);
  if (!parsed) return undefined;
  if (parsed.amountMinor === 0 && !parsed.currency) return undefined;
  return parsed;
}

function toProtoMoney(amountMinor: number, currency: string) {
  return { amountMinor: String(amountMinor), currency };
}

function toProtoProduct({ product: p, variants }: ProductWithVariants) {
  return {
    productId: p.id,
    storeId: p.storeId,
    categoryId: p.categoryId,
    brand: p.brand,
    name: p.title,
    slug: p.slug,
    description: p.description,
    status: STATUS_TO_PROTO[p.status],
    price: toProtoMoney(p.priceMinor, p.currency),
    compareAtPrice:
      p.compareAtPriceMinor === null
        ? undefined
        : toProtoMoney(p.compareAtPriceMinor, p.currency),
    variants: variants.map((v) => ({
      variantId: v.id,
      sku: v.sku,
      name: v.name,
      options: v.attributes,
      price:
        v.priceMinor === null ? undefined : toProtoMoney(v.priceMinor, p.currency),
      compareAtPrice:
        v.compareAtPriceMinor === null
          ? undefined
          : toProtoMoney(v.compareAtPriceMinor, p.currency),
    })),
    imageUrls: p.imageUrls,
    attributes: p.attributes,
    createdAt: unixSeconds(p.createdAt),
    updatedAt: unixSeconds(p.updatedAt),
  };
}

function toProtoCategory(c: Category) {
  return {
    categoryId: c.id,
    parentCategoryId: c.parentId ?? "",
    name: c.name,
    slug: c.slug,
    sortOrder: c.sortOrder,
    isActive: c.isActive,
  };
}

function variantRequests(variants: Req[] | undefined): VariantRequest[] {
  return (variants ?? []).map((v) => ({
    sku: v.sku ?? "",
    name: v.name || undefined,
    options: v.options ?? {},
    price: parsePatchMoney(v.price, "variant.price"),
    compareAtPrice: parsePatchMoney(v.compareAtPrice, "variant.compare_at_price"),
  }));
}

const patchField = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

export function createProductGrpcServer(service: ProductService): grpc.Server {
  const definition = loadProto("product.proto").platform.v1.ProductService;
  const server = new grpc.Server();
  server.addService(definition.service, {
    createProduct: unary(async (req: Req, call) => {
      const price = parseMoney(req.price, "price");
      if (!price) throw validation("price is required");
      return toProtoProduct(
        await service.createProduct(callerFromMetadata(call.metadata), {
          actorUserId: req.actorUserId || undefined,
          storeId: req.storeId,
          categoryId: req.categoryId,
          brand: req.brand || undefined,
          name: req.name ?? "",
          slug: req.slug || undefined,
          description: req.description || undefined,
          price,
          compareAtPrice: parsePatchMoney(req.compareAtPrice, "compare_at_price"),
          variants: variantRequests(req.variants),
          imageUrls: req.imageUrls ?? [],
          attributes: req.attributes ?? {},
        }),
      );
    }),
    getProduct: unary(async (req: Req, call) =>
      toProtoProduct(await service.getProduct(callerFromMetadata(call.metadata), req.productId)),
    ),
    getProductBySlug: unary(async (req: Req, call) =>
      toProtoProduct(
        await service.getProductBySlug(callerFromMetadata(call.metadata), req.slug),
      ),
    ),
    updateProduct: unary(async (req: Req, call) =>
      toProtoProduct(
        await service.updateProduct(callerFromMetadata(call.metadata), {
          actorUserId: req.actorUserId || undefined,
          productId: req.productId,
          categoryId: patchField(req.categoryId),
          brand: patchField(req.brand),
          name: patchField(req.name),
          description: patchField(req.description),
          status: fromProtoStatus(req.status),
          price: parsePatchMoney(req.price, "price"),
          compareAtPrice: parsePatchMoney(req.compareAtPrice, "compare_at_price"),
          variants: variantRequests(req.variants),
          imageUrls:
            Array.isArray(req.imageUrls) && req.imageUrls.length > 0
              ? req.imageUrls
              : undefined,
          attributes:
            req.attributes && Object.keys(req.attributes).length > 0
              ? req.attributes
              : undefined,
        }),
      ),
    ),
    deleteProduct: unary(async (req: Req, call) => {
      await service.deleteProduct(
        callerFromMetadata(call.metadata),
        req.actorUserId || undefined,
        req.productId,
      );
      return {};
    }),
    listProducts: unary(async (req: Req, call) => {
      const page = parsePagination(req.pagination);
      const { products, total } = await service.listProducts(
        callerFromMetadata(call.metadata),
        {
          storeId: req.storeId || undefined,
          categoryId: req.categoryId || undefined,
          search: req.search || undefined,
          status: fromProtoStatus(req.status),
          minPrice: parsePatchMoney(req.minPrice, "min_price"),
          maxPrice: parsePatchMoney(req.maxPrice, "max_price"),
          sortBy: req.sortBy || undefined,
          page,
        },
      );
      return {
        products: products.map(toProtoProduct),
        pagination: paginationResponse(page, total),
      };
    }),
    createCategory: unary(async (req: Req, call) =>
      toProtoCategory(
        await service.createCategory(callerFromMetadata(call.metadata), {
          parentCategoryId: req.parentCategoryId || undefined,
          name: req.name ?? "",
          slug: req.slug || undefined,
          sortOrder: req.sortOrder ?? 0,
        }),
      ),
    ),
    updateCategory: unary(async (req: Req, call) =>
      toProtoCategory(
        await service.updateCategory(callerFromMetadata(call.metadata), {
          categoryId: req.categoryId,
          parentCategoryId: req.parentCategoryId || undefined,
          name: patchField(req.name),
          sortOrder: req.sortOrder,
          // Proto3 bool cannot express "unset"; false here means deactivate
          // only when the caller actually sent the field. With defaults the
          // handler cannot distinguish, so is_active is applied as sent.
          isActive: req.isActive,
        }),
      ),
    ),
    listCategories: unary(async (req: Req) => ({
      categories: (
        await service.listCategories({
          parentCategoryId: req.parentCategoryId || undefined,
          onlyActive: req.onlyActive ?? false,
        })
      ).map(toProtoCategory),
    })),
    getPrices: unary(async (req: Req, call) => ({
      items: (
        await service.getPrices(
          callerFromMetadata(call.metadata),
          req.productIds ?? [],
          req.variantIds ?? [],
        )
      ).map((item) => ({
        productId: item.productId,
        variantId: item.variantId,
        storeId: item.storeId,
        price: toProtoMoney(item.priceMinor, item.currency),
        purchasable: item.purchasable,
      })),
    })),
  });
  return server;
}
