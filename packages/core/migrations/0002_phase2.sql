-- Phase 2: columns and tables the core engine needs.

alter table guardrails
  add column max_cost_jump_24h numeric(5,4) not null default 0.1500,
  add column sync_batch_size   int          not null default 40,
  add column freight_refresh_hours int      not null default 24;

alter table products
  add column last_synced_at      timestamptz,
  add column healthy_sync_count  int  not null default 0,
  -- set when the system (not Jake) paused the product, so it may resume it automatically
  add column auto_paused_reason  text;

alter table product_variants
  add column freight_checked_at timestamptz,
  add column freight_method     text;

create index on products (last_synced_at nulls first) where status in ('approved', 'published', 'paused');

create table job_runs (
  id           bigint generated always as identity primary key,
  job          text        not null,
  started_at   timestamptz not null default now(),
  finished_at  timestamptz,
  ok           boolean,
  detail       jsonb       not null default '{}'
);
create index on job_runs (job, started_at desc);
