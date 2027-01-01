-- ZEZHAconnect Phase 2 schema (idempotent; safe to re-run).
create table if not exists public.devices (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid references auth.users(id) on delete cascade,
  name text not null,
  device_code text,
  last_seen_at timestamptz,
  auto_start boolean default false,
  is_revoked boolean default false,
  created_at timestamptz default now()
);

alter table public.devices add column if not exists device_code text;
alter table public.devices add column if not exists last_seen_at timestamptz;
alter table public.devices add column if not exists auto_start boolean default false;
alter table public.devices add column if not exists is_revoked boolean default false;

drop index if exists public.devices_owner_code_uidx;
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'devices_owner_device_code_key'
      and conrelid = 'public.devices'::regclass
  ) then
    alter table public.devices
      add constraint devices_owner_device_code_key unique (owner_id, device_code);
  end if;
end $$;

create table if not exists public.sessions (
  id uuid primary key default gen_random_uuid(),
  viewer_id uuid references auth.users(id) on delete set null,
  device_id uuid references public.devices(id) on delete set null,
  device_code text,
  viewer_email text,
  mode text default 'control',
  bytes_transferred bigint default 0,
  ended_reason text,
  started_at timestamptz default now(),
  ended_at timestamptz
);

alter table public.sessions add column if not exists device_code text;
alter table public.sessions add column if not exists viewer_email text;
alter table public.sessions add column if not exists mode text default 'control';
alter table public.sessions add column if not exists bytes_transferred bigint default 0;
alter table public.sessions add column if not exists ended_reason text;

alter table public.devices enable row level security;
alter table public.sessions enable row level security;

revoke all on public.devices from anon;
revoke all on public.sessions from anon;
grant select, insert, update, delete on public.devices to authenticated;
grant select, insert, update, delete on public.sessions to authenticated;

drop policy if exists "own devices" on public.devices;
create policy "own devices" on public.devices
  for all to authenticated using (auth.uid() = owner_id) with check (auth.uid() = owner_id);

drop policy if exists "own sessions" on public.sessions;
create policy "own sessions" on public.sessions
  for all to authenticated using (auth.uid() = viewer_id) with check (auth.uid() = viewer_id);
