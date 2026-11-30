alter table public.driver_profile_change_requests
  add column if not exists vehicle_type text,
  add column if not exists plate_number text;

alter table public.driver_profile_change_requests
  drop constraint if exists driver_profile_change_requests_doc_type_check;

alter table public.driver_profile_change_requests
  add constraint driver_profile_change_requests_doc_type_check
  check (doc_type in ('id_card', 'driver_license', 'criminal_record', 'selfie', 'vehicle_photo'));

alter table public.driver_documents
  drop constraint if exists driver_documents_doc_type_check;

alter table public.driver_documents
  add constraint driver_documents_doc_type_check
  check (doc_type in ('id_card', 'driver_license', 'criminal_record', 'selfie', 'vehicle_photo'));
