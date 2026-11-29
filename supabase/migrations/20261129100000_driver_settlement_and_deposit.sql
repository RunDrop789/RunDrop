alter table public.drivers
  add column if not exists deposit_status text not null default 'UNPAID';

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'drivers_deposit_status_check'
      and conrelid = 'public.drivers'::regclass
  ) then
    alter table public.drivers
      add constraint drivers_deposit_status_check
      check (deposit_status in ('UNPAID', 'PENDING', 'PAID', 'REFUND_REQUESTED'));
  end if;
end $$;

alter table public.orders
  add column if not exists delivered_at timestamptz;

create table if not exists public.driver_daily_settlements (
  id bigint generated always as identity primary key,
  driver_id bigint not null,
  settlement_date date not null,
  amount_satang integer not null check (amount_satang > 0),
  status text not null default 'OPEN' check (status in ('OPEN', 'PAID')),
  due_at timestamptz not null,
  payment_submission_id bigint,
  notified_at timestamptz,
  paid_at timestamptz,
  created_at timestamptz not null default now(),
  unique (driver_id, settlement_date)
);

create table if not exists public.driver_fee_ledger (
  id bigint generated always as identity primary key,
  order_id bigint not null unique,
  driver_id bigint not null,
  price_satang integer not null check (price_satang >= 0),
  fee_satang integer not null check (fee_satang >= 0),
  delivered_at timestamptz not null,
  settlement_date date not null,
  settlement_id bigint references public.driver_daily_settlements(id),
  created_at timestamptz not null default now()
);

create table if not exists public.driver_payment_submissions (
  id bigint generated always as identity primary key,
  driver_id bigint not null,
  kind text not null check (kind in ('DEPOSIT', 'FEE', 'DEPOSIT_REFUND')),
  amount_satang integer not null check (amount_satang > 0),
  proof_path text,
  status text not null default 'PENDING' check (status in ('PENDING', 'APPROVED', 'REJECTED')),
  rejection_reason text,
  reviewed_by text,
  reviewed_at timestamptz,
  created_at timestamptz not null default now(),
  check ((kind = 'DEPOSIT_REFUND' and proof_path is null) or (kind <> 'DEPOSIT_REFUND' and proof_path is not null))
);

alter table public.driver_daily_settlements
  add constraint driver_daily_settlements_payment_submission_fk
  foreign key (payment_submission_id)
  references public.driver_payment_submissions(id);

create index if not exists driver_daily_settlements_driver_status_idx
  on public.driver_daily_settlements (driver_id, status, due_at);
create index if not exists driver_fee_ledger_unsettled_driver_date_idx
  on public.driver_fee_ledger (driver_id, settlement_date)
  where settlement_id is null and fee_satang > 0;
create index if not exists driver_payment_submissions_driver_created_idx
  on public.driver_payment_submissions (driver_id, created_at desc);
create unique index if not exists driver_payment_submissions_pending_deposit_idx
  on public.driver_payment_submissions (driver_id)
  where kind = 'DEPOSIT' and status = 'PENDING';
create unique index if not exists driver_payment_submissions_pending_refund_idx
  on public.driver_payment_submissions (driver_id)
  where kind = 'DEPOSIT_REFUND' and status = 'PENDING';

alter table public.driver_daily_settlements enable row level security;
alter table public.driver_fee_ledger enable row level security;
alter table public.driver_payment_submissions enable row level security;
grant all on public.driver_daily_settlements to service_role;
grant all on public.driver_fee_ledger to service_role;
grant all on public.driver_payment_submissions to service_role;

insert into storage.buckets (id, name, public)
values ('driver-payment-proofs', 'driver-payment-proofs', false)
on conflict (id) do update set public = false;

create or replace function public.set_order_delivered_at()
returns trigger
language plpgsql
as $$
begin
  if new.status = 'DELIVERED' and old.status is distinct from 'DELIVERED' then
    if new.driver_id is not null then
      perform 1 from public.drivers where id = new.driver_id for update;
    end if;
    new.delivered_at := clock_timestamp();
  end if;
  return new;
end;
$$;

drop trigger if exists orders_set_delivered_at on public.orders;
create trigger orders_set_delivered_at
before update of status on public.orders
for each row execute function public.set_order_delivered_at();

create or replace function public.record_driver_fee_for_delivered_order()
returns trigger
language plpgsql
as $$
declare
  local_delivered_at timestamp;
  business_date date;
  order_price numeric;
begin
  if new.status = 'DELIVERED' and old.status is distinct from 'DELIVERED' and new.driver_id is not null then
    local_delivered_at := new.delivered_at at time zone 'Asia/Bangkok';
    business_date := case
      when local_delivered_at::time < time '20:00' then local_delivered_at::date
      else local_delivered_at::date + 1
    end;
    order_price := greatest(coalesce(new.price, 0)::numeric, 0);

    insert into public.driver_fee_ledger (
      order_id, driver_id, price_satang, fee_satang, delivered_at, settlement_date
    ) values (
      new.id,
      new.driver_id,
      round(order_price * 100)::integer,
      round(order_price * 10)::integer,
      new.delivered_at,
      business_date
    )
    on conflict (order_id) do nothing;
  end if;
  return new;
end;
$$;

drop trigger if exists orders_record_driver_fee on public.orders;
create trigger orders_record_driver_fee
after update of status on public.orders
for each row execute function public.record_driver_fee_for_delivered_order();

create or replace function public.accept_driver_order(p_driver_id bigint, p_order_id bigint)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  driver_deposit_status text;
  driver_is_online boolean;
  local_date date;
  accepted_order public.orders%rowtype;
begin
  select deposit_status, is_online
  into driver_deposit_status, driver_is_online
  from public.drivers
  where id = p_driver_id
  for update;
  if not found then
    raise exception 'driver not found';
  end if;
  local_date := (clock_timestamp() at time zone 'Asia/Bangkok')::date;
  if driver_deposit_status <> 'PAID' then
    raise exception 'deposit payment required';
  end if;
  if not driver_is_online then
    raise exception 'driver is offline';
  end if;
  if exists (
    select 1
    from public.driver_daily_settlements
    where driver_id = p_driver_id and status = 'OPEN' and due_at <= clock_timestamp()
  ) or exists (
    select 1
    from public.driver_fee_ledger
    where driver_id = p_driver_id
      and settlement_date <= local_date - 1
      and settlement_id is null
      and fee_satang > 0
  ) then
    raise exception 'fee payment required';
  end if;
  if (
    select count(*) from public.orders
    where driver_id = p_driver_id and status in ('ACCEPTED', 'PICKED_UP')
  ) >= 2 then
    raise exception 'maximum active jobs reached';
  end if;

  update public.orders
  set status = 'ACCEPTED', driver_id = p_driver_id, accepted_at = clock_timestamp()
  where id = p_order_id and status = 'NEW' and driver_id is null
  returning * into accepted_order;
  if not found then
    raise exception 'job is no longer available';
  end if;

  return to_jsonb(accepted_order);
end;
$$;

create or replace function public.create_daily_driver_settlements()
returns table (id bigint, driver_id bigint, settlement_date date, amount_satang integer, due_at timestamptz)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  local_now timestamp;
  cutoff_date date;
begin
  perform 1
  from public.drivers driver
  where driver.id in (
    select distinct ledger.driver_id
    from public.driver_fee_ledger ledger
    where ledger.settlement_id is null
      and ledger.fee_satang > 0
  )
  order by driver.id
  for update;

  local_now := clock_timestamp() at time zone 'Asia/Bangkok';
  cutoff_date := case
    when local_now::time >= time '20:00' then local_now::date
    else local_now::date - 1
  end;

  insert into public.driver_daily_settlements (driver_id, settlement_date, amount_satang, due_at)
  select
    ledger.driver_id,
    ledger.settlement_date,
    sum(ledger.fee_satang)::integer,
    ((ledger.settlement_date + 1)::timestamp at time zone 'Asia/Bangkok')
  from public.driver_fee_ledger ledger
  where ledger.settlement_date <= cutoff_date
    and ledger.settlement_id is null
    and ledger.fee_satang > 0
  group by ledger.driver_id, ledger.settlement_date
  on conflict (driver_id, settlement_date) do nothing;

  update public.driver_fee_ledger ledger
  set settlement_id = settlement.id
  from public.driver_daily_settlements settlement
  where settlement.driver_id = ledger.driver_id
    and settlement.settlement_date = ledger.settlement_date
    and ledger.settlement_date <= cutoff_date
    and ledger.settlement_id is null;

  return query
  select settlement.id, settlement.driver_id, settlement.settlement_date,
    settlement.amount_satang, settlement.due_at
  from public.driver_daily_settlements settlement
  where settlement.settlement_date <= cutoff_date
    and settlement.notified_at is null
    and settlement.status = 'OPEN';
end;
$$;

create or replace function public.submit_driver_payment(
  p_driver_id bigint,
  p_kind text,
  p_proof_path text default null
)
returns table (submission_id bigint, amount_satang integer)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  driver_deposit_status text;
  new_submission_id bigint;
  payment_amount integer;
  settlement_ids bigint[];
begin
  select deposit_status into driver_deposit_status
  from public.drivers
  where id = p_driver_id
  for update;

  if not found then
    raise exception 'driver not found';
  end if;

  if p_kind = 'DEPOSIT' then
    if driver_deposit_status <> 'UNPAID' or p_proof_path is null then
      raise exception 'deposit payment is not available';
    end if;
    payment_amount := 10000;
  elsif p_kind = 'FEE' then
    if p_proof_path is null then
      raise exception 'payment proof is required';
    end if;
    if exists (
      select 1 from public.driver_daily_settlements
      where driver_id = p_driver_id and status = 'OPEN' and payment_submission_id is not null
    ) then
      raise exception 'fee payment is already pending review';
    end if;
    select coalesce(array_agg(id), array[]::bigint[]), coalesce(sum(amount_satang), 0)::integer
    into settlement_ids, payment_amount
    from public.driver_daily_settlements
    where driver_id = p_driver_id and status = 'OPEN';
    if payment_amount <= 0 then
      raise exception 'no fee is due';
    end if;
  elsif p_kind = 'DEPOSIT_REFUND' then
    if driver_deposit_status <> 'PAID' then
      raise exception 'deposit refund is not available';
    end if;
    if exists (
      select 1 from public.driver_daily_settlements
      where driver_id = p_driver_id and status = 'OPEN'
    ) then
      raise exception 'unpaid fee exists';
    end if;
    if exists (
      select 1 from public.driver_fee_ledger
      where driver_id = p_driver_id and settlement_id is null and fee_satang > 0
    ) then
      raise exception 'unsettled fee exists';
    end if;
    if exists (
      select 1 from public.driver_payment_submissions
      where driver_id = p_driver_id and status = 'PENDING'
    ) then
      raise exception 'payment is pending review';
    end if;
    payment_amount := 10000;
  else
    raise exception 'invalid payment kind';
  end if;

  insert into public.driver_payment_submissions (driver_id, kind, amount_satang, proof_path)
  values (p_driver_id, p_kind, payment_amount, p_proof_path)
  returning id into new_submission_id;

  if p_kind = 'DEPOSIT' then
    update public.drivers set deposit_status = 'PENDING' where id = p_driver_id;
  elsif p_kind = 'DEPOSIT_REFUND' then
    update public.drivers set deposit_status = 'REFUND_REQUESTED', is_online = false where id = p_driver_id;
  elsif p_kind = 'FEE' then
    update public.driver_daily_settlements
    set payment_submission_id = new_submission_id
    where id = any(settlement_ids);
  end if;

  return query select new_submission_id, payment_amount;
end;
$$;

create or replace function public.review_driver_payment_submission(
  p_submission_id bigint,
  p_approve boolean,
  p_reason text,
  p_admin_line_user_id text
)
returns table (result text, driver_id bigint, kind text, amount_satang integer)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  payment public.driver_payment_submissions%rowtype;
  current_deposit_status text;
  affected_rows integer;
begin
  select * into payment
  from public.driver_payment_submissions
  where id = p_submission_id
  for update;

  if not found then
    return query select 'NOT_FOUND'::text, null::bigint, null::text, null::integer;
    return;
  end if;
  if payment.status <> 'PENDING' then
    return query select 'ALREADY_REVIEWED'::text, payment.driver_id, payment.kind, payment.amount_satang;
    return;
  end if;

  select deposit_status into current_deposit_status
  from public.drivers
  where id = payment.driver_id
  for update;
  if not found then
    raise exception 'payment driver not found';
  end if;

  if (payment.kind = 'DEPOSIT' and current_deposit_status <> 'PENDING')
    or (payment.kind = 'DEPOSIT_REFUND' and current_deposit_status <> 'REFUND_REQUESTED') then
    raise exception 'driver payment state changed';
  end if;
  if payment.kind = 'DEPOSIT_REFUND' and p_approve and (
    exists (
      select 1 from public.driver_daily_settlements
      where driver_id = payment.driver_id and status = 'OPEN'
    )
    or exists (
      select 1 from public.driver_fee_ledger
      where driver_id = payment.driver_id and settlement_id is null and fee_satang > 0
    )
  ) then
    return query select 'FEE_REQUIRED'::text, payment.driver_id, payment.kind, payment.amount_satang;
    return;
  end if;

  update public.driver_payment_submissions
  set status = case when p_approve then 'APPROVED' else 'REJECTED' end,
      rejection_reason = case when p_approve then null else left(coalesce(p_reason, 'สลิปไม่ถูกต้อง'), 250) end,
      reviewed_by = p_admin_line_user_id,
      reviewed_at = now()
  where id = p_submission_id;

  if payment.kind = 'DEPOSIT' then
    update public.drivers
    set deposit_status = case when p_approve then 'PAID' else 'UNPAID' end
    where id = payment.driver_id and deposit_status = 'PENDING';
    get diagnostics affected_rows = row_count;
    if affected_rows <> 1 then
      raise exception 'deposit state changed';
    end if;
  elsif payment.kind = 'DEPOSIT_REFUND' then
    update public.drivers
    set deposit_status = case when p_approve then 'UNPAID' else 'PAID' end
    where id = payment.driver_id and deposit_status = 'REFUND_REQUESTED';
    get diagnostics affected_rows = row_count;
    if affected_rows <> 1 then
      raise exception 'deposit state changed';
    end if;
  elsif payment.kind = 'FEE' then
    if p_approve then
      update public.driver_daily_settlements
      set status = 'PAID', paid_at = now()
      where payment_submission_id = p_submission_id and status = 'OPEN';
      get diagnostics affected_rows = row_count;
    else
      update public.driver_daily_settlements
      set payment_submission_id = null
      where payment_submission_id = p_submission_id and status = 'OPEN';
      get diagnostics affected_rows = row_count;
    end if;
    if affected_rows = 0 then
      raise exception 'fee settlement is missing';
    end if;
  end if;

  return query select 'REVIEWED'::text, payment.driver_id, payment.kind, payment.amount_satang;
end;
$$;

revoke all on function public.create_daily_driver_settlements() from public, anon, authenticated;
revoke all on function public.accept_driver_order(bigint, bigint) from public, anon, authenticated;
revoke all on function public.submit_driver_payment(bigint, text, text) from public, anon, authenticated;
revoke all on function public.review_driver_payment_submission(bigint, boolean, text, text) from public, anon, authenticated;
grant execute on function public.create_daily_driver_settlements() to service_role;
grant execute on function public.accept_driver_order(bigint, bigint) to service_role;
grant execute on function public.submit_driver_payment(bigint, text, text) to service_role;
grant execute on function public.review_driver_payment_submission(bigint, boolean, text, text) to service_role;
