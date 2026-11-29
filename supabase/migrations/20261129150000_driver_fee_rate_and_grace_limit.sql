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
      round(order_price * 12)::integer,
      new.delivered_at,
      business_date
    )
    on conflict (order_id) do nothing;
  end if;
  return new;
end;
$$;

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
      select sum(fee_satang)
      from public.driver_fee_ledger
      where driver_id = p_driver_id
        and settlement_date <= local_date - 1
        and settlement_id is null
        and fee_satang > 0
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
