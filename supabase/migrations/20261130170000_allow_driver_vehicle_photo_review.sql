create table if not exists public.driver_profile_change_requests (
  id bigint generated always as identity primary key,
  driver_id text not null,
  name text not null,
  phone text not null,
  doc_type text check (doc_type in ('id_card', 'driver_license', 'criminal_record', 'selfie', 'vehicle_photo')),
  storage_path text,
  status text not null default 'PENDING' check (status in ('PENDING', 'APPROVED', 'REJECTED')),
  review_reason text,
  created_at timestamptz not null default now(),
  reviewed_at timestamptz,
  check ((doc_type is null) = (storage_path is null))
);

create unique index if not exists driver_profile_change_requests_pending_driver_idx
  on public.driver_profile_change_requests (driver_id)
  where status = 'PENDING';

alter table public.driver_profile_change_requests enable row level security;
grant all on public.driver_profile_change_requests to service_role;

alter table public.driver_profile_change_requests
  drop constraint if exists driver_profile_change_requests_doc_type_check;

alter table public.driver_profile_change_requests
  add constraint driver_profile_change_requests_doc_type_check
  check (doc_type in ('id_card', 'driver_license', 'criminal_record', 'selfie', 'vehicle_photo'));
