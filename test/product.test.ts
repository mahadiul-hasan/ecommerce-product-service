import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import * as grpc from "@grpc/grpc-js";
import { MemoryEventPublisher } from "../src/events/publisher.js";
import { createProductGrpcServer } from "../src/grpc/handlers.js";
import { InMemoryProductRepository } from "../src/repository/in-memory-product-repository.js";
import { ProductService } from "../src/service/product-service.js";
import { asUser, startTestClient, type TestClient } from "./support.js";

const SELLER = "11111111-1111-4111-8111-111111111111";
const OUTSIDER = "22222222-2222-4222-8222-222222222222";
const ADMIN = "99999999-9999-4999-8999-999999999999";
const STORE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER_STORE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const sellerMeta = asUser(SELLER, {
  "x-store-ids": STORE,
  "x-permissions": "product:create,product:update,product:delete",
});

let client: TestClient;
let publisher: MemoryEventPublisher;
let categoryId: string;
let productId: string;
let variantId: string;

before(async () => {
  publisher = new MemoryEventPublisher();
  const service = new ProductService(new InMemoryProductRepository(), publisher, {
    publishDirect: true,
    defaultCurrency: "BDT",
  });
  client = await startTestClient(
    createProductGrpcServer(service),
    "product.proto",
    "ProductService",
  );
});
after(async () => client.close());

const codeOf = (err: unknown) => (err as grpc.ServiceError).code;

describe("ProductService gRPC", () => {
  test("categories: admin creates, seller cannot, list works", async () => {
    await assert.rejects(
      client.call("createCategory", { name: "Phones" }, sellerMeta),
      (err: unknown) => codeOf(err) === grpc.status.PERMISSION_DENIED,
    );
    const category = await client.call(
      "createCategory",
      { name: "Phones", sortOrder: 1 },
      asUser(ADMIN, { "x-roles": "admin" }),
    );
    categoryId = category.categoryId;
    assert.equal(category.slug, "phones");
    assert.equal(category.isActive, true);
    const { categories } = await client.call("listCategories", { onlyActive: true });
    assert.equal(categories.length, 1);
    const updated = await client.call(
      "updateCategory",
      { categoryId, name: "Smart Phones", sortOrder: 2, isActive: true },
      asUser(ADMIN, { "x-roles": "admin" }),
    );
    assert.equal(updated.name, "Smart Phones");
  });

  test("happy path: create product with variant, draft, event published", async () => {
    const product = await client.call(
      "createProduct",
      {
        actorUserId: SELLER,
        storeId: STORE,
        categoryId,
        brand: "Acme",
        name: "Acme Phone X",
        description: "A phone",
        price: { amountMinor: "1500000", currency: "BDT" },
        compareAtPrice: { amountMinor: "1800000", currency: "BDT" },
        variants: [
          {
            sku: "ACME-X-RED",
            name: "Red",
            options: { color: "Red" },
            price: { amountMinor: "1650000", currency: "BDT" },
          },
          { sku: "ACME-X-BLUE", name: "Blue", options: { color: "Blue" } },
        ],
        imageUrls: ["https://example.com/x.png"],
        attributes: { warranty: "1y" },
      },
      sellerMeta,
    );
    productId = product.productId;
    variantId = product.variants[0].variantId;
    assert.equal(product.slug, "acme-phone-x");
    assert.equal(product.status, "PRODUCT_STATUS_DRAFT");
    assert.equal(String(product.price.amountMinor), "1500000");
    assert.equal(product.variants.length, 2);
    const event = publisher.events.find((e) => e.eventType === "product.created");
    assert.ok(event);
    assert.equal(event.payload.name, "Acme Phone X");
    assert.equal(event.payload.priceMinor, 1500000);
    assert.equal(event.payload.status, "draft");
  });

  test("permission denial: outsider and wrong-store seller cannot write", async () => {
    await assert.rejects(
      client.call(
        "createProduct",
        {
          actorUserId: OUTSIDER,
          storeId: STORE,
          categoryId,
          name: "Nope",
          price: { amountMinor: "100", currency: "BDT" },
        },
        asUser(OUTSIDER),
      ),
      (err: unknown) => codeOf(err) === grpc.status.PERMISSION_DENIED,
    );
    await assert.rejects(
      client.call(
        "updateProduct",
        { actorUserId: SELLER, productId, name: "Hijack" },
        asUser(SELLER, {
          "x-store-ids": OTHER_STORE,
          "x-permissions": "product:update",
        }),
      ),
      (err: unknown) => codeOf(err) === grpc.status.PERMISSION_DENIED,
    );
    // Draft product is invisible to the public.
    await assert.rejects(
      client.call("getProduct", { productId }, asUser(OUTSIDER)),
      (err: unknown) => codeOf(err) === grpc.status.NOT_FOUND,
    );
  });

  test("not found and validation errors", async () => {
    await assert.rejects(
      client.call(
        "getProduct",
        { productId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" },
        asUser(OUTSIDER),
      ),
      (err: unknown) => codeOf(err) === grpc.status.NOT_FOUND,
    );
    await assert.rejects(
      client.call(
        "createProduct",
        {
          actorUserId: SELLER,
          storeId: STORE,
          categoryId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
          name: "Bad Category",
          price: { amountMinor: "100", currency: "BDT" },
        },
        sellerMeta,
      ),
      (err: unknown) => codeOf(err) === grpc.status.INVALID_ARGUMENT,
    );
    await assert.rejects(
      client.call(
        "createProduct",
        {
          actorUserId: SELLER,
          storeId: STORE,
          categoryId,
          name: "Acme Phone X",
          price: { amountMinor: "100", currency: "BDT" },
        },
        sellerMeta,
      ),
      (err: unknown) => codeOf(err) === grpc.status.ALREADY_EXISTS,
    );
  });

  test("activate via update; product.updated event with changedFields", async () => {
    const updated = await client.call(
      "updateProduct",
      {
        actorUserId: SELLER,
        productId,
        status: "PRODUCT_STATUS_ACTIVE",
        price: { amountMinor: "1400000", currency: "BDT" },
      },
      sellerMeta,
    );
    assert.equal(updated.status, "PRODUCT_STATUS_ACTIVE");
    assert.equal(String(updated.price.amountMinor), "1400000");
    const event = publisher.events.find((e) => e.eventType === "product.updated");
    assert.ok(event);
    assert.deepEqual(event.payload.changedFields, ["status", "priceMinor"]);
    assert.ok(publisher.events.some((e) => e.eventType === "product.price.changed"));

    const fetched = await client.call("getProduct", { productId }, asUser(OUTSIDER));
    assert.equal(fetched.name, "Acme Phone X");
    const bySlug = await client.call(
      "getProductBySlug",
      { slug: "acme-phone-x" },
      asUser(OUTSIDER),
    );
    assert.equal(bySlug.productId, productId);
  });

  test("GetPrices: server-side price, variant override wins, unknown not purchasable", async () => {
    const { items } = await client.call(
      "getPrices",
      { productIds: [productId], variantIds: [variantId] },
      asUser("order-service"),
    );
    assert.equal(items.length, 1);
    assert.equal(items[0].variantId, variantId);
    assert.equal(String(items[0].price.amountMinor), "1650000"); // variant override
    assert.equal(items[0].price.currency, "BDT");
    assert.equal(items[0].storeId, STORE);
    assert.equal(items[0].purchasable, true);

    const base = await client.call(
      "getPrices",
      { productIds: [productId, "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"] },
      asUser("order-service"),
    );
    assert.equal(String(base.items[0].price.amountMinor), "1400000"); // base price
    assert.equal(base.items[0].purchasable, true);
    assert.equal(base.items[1].purchasable, false); // unknown product
  });

  test("list products with filters, then delete", async () => {
    const { products, pagination } = await client.call(
      "listProducts",
      {
        pagination: { page: 1, pageSize: 10 },
        storeId: STORE,
        search: "acme",
        sortBy: "price_asc",
      },
      asUser(OUTSIDER),
    );
    assert.equal(products.length, 1);
    assert.equal(String(pagination.totalItems), "1");

    await assert.rejects(
      client.call(
        "deleteProduct",
        { actorUserId: OUTSIDER, productId },
        asUser(OUTSIDER),
      ),
      (err: unknown) => codeOf(err) === grpc.status.PERMISSION_DENIED,
    );
    await client.call(
      "deleteProduct",
      { actorUserId: SELLER, productId },
      sellerMeta,
    );
    await assert.rejects(
      client.call("getProduct", { productId }, sellerMeta),
      (err: unknown) => codeOf(err) === grpc.status.NOT_FOUND,
    );
  });
});
