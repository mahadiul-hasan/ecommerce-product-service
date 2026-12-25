-- product-service initial schema. Own database; store_id references
-- store-service, with no cross-service foreign key.
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS categories (
  id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_id UUID REFERENCES categories(id) ON DELETE SET NULL,
  slug      TEXT NOT NULL UNIQUE,
  name      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS brands (
  id   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS products (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id               UUID NOT NULL,
  category_id            UUID NOT NULL REFERENCES categories(id),
  brand_id               UUID REFERENCES brands(id) ON DELETE SET NULL,
  slug                   TEXT NOT NULL,
  title                  TEXT NOT NULL,
  description            TEXT NOT NULL DEFAULT '',
  status                 TEXT NOT NULL DEFAULT 'draft'
                         CHECK (status IN ('draft','active','archived')),
  -- Server-side price, integer minor units (poisha). Single source of truth.
  price_minor            BIGINT NOT NULL CHECK (price_minor >= 0),
  compare_at_price_minor BIGINT CHECK (compare_at_price_minor >= 0),
  currency               TEXT NOT NULL DEFAULT 'BDT',
  -- Phase 1 full-text search vector (Elasticsearch replaces this in Phase 2).
  search_vector          TSVECTOR GENERATED ALWAYS AS (
                           setweight(to_tsvector('simple', coalesce(title, '')), 'A') ||
                           setweight(to_tsvector('simple', coalesce(description, '')), 'B')
                         ) STORED,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (store_id, slug)
);
CREATE INDEX IF NOT EXISTS idx_products_store ON products (store_id, status);
CREATE INDEX IF NOT EXISTS idx_products_category ON products (category_id, status);
CREATE INDEX IF NOT EXISTS idx_products_search ON products USING GIN (search_vector);

CREATE TABLE IF NOT EXISTS product_variants (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id  UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  sku         TEXT NOT NULL UNIQUE,
  attributes  JSONB NOT NULL DEFAULT '{}'::jsonb,
  price_minor BIGINT CHECK (price_minor >= 0),  -- NULL = product price
  is_active   BOOLEAN NOT NULL DEFAULT true
);
CREATE INDEX IF NOT EXISTS idx_variants_product ON product_variants (product_id);

-- Transactional outbox (see src/events/outbox.ts).
CREATE TABLE IF NOT EXISTS outbox_events (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_type   TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  payload      JSONB NOT NULL,
  occurred_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_outbox_unpublished
  ON outbox_events (occurred_at) WHERE published_at IS NULL;
