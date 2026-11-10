-- ================================================================
-- HWADAM — 운영자(admin) 기능
-- schema.sql 적용 후 Supabase SQL Editor에서 한 번 실행하세요.
-- ================================================================

-- ─── admins ───────────────────────────────────────────────────
-- 운영자 목록. 앱(클라이언트)에서는 읽기만 가능하고
-- 추가/삭제는 SQL Editor(서비스 권한)에서만 할 수 있습니다.
create table if not exists public.admins (
  user_id    uuid primary key references public.profiles(id) on delete cascade,
  created_at timestamptz not null default now()
);

alter table public.admins enable row level security;

drop policy if exists "admins_select_own" on public.admins;
create policy "admins_select_own" on public.admins
  for select using (auth.uid() = user_id);
-- insert/update/delete 정책 없음 → 클라이언트에서 스스로 운영자 등록 불가

-- ─── is_admin() ───────────────────────────────────────────────
create or replace function public.is_admin()
returns boolean
language sql stable security definer
set search_path = public
as $$
  select exists (select 1 from public.admins where user_id = auth.uid());
$$;

revoke execute on function public.is_admin() from public, anon;
grant  execute on function public.is_admin() to authenticated;

-- ─── admin_reset_messages(target_room) ────────────────────────
-- target_room 이 null 이면 모든 방, 아니면 해당 방의 메시지만 삭제.
-- 계정/프로필/방은 그대로 두고 messages 만 지웁니다.
-- 반환값: 삭제된 메시지 수
create or replace function public.admin_reset_messages(target_room uuid default null)
returns integer
language plpgsql security definer
set search_path = public
as $$
declare
  deleted_count integer;
begin
  if not public.is_admin() then
    raise exception '운영자만 사용할 수 있습니다.' using errcode = '42501';
  end if;

  if target_room is null then
    delete from public.messages where true;
  else
    delete from public.messages where room_id = target_room;
  end if;

  get diagnostics deleted_count = row_count;
  return deleted_count;
end;
$$;

revoke execute on function public.admin_reset_messages(uuid) from public, anon;
grant  execute on function public.admin_reset_messages(uuid) to authenticated;

-- ─── 운영자 지정 ──────────────────────────────────────────────
insert into public.admins (user_id)
select id from public.profiles where nickname = 'zipgaza'
on conflict do nothing;

-- 확인: 아래 결과에 zipgaza 가 나오면 성공
select p.nickname as admin_nickname
from public.admins a join public.profiles p on p.id = a.user_id;

-- 운영자 해제가 필요할 때 (앞의 -- 를 지우고 실행):
-- delete from public.admins
-- where user_id = (select id from public.profiles where nickname = 'zipgaza');
