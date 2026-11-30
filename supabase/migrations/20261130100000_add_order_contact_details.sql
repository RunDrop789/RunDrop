alter table public.orders
  add column if not exists pickup_contact_name text,
  add column if not exists pickup_contact_phone text,
  add column if not exists dropoff_contact_name text,
  add column if not exists dropoff_contact_phone text;
