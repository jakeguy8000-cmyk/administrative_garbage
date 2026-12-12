-- Profit-first dropshipping system: Postgres schema (Phase 1 blueprint, draft v1)
-- Target: Postgres 16 (Neon free tier). Validated against a local Postgres 16.
--
-- Conventions
--   * Money is integer cents (bigint). Never floats.
--   * Rates are numeric fractions: 0.3000 means 30%.
--   * All timestamps are timestamptz (UTC). Day buckets use guardrails.store_timezone.
--   * The database itself enforces the margin lock and the stock gate, so a bug
--     in application code cannot publish a below-floor price or sell out-of-stock items.

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------------
-- Enums
-- ---------------------------------------------------------------------------
create type product_status  as enum ('candidate', 'rejected', 'approved', 'published', 'paused', 'delisted');
create type order_status    as enum ('pending_payment', 'paid', 'awaiting_funds', 'held', 'placing', 'placed',
                                     'shipped', 'delivered', 'refunded', 'partially_refunded', 'cancelled', 'failed');
create type approval_status as enum ('pending', 'approved', 'rejected', 'expired');
create type approval_action as enum ('refund', 'scale_ad_budget', 'onboard_supplier', 'raise_cap',
                                     'change_guardrail', 'publish_override', 'release_held_order');
create type ad_platform     as enum ('meta', 'tiktok', 'google', 'pinterest');
create type ledger_kind     as enum ('supplier_payment', 'ad_budget_change', 'refund', 'discount_created',
                                     'chargeback', 'subscription_fee');

-- ---------------------------------------------------------------------------
-- Guardrails: one row, the single source of every threshold in CLAUDE.md
-- Changing any value goes through an approval (action 'change_guardrail').
-- ---------------------------------------------------------------------------
create table guardrails (
  id                              boolean primary key default true check (id),
  store_timezone                  text          not null default 'America/New_York',
  -- margin rules
  min_gross_margin                numeric(5,4)  not null default 0.6000,
  min_net_margin                  numeric(5,4)  not null default 0.3000,
  payment_fee_pct                 numeric(5,4)  not null default 0.0290,  -- verify against your Stripe pricing
  payment_fee_fixed_cents         bigint        not null default 30,
  refund_reserve_pct              numeric(5,4)  not null default 0.0300,
  chargeback_reserve_pct          numeric(5,4)  not null default 0.0050,
  planned_cac_pct                 numeric(5,4)  not null default 0.0000,  -- 0 while traffic is organic only
  -- product admission
  max_ship_days                   int           not null default 10,
  max_expected_return_rate        numeric(5,4)  not null default 0.0500,
  -- kill and scale
  refund_rate_kill                numeric(5,4)  not null default 0.0500,
  refund_kill_min_orders          int           not null default 20,
  kill_spend_multiple             numeric(5,2)  not null default 2.00,    -- x break-even CPA with no profit
  scale_window_hours              int           not null default 72,
  scale_min_purchases             int           not null default 5,
  scale_step_pct                  numeric(5,4)  not null default 0.2000,
  -- spend caps (all $0 at launch; ads unlock only from realized profit)
  daily_ad_cap_cents              bigint        not null default 0,
  monthly_ad_cap_cents            bigint        not null default 0,
  ad_budget_share_of_profit       numeric(5,4)  not null default 0.5000,  -- of trailing 30-day realized net
  ads_unlock_min_profit_cents     bigint        not null default 30000,
  daily_supplier_payout_cap_cents bigint        not null default 20000,
  max_single_order_cogs_cents     bigint        not null default 6000,
  -- approval gates
  refund_auto_max_cents           bigint        not null default 2500,
  ad_budget_approval_over_cents   bigint        not null default 1000,  -- per day
  -- circuit breakers
  max_daily_loss_cents            bigint        not null default 2500,
  stale_data_minutes              int           not null default 60,
  dispute_rate_trip               numeric(5,4)  not null default 0.0065,
  cash_floor_cents                bigint        not null default 0,     -- never place supplier orders below this
  promise_ship_days               int           not null default 14,    -- shown at checkout: handling + transit
  updated_at                      timestamptz   not null default now(),
  updated_by                      text          not null default 'seed',
  check (min_net_margin < min_gross_margin),
  check (daily_ad_cap_cents * 31 >= monthly_ad_cap_cents or monthly_ad_cap_cents = 0)
);
insert into guardrails default values;

-- Global switches. Any breaker can flip these off; only Jake turns them back on.
create table system_state (
  id                    boolean primary key default true check (id),
  trading_enabled       boolean     not null default false,  -- checkout accepts orders
  fulfillment_enabled   boolean     not null default false,  -- supplier orders may be placed
  ads_enabled           boolean     not null default false,
  repricing_enabled     boolean     not null default true,
  tripped_reason        text,
  tripped_at            timestamptz,
  updated_at            timestamptz not null default now()
);
insert into system_state default values;

-- ---------------------------------------------------------------------------
-- Suppliers and catalog
-- ---------------------------------------------------------------------------
create table suppliers (
  id                       uuid primary key default gen_random_uuid(),
  name                     text        not null,
  platform                 text        not null check (platform in ('cjdropshipping', 'zendrop', 'spocket', 'csv')),
  credentials_ref          text,                        -- name of the secret, never the secret itself
  status                   text        not null default 'pending_approval'
                                       check (status in ('pending_approval', 'active', 'suspended')),
  approval_id              uuid,                        -- approvals.id that activated it
  warehouse_country        text,
  avg_handling_days        numeric(4,1),
  on_time_rate             numeric(5,4),
  defect_rate              numeric(5,4),
  last_sync_at             timestamptz,
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now()
);

create table products (
  id                     uuid primary key default gen_random_uuid(),
  supplier_id            uuid        not null references suppliers(id),
  supplier_product_id    text        not null,
  slug                   text        unique,
  title                  text        not null,
  category               text,
  status                 product_status not null default 'candidate',
  is_fragile             boolean     not null default false,
  expected_return_rate   numeric(5,4),
  saturation_score       numeric(5,2),                -- 0 (open) to 100 (saturated)
  score                  numeric(6,2),                -- admission score, see CLAUDE.md
  score_breakdown        jsonb       not null default '{}',
  rejection_reasons      text[]      not null default '{}',
  content                jsonb       not null default '{}',   -- copy, FAQ, trust blocks
  seo                    jsonb       not null default '{}',   -- title, description, JSON-LD
  published_at           timestamptz,
  delisted_at            timestamptz,
  delist_reason          text,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now(),
  unique (supplier_id, supplier_product_id)
);

-- One row per sellable SKU. Price and cost live here.
create table product_variants (
  id                       uuid primary key default gen_random_uuid(),
  product_id               uuid        not null references products(id) on delete cascade,
  sku                      text        not null unique,
  supplier_variant_id      text        not null,
  options                  jsonb       not null default '{}',     -- {"color":"black","size":"M"}
  supplier_cost_cents      bigint      not null check (supplier_cost_cents >= 0),
  shipping_cost_cents      bigint      not null check (shipping_cost_cents >= 0),  -- to the default market
  landed_cost_cents        bigint      generated always as (supplier_cost_cents + shipping_cost_cents) stored,
  ship_days_min            int,
  ship_days_max            int,
  supplier_stock           int         not null default 0,
  safety_stock             int         not null default 20,
  floor_price_cents        bigint      not null,                  -- written only by the pricing library
  price_cents              bigint      not null,
  compare_at_price_cents   bigint,
  is_purchasable           boolean     not null default false,
  last_synced_at           timestamptz,
  updated_at               timestamptz not null default now(),
  -- MARGIN LOCK: the database refuses a price under the floor
  constraint price_at_or_above_floor check (price_cents >= floor_price_cents),
  constraint compare_at_is_higher    check (compare_at_price_cents is null or compare_at_price_cents > price_cents)
);
create index on product_variants (product_id);

-- STOCK GATE: a variant at or under its safety stock, or with stale data, can never be purchasable.
create function enforce_stock_gate() returns trigger language plpgsql as $$
declare stale_min int;
begin
  select stale_data_minutes into stale_min from guardrails;
  if new.supplier_stock <= new.safety_stock
     or new.last_synced_at is null
     or new.last_synced_at < now() - make_interval(mins => stale_min) then
    new.is_purchasable := false;
  end if;
  new.updated_at := now();
  return new;
end $$;
create trigger product_variants_stock_gate
  before insert or update on product_variants
  for each row execute function enforce_stock_gate();

create table price_history (
  id                  bigint generated always as identity primary key,
  variant_id          uuid        not null references product_variants(id) on delete cascade,
  old_price_cents     bigint,
  new_price_cents     bigint      not null,
  old_landed_cents    bigint,
  new_landed_cents    bigint      not null,
  floor_price_cents   bigint      not null,
  reason              text        not null,   -- 'cost_change', 'initial', 'manual', 'shipping_change'
  changed_at          timestamptz not null default now()
);

create table discount_codes (
  id                         uuid primary key default gen_random_uuid(),
  code                       text        not null unique,
  pct_off                    numeric(5,4),
  amount_off_cents           bigint,
  applies_to_product_id      uuid        references products(id),   -- null = whole store
  worst_case_net_margin      numeric(5,4) not null,                 -- computed at creation by the pricing library
  max_redemptions            int,
  expires_at                 timestamptz,
  active                     boolean     not null default true,
  created_at                 timestamptz not null default now(),
  check ((pct_off is null) <> (amount_off_cents is null))
);

-- ---------------------------------------------------------------------------
-- Orders and money events
-- ---------------------------------------------------------------------------
create table orders (
  id                           uuid primary key default gen_random_uuid(),
  stripe_checkout_session_id   text        unique,
  stripe_payment_intent_id     text        unique,
  customer_email               text        not null,
  ship_country                 text        not null,
  status                       order_status not null default 'pending_payment',
  hold_reason                  text,
  channel                      text,                     -- 'organic_tiktok', 'seo', 'meta_ads', ...
  utm                          jsonb       not null default '{}',
  ad_campaign_id               uuid,
  currency                     text        not null default 'usd',
  subtotal_cents               bigint      not null default 0,
  discount_cents               bigint      not null default 0,
  shipping_charged_cents       bigint      not null default 0,
  tax_cents                    bigint      not null default 0,
  total_cents                  bigint      not null default 0,
  processing_fee_cents         bigint      not null default 0,   -- actual, from the Stripe balance transaction
  cogs_cents                   bigint      not null default 0,   -- actual, what the supplier charged
  shipping_cost_cents          bigint      not null default 0,   -- actual, what the supplier charged for freight
  refunded_cents               bigint      not null default 0,
  chargeback_cents             bigint      not null default 0,   -- disputed amount lost plus dispute fee
  -- contribution before ad spend (ad spend is allocated per day in daily_pnl)
  contribution_cents           bigint      generated always as
      (total_cents - tax_cents - processing_fee_cents - cogs_cents - shipping_cost_cents
       - refunded_cents - chargeback_cents) stored,
  supplier_id                  uuid        references suppliers(id),
  supplier_order_id            text        unique,
  carrier                      text,
  tracking_number              text,
  promised_by                  date,                    -- the delivery promise shown at checkout
  paid_at                      timestamptz,
  placed_at                    timestamptz,
  shipped_at                   timestamptz,
  delivered_at                 timestamptz,
  created_at                   timestamptz not null default now(),
  updated_at                   timestamptz not null default now()
);
create index on orders (status);
create index on orders (paid_at);

create table order_items (
  id                         bigint generated always as identity primary key,
  order_id                   uuid    not null references orders(id) on delete cascade,
  variant_id                 uuid    not null references product_variants(id),
  qty                        int     not null check (qty > 0),
  unit_price_cents           bigint  not null,
  unit_landed_cents_snapshot bigint  not null,   -- landed cost when the customer paid
  is_upsell                  boolean not null default false,
  bundle_key                 text
);
create index on order_items (variant_id);

create table refunds (
  id                 uuid primary key default gen_random_uuid(),
  order_id           uuid        not null references orders(id),
  stripe_refund_id   text        unique,
  amount_cents       bigint      not null check (amount_cents > 0),
  reason             text        not null,
  approval_id        uuid,                 -- required above guardrails.refund_auto_max_cents
  created_at         timestamptz not null default now()
);

create table disputes (
  id                  uuid primary key default gen_random_uuid(),
  order_id            uuid        references orders(id),
  stripe_dispute_id   text        not null unique,
  amount_cents        bigint      not null,
  fee_cents           bigint      not null default 0,
  reason              text,
  status              text        not null,
  evidence_due_by     timestamptz,
  created_at          timestamptz not null default now()
);

-- Cash the business actually has. The fulfillment worker reads the latest row
-- before paying a supplier: no cash, no supplier order.
create table cash_snapshots (
  id                         bigint generated always as identity primary key,
  stripe_available_cents     bigint      not null,
  stripe_pending_cents       bigint      not null,
  supplier_wallet_cents      bigint      not null default 0,
  committed_unplaced_cents   bigint      not null default 0,   -- COGS owed for paid orders not yet placed
  taken_at                   timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Marketing
-- ---------------------------------------------------------------------------
create table ad_campaigns (
  id                    uuid primary key default gen_random_uuid(),
  platform              ad_platform not null,
  external_campaign_id  text        not null,
  external_adset_id     text,
  product_id            uuid        references products(id),
  status                text        not null default 'paused' check (status in ('active', 'paused', 'killed')),
  daily_budget_cents    bigint      not null default 0,
  managed_by_system     boolean     not null default true,
  killed_reason         text,
  created_at            timestamptz not null default now(),
  unique (platform, external_campaign_id, external_adset_id)
);

-- Hourly buckets so the 72-hour rolling window is exact.
create table ad_metrics (
  id                     bigint generated always as identity primary key,
  ad_campaign_id         uuid        not null references ad_campaigns(id),
  product_id             uuid        references products(id),
  bucket_start           timestamptz not null,
  spend_cents            bigint      not null default 0,
  impressions            bigint      not null default 0,
  clicks                 bigint      not null default 0,
  platform_purchases     int         not null default 0,   -- what the ad platform claims
  platform_value_cents   bigint      not null default 0,
  pulled_at              timestamptz not null default now(),
  unique (ad_campaign_id, bucket_start)
);
create index on ad_metrics (product_id, bucket_start);

-- ---------------------------------------------------------------------------
-- P&L
-- ---------------------------------------------------------------------------
-- One row per day per product, plus one store-level row (product_id null) that
-- also carries costs that belong to no product (subscriptions, domain).
create table daily_pnl (
  pnl_date                date        not null,
  product_id              uuid        references products(id),
  orders_count            int         not null default 0,
  units                   int         not null default 0,
  revenue_cents           bigint      not null default 0,   -- excl. tax
  cogs_cents              bigint      not null default 0,
  shipping_cost_cents     bigint      not null default 0,
  processing_fee_cents    bigint      not null default 0,
  refunds_cents           bigint      not null default 0,
  chargebacks_cents       bigint      not null default 0,
  ad_spend_cents          bigint      not null default 0,
  overhead_cents          bigint      not null default 0,
  net_profit_cents        bigint      generated always as
      (revenue_cents - cogs_cents - shipping_cost_cents - processing_fee_cents
       - refunds_cents - chargebacks_cents - ad_spend_cents - overhead_cents) stored,
  computed_at             timestamptz not null default now(),
  unique nulls not distinct (pnl_date, product_id)
);

-- ---------------------------------------------------------------------------
-- Control plane: approvals, append-only spend ledger, webhook inbox, alerts
-- ---------------------------------------------------------------------------
create table approvals (
  id                 uuid primary key default gen_random_uuid(),
  action             approval_action not null,
  payload            jsonb           not null,
  amount_cents       bigint,
  status             approval_status not null default 'pending',
  reason             text            not null,
  requested_at       timestamptz     not null default now(),
  expires_at         timestamptz     not null default now() + interval '24 hours',  -- expiry = reject
  decided_by         text,
  decided_at         timestamptz,
  telegram_message_id text
);
create index on approvals (status, expires_at);

-- Every money-moving action the system takes. Caps are summed from here.
create table spend_ledger (
  id             bigint generated always as identity primary key,
  kind           ledger_kind not null,
  amount_cents   bigint      not null,
  ref_type       text        not null,     -- 'order', 'ad_campaign', 'refund', ...
  ref_id         text        not null,
  approval_id    uuid        references approvals(id),
  idempotency_key text       not null unique,
  created_at     timestamptz not null default now()
);
create function spend_ledger_append_only() returns trigger language plpgsql as $$
begin
  raise exception 'spend_ledger is append-only';
end $$;
create trigger spend_ledger_no_update before update or delete on spend_ledger
  for each statement execute function spend_ledger_append_only();

-- Inbound webhooks are stored first, processed second, and deduplicated by event id.
create table webhook_events (
  provider       text        not null,     -- 'stripe', 'cj', 'tracking', 'telegram'
  event_id       text        not null,
  event_type     text        not null,
  payload        jsonb       not null,
  received_at    timestamptz not null default now(),
  processed_at   timestamptz,
  attempts       int         not null default 0,
  last_error     text,
  primary key (provider, event_id)
);
create index on webhook_events (processed_at) where processed_at is null;

create table alerts (
  id           bigint generated always as identity primary key,
  severity     text        not null check (severity in ('info', 'warning', 'critical')),
  kind         text        not null,
  message      text        not null,
  product_id   uuid        references products(id),
  order_id     uuid        references orders(id),
  created_at   timestamptz not null default now(),
  acked_at     timestamptz
);

create table support_tickets (
  id            uuid primary key default gen_random_uuid(),
  order_id      uuid        references orders(id),
  customer_email text       not null,
  intent        text,                      -- 'wismo', 'refund_request', 'damaged', 'other'
  status        text        not null default 'open'
                            check (status in ('open', 'auto_resolved', 'human_queue', 'closed')),
  last_reply    text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Views
-- ---------------------------------------------------------------------------
-- Unit economics per variant at its current price. Break-even CPA is the most
-- a sale can cost to acquire before it loses money; max CPA keeps the net floor.
create view v_variant_unit_economics as
select
  v.id as variant_id, v.sku, p.id as product_id, p.title,
  v.price_cents, v.landed_cost_cents, v.floor_price_cents,
  round(1 - v.landed_cost_cents::numeric / nullif(v.price_cents, 0), 4) as gross_margin,
  round(v.price_cents * g.payment_fee_pct + g.payment_fee_fixed_cents) as fee_cents,
  round(v.price_cents - v.landed_cost_cents
        - (v.price_cents * g.payment_fee_pct + g.payment_fee_fixed_cents)
        - v.price_cents * (g.refund_reserve_pct + g.chargeback_reserve_pct)) as breakeven_cpa_cents,
  round(v.price_cents - v.landed_cost_cents
        - (v.price_cents * g.payment_fee_pct + g.payment_fee_fixed_cents)
        - v.price_cents * (g.refund_reserve_pct + g.chargeback_reserve_pct)
        - v.price_cents * g.min_net_margin) as max_cpa_cents
from product_variants v
join products p on p.id = v.product_id
cross join guardrails g;

-- Today's P&L per product, live from orders and ad metrics (the dashboard reads this).
create view v_pnl_today as
with g as (select store_timezone tz from guardrails),
o as (
  select oi.variant_id, pv.product_id, o.id order_id,
         (oi.unit_price_cents * oi.qty)::numeric / nullif(o.subtotal_cents, 0) as share,
         o.total_cents - o.tax_cents as revenue, o.cogs_cents, o.shipping_cost_cents,
         o.processing_fee_cents, o.refunded_cents, o.chargeback_cents
  from orders o
  join order_items oi on oi.order_id = o.id
  join product_variants pv on pv.id = oi.variant_id
  cross join g
  where o.paid_at >= (date_trunc('day', now() at time zone g.tz) at time zone g.tz)
)
select p.id as product_id, p.title,
       count(distinct o.order_id)                                   as orders_count,
       coalesce(round(sum(o.revenue * o.share)), 0)                 as revenue_cents,
       coalesce(round(sum(o.cogs_cents * o.share)), 0)              as cogs_cents,
       coalesce(round(sum(o.shipping_cost_cents * o.share)), 0)     as shipping_cost_cents,
       coalesce(round(sum(o.processing_fee_cents * o.share)), 0)    as processing_fee_cents,
       coalesce(round(sum((o.refunded_cents + o.chargeback_cents) * o.share)), 0) as refunds_cents,
       coalesce((select sum(m.spend_cents) from ad_metrics m cross join g
                 where m.product_id = p.id
                   and m.bucket_start >= (date_trunc('day', now() at time zone g.tz) at time zone g.tz)), 0)
                                                                    as ad_spend_cents
from products p
left join o on o.product_id = p.id
where p.status in ('published', 'paused')
group by p.id, p.title;
