create table if not exists public.chat_password_reset_tokens (
  username text primary key,
  profile_id text not null,
  code_hash text not null,
  expires_at timestamptz not null,
  consumed_at timestamptz,
  failed_attempts integer not null default 0
);

alter table public.chat_password_reset_tokens enable row level security;
revoke all on public.chat_password_reset_tokens from public, anon, authenticated;
grant all on public.chat_password_reset_tokens to service_role;

create or replace function public.issue_chat_password_reset(
  p_username text,
  p_code_hash text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_profile_id text;
begin
  select profile.id::text
    into v_profile_id
    from public.profiles as profile
   where profile.username = p_username
     and not coalesce(profile.is_banned, false);

  if v_profile_id is null then
    return false;
  end if;

  insert into public.chat_password_reset_tokens (
    username, profile_id, code_hash, expires_at, consumed_at, failed_attempts
  ) values (
    p_username, v_profile_id, p_code_hash, now() + interval '15 minutes', null, 0
  )
  on conflict (username) do update
    set profile_id = excluded.profile_id,
        code_hash = excluded.code_hash,
        expires_at = excluded.expires_at,
        consumed_at = null,
        failed_attempts = 0;

  return true;
end;
$$;

create or replace function public.consume_chat_password_reset(
  p_username text,
  p_code_hash text,
  p_password_hash text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_token public.chat_password_reset_tokens%rowtype;
  v_updated integer;
begin
  select *
    into v_token
    from public.chat_password_reset_tokens
   where username = p_username
   for update;

  if not found or v_token.consumed_at is not null or v_token.expires_at <= now()
     or v_token.failed_attempts >= 5 then
    return false;
  end if;

  if v_token.code_hash <> p_code_hash then
    update public.chat_password_reset_tokens
       set failed_attempts = failed_attempts + 1
     where username = p_username;
    return false;
  end if;

  update public.profiles
     set password_hash = p_password_hash
   where id::text = v_token.profile_id
     and username = p_username
     and not coalesce(is_banned, false);

  get diagnostics v_updated = row_count;
  if v_updated <> 1 then
    return false;
  end if;

  update public.chat_password_reset_tokens
     set consumed_at = now()
   where username = p_username;

  return true;
end;
$$;

revoke all on function public.issue_chat_password_reset(text, text) from public, anon, authenticated;
revoke all on function public.consume_chat_password_reset(text, text, text) from public, anon, authenticated;
grant execute on function public.issue_chat_password_reset(text, text) to service_role;
grant execute on function public.consume_chat_password_reset(text, text, text) to service_role;