alter table public.driver_payment_submissions
  add column if not exists admin_notification_attempted_at timestamptz,
  add column if not exists admin_notified_at timestamptz;

create or replace function public.claim_driver_payment_notification(
  p_driver_id bigint,
  p_submission_id bigint
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  claimed boolean;
begin
  update public.driver_payment_submissions as submission_row
  set admin_notification_attempted_at = clock_timestamp()
  where submission_row.id = p_submission_id
    and submission_row.driver_id = p_driver_id
    and submission_row.status = 'PENDING'
    and submission_row.admin_notified_at is null
    and (
      submission_row.admin_notification_attempted_at is null
      or submission_row.admin_notification_attempted_at <= clock_timestamp() - interval '60 seconds'
    )
  returning true into claimed;

  return coalesce(claimed, false);
end;
$$;

revoke all on function public.claim_driver_payment_notification(bigint, bigint) from public, anon, authenticated;
grant execute on function public.claim_driver_payment_notification(bigint, bigint) to service_role;
