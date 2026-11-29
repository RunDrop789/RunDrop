alter table public.driver_fee_ledger
  add column if not exists paid_fee_satang integer not null default 0;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'driver_fee_ledger_paid_fee_satang_check'
      and conrelid = 'public.driver_fee_ledger'::regclass
  ) then
    alter table public.driver_fee_ledger
      add constraint driver_fee_ledger_paid_fee_satang_check
      check (paid_fee_satang >= 0 and paid_fee_satang <= fee_satang);
  end if;
end;
$$;

alter table public.driver_payment_submissions
  add column if not exists applied_amount_satang integer;

update public.driver_fee_ledger as ledger_row
set paid_fee_satang = ledger_row.fee_satang
from public.driver_daily_settlements as settlement_row
where settlement_row.id = ledger_row.settlement_id
  and settlement_row.status = 'PAID'
  and ledger_row.paid_fee_satang = 0;

create table if not exists public.driver_payment_review_sessions (
  admin_line_user_id text primary key,
  submission_id bigint not null references public.driver_payment_submissions(id),
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

alter table public.driver_payment_review_sessions enable row level security;
grant all on public.driver_payment_review_sessions to service_role;

create or replace function public.create_daily_driver_settlements()
returns table (id bigint, driver_id bigint, settlement_date date, amount_satang integer, due_at timestamptz)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
#variable_conflict use_column
declare
  local_now timestamp;
  cutoff_date date;
begin
  perform 1
  from public.drivers as driver_row
  where driver_row.id in (
    select distinct ledger_row.driver_id
    from public.driver_fee_ledger as ledger_row
    where ledger_row.settlement_id is null
      and ledger_row.fee_satang > ledger_row.paid_fee_satang
  )
  order by driver_row.id
  for update;

  local_now := clock_timestamp() at time zone 'Asia/Bangkok';
  cutoff_date := case
    when local_now::time >= time '20:00' then local_now::date
    else local_now::date - 1
  end;

  insert into public.driver_daily_settlements (driver_id, settlement_date, amount_satang, due_at)
  select
    ledger_row.driver_id,
    ledger_row.settlement_date,
    sum(ledger_row.fee_satang - ledger_row.paid_fee_satang)::integer,
    ((ledger_row.settlement_date + 1)::timestamp at time zone 'Asia/Bangkok')
  from public.driver_fee_ledger as ledger_row
  where ledger_row.settlement_date <= cutoff_date
    and ledger_row.settlement_id is null
    and ledger_row.fee_satang > ledger_row.paid_fee_satang
  group by ledger_row.driver_id, ledger_row.settlement_date
  on conflict (driver_id, settlement_date) do nothing;

  update public.driver_fee_ledger as ledger_row
  set settlement_id = settlement_row.id
  from public.driver_daily_settlements as settlement_row
  where settlement_row.driver_id = ledger_row.driver_id
    and settlement_row.settlement_date = ledger_row.settlement_date
    and ledger_row.settlement_date <= cutoff_date
    and ledger_row.settlement_id is null;

  return query
  select settlement_row.id, settlement_row.driver_id, settlement_row.settlement_date,
    settlement_row.amount_satang, settlement_row.due_at
  from public.driver_daily_settlements as settlement_row
  where settlement_row.settlement_date <= cutoff_date
    and settlement_row.notified_at is null
    and settlement_row.status = 'OPEN';
end;
$$;

create or replace function public.accept_driver_order(p_driver_id bigint, p_order_id bigint)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
#variable_conflict use_column
declare
  driver_deposit_status text;
  driver_is_online boolean;
  local_date date;
  accepted_order public.orders%rowtype;
  overdue_fee_satang bigint;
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

  select
    coalesce((
      select sum(amount_satang)
      from public.driver_daily_settlements
      where driver_id = p_driver_id
        and status = 'OPEN'
        and due_at <= clock_timestamp()
    ), 0)
    + coalesce((
      select sum(fee_satang - paid_fee_satang)
      from public.driver_fee_ledger
      where driver_id = p_driver_id
        and settlement_date <= local_date - 1
        and settlement_id is null
        and fee_satang > paid_fee_satang
    ), 0)
  into overdue_fee_satang;

  if overdue_fee_satang > 10000 then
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
#variable_conflict use_column
declare
  driver_deposit_status text;
  new_submission_id bigint;
  payment_amount integer;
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
      select 1
      from public.driver_payment_submissions
      where driver_id = p_driver_id and kind = 'FEE' and status = 'PENDING'
    ) then
      raise exception 'fee payment is already pending review';
    end if;
    select coalesce(sum(fee_satang - paid_fee_satang), 0)::integer
    into payment_amount
    from public.driver_fee_ledger
    where driver_id = p_driver_id
      and fee_satang > paid_fee_satang;
    if payment_amount <= 0 then
      raise exception 'no fee is due';
    end if;
  elsif p_kind = 'DEPOSIT_REFUND' then
    if driver_deposit_status <> 'PAID' then
      raise exception 'deposit refund is not available';
    end if;
    if exists (
      select 1
      from public.driver_fee_ledger
      where driver_id = p_driver_id
        and fee_satang > paid_fee_satang
    ) then
      raise exception 'unpaid fee exists';
    end if;
    if exists (
      select 1
      from public.driver_payment_submissions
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
    where driver_id = p_driver_id and status = 'OPEN';
  end if;

  return query select new_submission_id, payment_amount;
end;
$$;

drop function public.review_driver_payment_submission(bigint, boolean, text, text);

create function public.review_driver_payment_submission(
  p_submission_id bigint,
  p_approve boolean,
  p_reason text,
  p_admin_line_user_id text,
  p_deduct_amount_satang integer
)
returns table (
  result text,
  driver_id bigint,
  kind text,
  amount_satang integer,
  applied_amount_satang integer
)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
#variable_conflict use_column
declare
  payment public.driver_payment_submissions%rowtype;
  current_deposit_status text;
  affected_rows integer;
  outstanding_fee_satang bigint;
  remaining_to_apply bigint;
  ledger_row record;
  amount_to_apply integer;
begin
  select submission_row.*
  into payment
  from public.driver_payment_submissions as submission_row
  where submission_row.id = p_submission_id
  for update;

  if not found then
    return query select 'NOT_FOUND'::text, null::bigint, null::text, null::integer, null::integer;
    return;
  end if;
  if payment.status <> 'PENDING' then
    return query select 'ALREADY_REVIEWED'::text, payment.driver_id, payment.kind,
      payment.amount_satang, payment.applied_amount_satang;
    return;
  end if;

  select driver_row.deposit_status
  into current_deposit_status
  from public.drivers as driver_row
  where driver_row.id = payment.driver_id
  for update;
  if not found then
    raise exception 'payment driver not found';
  end if;

  if (payment.kind = 'DEPOSIT' and current_deposit_status <> 'PENDING')
    or (payment.kind = 'DEPOSIT_REFUND' and current_deposit_status <> 'REFUND_REQUESTED') then
    raise exception 'driver payment state changed';
  end if;
  if payment.kind = 'DEPOSIT_REFUND' and p_approve and exists (
    select 1
    from public.driver_fee_ledger as ledger_row
    where ledger_row.driver_id = payment.driver_id
      and ledger_row.fee_satang > ledger_row.paid_fee_satang
  ) then
    return query select 'FEE_REQUIRED'::text, payment.driver_id, payment.kind,
      payment.amount_satang, payment.applied_amount_satang;
    return;
  end if;

  if payment.kind = 'FEE' and p_approve then
    if p_deduct_amount_satang is null
      or p_deduct_amount_satang <= 0
      or p_deduct_amount_satang > payment.amount_satang then
      return query select 'INVALID_FEE_AMOUNT'::text, payment.driver_id, payment.kind,
        payment.amount_satang, null::integer;
      return;
    end if;

    select coalesce(sum(ledger_row.fee_satang - ledger_row.paid_fee_satang), 0)
    into outstanding_fee_satang
    from public.driver_fee_ledger as ledger_row
    where ledger_row.driver_id = payment.driver_id
      and ledger_row.fee_satang > ledger_row.paid_fee_satang;

    if p_deduct_amount_satang > outstanding_fee_satang then
      return query select 'FEE_AMOUNT_EXCEEDS_BALANCE'::text, payment.driver_id, payment.kind,
        payment.amount_satang, null::integer;
      return;
    end if;
  elsif p_deduct_amount_satang is not null then
    return query select 'INVALID_FEE_AMOUNT'::text, payment.driver_id, payment.kind,
      payment.amount_satang, null::integer;
    return;
  end if;

  update public.driver_payment_submissions as submission_row
  set status = case when p_approve then 'APPROVED' else 'REJECTED' end,
      rejection_reason = case when p_approve then null else left(coalesce(p_reason, 'สลิปไม่ถูกต้อง'), 250) end,
      reviewed_by = p_admin_line_user_id,
      reviewed_at = now(),
      applied_amount_satang = case
        when p_approve and payment.kind = 'FEE' then p_deduct_amount_satang
        else null
      end
  where submission_row.id = p_submission_id
  returning submission_row.* into payment;

  if payment.kind = 'DEPOSIT' then
    update public.drivers as driver_row
    set deposit_status = case when p_approve then 'PAID' else 'UNPAID' end
    where driver_row.id = payment.driver_id
      and driver_row.deposit_status = 'PENDING';
    get diagnostics affected_rows = row_count;
    if affected_rows <> 1 then
      raise exception 'deposit state changed';
    end if;
  elsif payment.kind = 'DEPOSIT_REFUND' then
    update public.drivers as driver_row
    set deposit_status = case when p_approve then 'UNPAID' else 'PAID' end
    where driver_row.id = payment.driver_id
      and driver_row.deposit_status = 'REFUND_REQUESTED';
    get diagnostics affected_rows = row_count;
    if affected_rows <> 1 then
      raise exception 'deposit state changed';
    end if;
  elsif payment.kind = 'FEE' then
    if p_approve then
      remaining_to_apply := p_deduct_amount_satang;
      for ledger_row in
        select ledger.id, ledger.fee_satang - ledger.paid_fee_satang as remaining_satang
        from public.driver_fee_ledger as ledger
        where ledger.driver_id = payment.driver_id
          and ledger.fee_satang > ledger.paid_fee_satang
        order by ledger.delivered_at, ledger.order_id
        for update
      loop
        amount_to_apply := least(remaining_to_apply, ledger_row.remaining_satang)::integer;
        update public.driver_fee_ledger as ledger
        set paid_fee_satang = ledger.paid_fee_satang + amount_to_apply
        where ledger.id = ledger_row.id;
        remaining_to_apply := remaining_to_apply - amount_to_apply;
        exit when remaining_to_apply = 0;
      end loop;

      update public.driver_daily_settlements as settlement
      set amount_satang = case when balance.remaining_satang > 0
            then balance.remaining_satang else settlement.amount_satang end,
          status = case when balance.remaining_satang > 0 then 'OPEN' else 'PAID' end,
          paid_at = case when balance.remaining_satang > 0 then null else now() end,
          payment_submission_id = null
      from (
        select ledger.settlement_id,
          sum(ledger.fee_satang - ledger.paid_fee_satang)::integer as remaining_satang
        from public.driver_fee_ledger as ledger
        where ledger.driver_id = payment.driver_id
          and ledger.settlement_id is not null
        group by ledger.settlement_id
      ) as balance
      where settlement.id = balance.settlement_id
        and settlement.driver_id = payment.driver_id
        and settlement.status = 'OPEN';
    else
      update public.driver_daily_settlements as settlement
      set payment_submission_id = null
      where settlement.payment_submission_id = p_submission_id
        and settlement.status = 'OPEN';
    end if;
  end if;

  return query select 'REVIEWED'::text, payment.driver_id, payment.kind,
    payment.amount_satang, payment.applied_amount_satang;
end;
$$;

revoke all on function public.create_daily_driver_settlements() from public, anon, authenticated;
revoke all on function public.accept_driver_order(bigint, bigint) from public, anon, authenticated;
revoke all on function public.submit_driver_payment(bigint, text, text) from public, anon, authenticated;
revoke all on function public.review_driver_payment_submission(bigint, boolean, text, text, integer) from public, anon, authenticated;
grant execute on function public.create_daily_driver_settlements() to service_role;
grant execute on function public.accept_driver_order(bigint, bigint) to service_role;
grant execute on function public.submit_driver_payment(bigint, text, text) to service_role;
grant execute on function public.review_driver_payment_submission(bigint, boolean, text, text, integer) to service_role;
notify pgrst, 'reload schema';
