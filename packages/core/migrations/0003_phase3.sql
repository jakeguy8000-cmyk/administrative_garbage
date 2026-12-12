-- Phase 3: checkout, fulfillment, tracking and customer promises.

alter table guardrails
  add column allowed_ship_countries text[] not null default '{US}',
  add column bundle_tiers           jsonb  not null default '[{"qty":2,"pctOff":0.10},{"qty":3,"pctOff":0.15}]',
  add column handling_days          int    not null default 2,
  add column checkout_max_lines     int    not null default 10,
  add column checkout_max_qty       int    not null default 10;

alter table orders
  add column customer_name          text,
  add column customer_phone         text,
  add column shipping_address       jsonb,
  add column tracking_status        int,
  add column tracking_emailed_at    timestamptz,
  add column delay_notice_sent_at   timestamptz,
  add column fulfillment_attempts   int not null default 0,
  add column estimated_cogs_cents   bigint not null default 0;
create index on orders (status, paid_at) where status in ('paid', 'awaiting_funds');

alter table orders alter column customer_email drop not null;

-- Emails captured when checkout is closed (sold out or the cash queue is too long).
create table waitlist (
  id          bigint generated always as identity primary key,
  email       text        not null,
  product_id  uuid        references products(id),
  created_at  timestamptz not null default now(),
  notified_at timestamptz,
  unique (email, product_id)
);

-- Outbound customer emails, so none is sent twice.
create table customer_emails (
  id           bigint generated always as identity primary key,
  order_id     uuid        references orders(id),
  kind         text        not null,   -- 'tracking', 'delay_notice', 'wismo_reply', 'support_ack'
  to_email     text        not null,
  sent_at      timestamptz not null default now(),
  provider_id  text,
  unique (order_id, kind)
);
