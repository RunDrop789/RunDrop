create table if not exists public.web_push_subscriptions (
  endpoint text not null,
  line_user_id text not null,
  audience text not null check (audience in ('customer', 'driver', 'admin')),
  subscription jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (endpoint, audience)
);

create index if not exists web_push_subscriptions_user_audience_idx
  on public.web_push_subscriptions (line_user_id, audience);

alter table public.web_push_subscriptions enable row level security;
grant all on public.web_push_subscriptions to service_role;
