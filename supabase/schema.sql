-- ZEZHAconnect optional tables. Auth users are managed by Supabase Auth.
create table if not exists public.devices (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid references auth.users(id) on delete cascade,
  name text not null,
  created_at timestamptz default now()
);
create table if not exists public.sessions (
  id uuid primary key default gen_random_uuid(),
  viewer_id uuid references auth.users(id) on delete set null,
  device_id uuid references public.devices(id) on delete set null,
  started_at timestamptz default now(),
  ended_at timestamptz
);
alter table public.devices enable row level security;
alter table public.sessions enable row level security;
create policy "own devices" on public.devices for all using (auth.uid() = owner_id) with check (auth.uid() = owner_id);
create policy "own sessions" on public.sessions for all using (auth.uid() = viewer_id) with check (auth.uid() = viewer_id);
