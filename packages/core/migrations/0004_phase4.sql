-- Phase 4: product scoring, kill and scale rules, approvals over Telegram, cart recovery.

alter table guardrails
  add column max_floor_premium      numeric(5,4) not null default 0.2000,  -- floor at most 20% over competitor median
  add column min_admission_score    numeric(5,2) not null default 70,
  add column organic_kill_days      int          not null default 30,      -- 0 sales this long after publishing: pause
  add column ads_shadow_days        int          not null default 14,      -- kill/scale only log decisions at first
  add column cart_recovery_enabled  boolean      not null default true;

alter table products
  add column attributes             text[]       not null default '{}',   -- 'battery', 'liquid', 'branded', ...
  add column competitor_median_cents bigint      check (competitor_median_cents is null or competitor_median_cents > 0),
  add column content_potential      numeric(3,2) check (content_potential is null or content_potential between 0 and 1),
  add column scored_at              timestamptz;

alter table system_state
  add column ads_unlocked_at        timestamptz;

-- Every kill / scale decision, including shadow-mode ones that were only logged.
create table ad_decisions (
  id               bigint generated always as identity primary key,
  ad_campaign_id   uuid        not null references ad_campaigns(id),
  decision         text        not null check (decision in ('kill', 'scale', 'hold')),
  shadow           boolean     not null,
  reason           text        not null,
  metrics          jsonb       not null default '{}',
  new_budget_cents bigint,
  approval_id      uuid        references approvals(id),
  executed_at      timestamptz,
  created_at       timestamptz not null default now()
);
create index on ad_decisions (ad_campaign_id, created_at desc);

-- Marketing email opt-outs. Checked before every promotional send (cart recovery, waitlist).
create table email_optouts (
  email       text primary key,
  created_at  timestamptz not null default now()
);

-- Recovery emails are one per abandoned session and one per address per week.
create table cart_recoveries (
  stripe_session_id  text primary key,
  order_id           uuid references orders(id),
  email              text        not null,
  recovery_url       text        not null,
  sent_at            timestamptz,
  skipped_reason     text,
  created_at         timestamptz not null default now()
);
create index on cart_recoveries (lower(email), sent_at);

alter table orders
  add column recovered_from_session text;
