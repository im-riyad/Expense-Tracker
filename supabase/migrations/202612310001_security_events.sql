-- Privacy-preserving security telemetry for application-observed events.
create table if not exists public.security_events (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  event_type text not null check (event_type in (
    'cloud_sign_in_failed','cloud_sign_in_succeeded',
    'password_reset_requested','password_reset_completed','cloud_password_changed',
    'pin_failed','pin_lockout_started','pin_unlocked','pin_reset_completed',
    'biometric_failed','biometric_succeeded'
  )),
  event_source text not null check (event_source in ('cloud_auth','device_pin','biometric')),
  created_at timestamptz not null default now()
);
create index if not exists security_events_created_at_idx on public.security_events (created_at desc);
create index if not exists security_events_user_created_idx on public.security_events (user_id, created_at desc);
alter table public.security_events enable row level security;
revoke all on public.security_events from anon, authenticated;
grant insert on public.security_events to authenticated;
grant usage, select on sequence public.security_events_id_seq to authenticated;
grant select, insert, delete on public.security_events to service_role;
drop policy if exists security_events_insert_own on public.security_events;
create policy security_events_insert_own on public.security_events
  for insert to authenticated with check (auth.uid() = user_id);
