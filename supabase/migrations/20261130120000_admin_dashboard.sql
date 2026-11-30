create table if not exists public.admin_access_requests (
  id bigint generated always as identity primary key,
  line_user_id text not null unique,
  name text not null,
  phone text not null,
  selfie_path text not null,
  status text not null default 'PENDING' check (status in ('PENDING', 'APPROVED', 'REJECTED')),
  created_at timestamptz not null default now(),
  reviewed_at timestamptz
);

create table if not exists public.admin_users (
  line_user_id text primary key,
  name text not null,
  phone text not null,
  created_at timestamptz not null default now(),
  approved_by text
);

alter table public.drivers
  add column if not exists deleted_at timestamptz,
  add column if not exists deleted_by text,
  add column if not exists pii_purged_at timestamptz;

create index if not exists drivers_deleted_at_idx on public.drivers (deleted_at);
create index if not exists admin_access_requests_status_idx on public.admin_access_requests (status, created_at desc);
alter table public.admin_access_requests enable row level security;
alter table public.admin_users enable row level security;
grant all on public.admin_access_requests, public.admin_users to service_role;

insert into storage.buckets (id, name, public)
values ('admin-face-requests', 'admin-face-requests', false)
on conflict (id) do update set public = false;
