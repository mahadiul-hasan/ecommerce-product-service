# product-service

Phase 1 service of the multi-vendor microservice e-commerce platform.
Independent repo / independent database / independent deploy.

## Responsibilities
- Products, categories, brands and variants (SKU, attributes).
- **Price source of truth.** `price_minor` (integer minor units, e.g.
  poisha) stored here is the ONLY price the platform trusts. Prices are
  never accepted from the frontend: cart/order services re-read the price
  from this service server-side at checkout. A client-sent price is ignored
  by design, everywhere.
- Events: `product.created`, `product.updated`, `product.price.changed`
  (via transactional outbox) — consumed later by search/recommendation.
- Phase 1 search: Postgres full-text (`tsvector` + GIN index). Elasticsearch
  arrives in Phase 2 as a separate search-service fed by these events.

## Run locally
```bash
cp .env.example .env
npm install
psql "$DATABASE_URL" -f migrations/001_init.sql
npm run dev            # health: GET http://localhost:8084/healthz
```

## Rules
- Parameterized SQL only (`$1` placeholders).
- Store-scope check before any product write (seller of store A can never
  edit store B's products).
- No secrets in code; configuration via environment only.

## gRPC + events
- gRPC server: ProductService (contracts/product.proto) on `0.0.0.0:GRPC_PORT` (default 50054); vendored
  contracts in `contracts/` (master repo is source of truth, re-sync copies).
- Caller identity via metadata: `x-user-id`, `x-permissions`, `x-store-ids`,
  `x-roles` (comma-separated). RBAC/ownership/store-scope enforced in the
  service layer; errors map to NOT_FOUND / INVALID_ARGUMENT /
  PERMISSION_DENIED / ALREADY_EXISTS / FAILED_PRECONDITION / INTERNAL.
- Events: transactional outbox relay polls every `OUTBOX_POLL_MS` (default
  2000) and publishes to RabbitMQ topic exchange `platform.events`
  (routing key = event type) when `RABBITMQ_URL` is set; unset means a
  no-op logger publisher. `EVENT_TRANSPORT=memory` selects the in-memory
  transport used by tests.
- Without `DATABASE_URL` the service boots standalone with in-memory
  repositories (dev/test only). With Postgres, apply both migrations:
  `psql "$DATABASE_URL" -f migrations/001_init.sql -f migrations/002_grpc_fields.sql`
- Tests: `npm test` (in-process gRPC server on an ephemeral port + real
  client, plus publisher/outbox-relay tests with a fake transport).
