alter table public.orders
  add column if not exists deleted_at timestamptz,
  add column if not exists deleted_by text;

create index if not exists orders_deleted_at_idx
  on public.orders (deleted_at)
  where deleted_at is not null;

create index if not exists orders_old_terminal_trash_idx
  on public.orders (created_at, status)
  where deleted_at is null;
