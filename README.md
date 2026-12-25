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
