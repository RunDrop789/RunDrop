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
      and ledger_row.fee_satang > 0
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
    sum(ledger_row.fee_satang)::integer,
    ((ledger_row.settlement_date + 1)::timestamp at time zone 'Asia/Bangkok')
  from public.driver_fee_ledger as ledger_row
  where ledger_row.settlement_date <= cutoff_date
    and ledger_row.settlement_id is null
    and ledger_row.fee_satang > 0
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
  select submission_row.*
  into payment
  from public.driver_payment_submissions as submission_row
  where submission_row.id = p_submission_id
  for update;

  if not found then
    return query select 'NOT_FOUND'::text, null::bigint, null::text, null::integer;
    return;
  end if;
  if payment.status <> 'PENDING' then
    return query select 'ALREADY_REVIEWED'::text, payment.driver_id, payment.kind, payment.amount_satang;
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
  if payment.kind = 'DEPOSIT_REFUND' and p_approve and (
    exists (
      select 1
      from public.driver_daily_settlements as settlement_row
      where settlement_row.driver_id = payment.driver_id
        and settlement_row.status = 'OPEN'
    )
    or exists (
      select 1
      from public.driver_fee_ledger as ledger_row
      where ledger_row.driver_id = payment.driver_id
        and ledger_row.settlement_id is null
        and ledger_row.fee_satang > 0
    )
  ) then
    return query select 'FEE_REQUIRED'::text, payment.driver_id, payment.kind, payment.amount_satang;
    return;
  end if;

  update public.driver_payment_submissions as submission_row
  set status = case when p_approve then 'APPROVED' else 'REJECTED' end,
      rejection_reason = case when p_approve then null else left(coalesce(p_reason, 'สลิปไม่ถูกต้อง'), 250) end,
      reviewed_by = p_admin_line_user_id,
      reviewed_at = now()
  where submission_row.id = p_submission_id;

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
      update public.driver_daily_settlements as settlement_row
      set status = 'PAID', paid_at = now()
      where settlement_row.payment_submission_id = p_submission_id
        and settlement_row.status = 'OPEN';
      get diagnostics affected_rows = row_count;
    else
      update public.driver_daily_settlements as settlement_row
      set payment_submission_id = null
      where settlement_row.payment_submission_id = p_submission_id
        and settlement_row.status = 'OPEN';
      get diagnostics affected_rows = row_count;
    end if;
    if affected_rows = 0 then
      raise exception 'fee settlement is missing';
    end if;
  end if;

  return query select 'REVIEWED'::text, payment.driver_id, payment.kind, payment.amount_satang;
end;
$$;
