-- Настоящие показатели салона. Прямого доступа нет: RLS включён, политик нет, читать можно только через hub_salon с кодом.
create table if not exists public.salon_reports (
  key text primary key,
  payload jsonb not null,
  updated_at timestamptz not null default now()
);
alter table public.salon_reports enable row level security;
revoke all on public.salon_reports from anon, authenticated;

create or replace function public.hub_salon(p_code text)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
begin
  perform hub_guard(p_code);
  return (select payload || jsonb_build_object('updated_at', updated_at) from salon_reports where key = 'city-barber');
end $$;
revoke all on function public.hub_salon(text) from public;
grant execute on function public.hub_salon(text) to anon, authenticated;
