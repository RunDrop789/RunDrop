create or replace function public.reserve_driver_line_messages(
  p_event_type text,
  p_event_id bigint,
  p_driver_ids bigint[],
  p_order_ids bigint[]
)
returns table (reservation_id bigint, recipient_driver_id bigint, order_id bigint)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
#variable_conflict use_column
declare
  v_driver_id bigint;
  v_order_id bigint;
  v_reservation_id bigint;
  v_existing_status text;
  v_fee_satang integer;
begin
  if p_event_type is null or p_event_type not in ('NEW_JOB', 'DAILY_SETTLEMENT', 'PAYMENT_REVIEW') then
    raise exception 'invalid LINE message event type';
  end if;
  if p_event_id is null or p_event_id <= 0
    or coalesce(cardinality(p_driver_ids), 0) = 0
    or coalesce(cardinality(p_order_ids), 0) = 0 then
    raise exception 'LINE message reservation details are required';
  end if;
  if p_event_type = 'NEW_JOB'
    and (cardinality(p_order_ids) <> 1 or p_order_ids[1] <> p_event_id) then
    raise exception 'new-job message must use its order as the budget';
  end if;
  if p_event_type <> 'NEW_JOB' and cardinality(p_driver_ids) <> 1 then
    raise exception 'transactional LINE messages require one recipient';
  end if;
  if exists (
    select 1
    from unnest(p_order_ids) as requested(order_id)
    left join public.orders as order_row on order_row.id = requested.order_id
    where requested.order_id is null or order_row.id is null
  ) then
    raise exception 'LINE message order was not found';
  end if;

  for v_driver_id in
    select distinct requested.driver_id
    from unnest(p_driver_ids) as requested(driver_id)
    where requested.driver_id is not null and requested.driver_id > 0
    order by requested.driver_id
  loop
    if p_event_type = 'DAILY_SETTLEMENT' then
      if not exists (
        select 1
        from public.driver_daily_settlements as settlement
        where settlement.id = p_event_id
          and settlement.driver_id = v_driver_id
      ) or exists (
        select 1
        from unnest(p_order_ids) as requested(order_id)
        where not exists (
          select 1
          from public.driver_fee_ledger as ledger
          where ledger.order_id = requested.order_id
            and ledger.driver_id = v_driver_id
            and ledger.settlement_id = p_event_id
        )
      ) then
        raise exception 'settlement LINE message orders do not match the driver';
      end if;
    elsif p_event_type = 'PAYMENT_REVIEW' then
      if not exists (
        select 1
        from public.driver_payment_submissions as submission
        where submission.id = p_event_id
          and submission.driver_id = v_driver_id
          and submission.kind = 'FEE'
      ) or exists (
        select 1
        from unnest(p_order_ids) as requested(order_id)
        where not exists (
          select 1
          from public.driver_fee_ledger as ledger
          where ledger.order_id = requested.order_id
            and ledger.driver_id = v_driver_id
        )
      ) then
        raise exception 'payment LINE message orders do not match the driver';
      end if;
    end if;

    perform pg_advisory_xact_lock(
      hashtext(p_event_type),
      hashtext(p_event_id::text || ':' || v_driver_id::text)
    );

    for v_order_id, v_fee_satang in
      select order_row.id,
        coalesce(
          ledger.fee_satang,
          round(greatest(coalesce(order_row.price, 0)::numeric, 0) * 12)::integer
        )
      from public.orders as order_row
      left join public.driver_fee_ledger as ledger on ledger.order_id = order_row.id
      where order_row.id = any(p_order_ids)
      order by order_row.id
    loop
      insert into public.driver_line_order_budgets (order_id, fee_satang, budget_satang)
      values (v_order_id, v_fee_satang, floor(v_fee_satang::numeric * 0.20)::integer)
      on conflict (order_id) do nothing;
    end loop;

    perform budget.order_id
    from public.driver_line_order_budgets as budget
    where budget.order_id = any(p_order_ids)
    order by budget.order_id
    for update;

    select allocation.id, allocation.status
    into v_reservation_id, v_existing_status
    from public.driver_line_message_allocations as allocation
    where allocation.event_type = p_event_type
      and allocation.event_id = p_event_id
      and allocation.recipient_driver_id = v_driver_id
    for update;

    if found and v_existing_status <> 'FAILED' then
      continue;
    end if;

    select budget.order_id
    into v_order_id
    from public.driver_line_order_budgets as budget
    where budget.order_id = any(p_order_ids)
      and budget.budget_satang - budget.spent_satang >= 10
    order by budget.budget_satang - budget.spent_satang desc, budget.order_id
    limit 1;

    if not found then
      continue;
    end if;

    update public.driver_line_order_budgets as budget
    set spent_satang = budget.spent_satang + 10
    where budget.order_id = v_order_id;

    if v_reservation_id is null then
      insert into public.driver_line_message_allocations (
        event_type, event_id, recipient_driver_id, order_id
      ) values (
        p_event_type, p_event_id, v_driver_id, v_order_id
      )
      returning id into v_reservation_id;
    else
      update public.driver_line_message_allocations as allocation
      set order_id = v_order_id,
          status = 'RESERVED',
          created_at = now(),
          updated_at = now(),
          sent_at = null
      where allocation.id = v_reservation_id;
    end if;

    reservation_id := v_reservation_id;
    recipient_driver_id := v_driver_id;
    order_id := v_order_id;
    return next;
  end loop;
end;
$$;

revoke all on function public.reserve_driver_line_messages(text, bigint, bigint[], bigint[]) from public, anon, authenticated;
grant execute on function public.reserve_driver_line_messages(text, bigint, bigint[], bigint[]) to service_role;
notify pgrst, 'reload schema';
