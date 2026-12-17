-- v0.5.4 Security, Sync & Workspace Hardening (2026-12-17)
-- 1) Eliminate silent RETURN OLD in set_notes_updated_at() (fixes clock-skew ghost notes & 2099 workspace freeze).
-- 2) Add composite index (updated_at ASC, id ASC) for keyset cursor pagination & deterministic granted_notes() ordering.
-- 3) Bound individual tag lengths (<= 50 chars), note_shares.token length, and validate note_attachments path check.
-- 4) Transfer workspace notes to workspace owner on member removal/leave + enforce active membership in SELECT/Attachment/Storage RLS.
-- 5) Replace over-broad storage.objects FOR ALL policy (blocks in-place byte overwrites & post-kick access) and restrict dangerous HTML/SVG bucket MIME types.
-- 6) Block direct INSERT/UPDATE UUID-to-email oracle on note_grants & workspace_members, allow grantees to dismiss shared notes, and add delete_my_account().

-- 1) Monotonic server-clamped updated_at trigger ----------------------------

create or replace function public.set_notes_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_max_future timestamptz := v_now + interval '5 minutes';
begin
  if tg_op = 'INSERT' then
    if new.updated_at is null or new.updated_at > v_max_future then
      new.updated_at := v_now;
    end if;
    return new;
  end if;

  if new.updated_at is null or new.updated_at > v_max_future then
    new.updated_at := v_now;
  end if;

  if new.updated_at <= old.updated_at then
    new.updated_at := greatest(v_now, old.updated_at + interval '1 microsecond');
  end if;

  return new;
end;
$$;

drop trigger if exists notes_set_updated_at on public.notes;
create trigger notes_set_updated_at
before insert or update on public.notes
for each row
execute function public.set_notes_updated_at();

-- 2) Keyset pagination index & ordered granted_notes() ----------------------

create index if not exists notes_updated_id_asc_idx
  on public.notes (updated_at asc, id asc);

create or replace function public.granted_notes()
returns table (
  id uuid,
  user_id uuid,
  title text,
  body text,
  tags text[],
  is_pinned boolean,
  is_archived boolean,
  is_locked boolean,
  reminder_at timestamp with time zone,
  folder text,
  workspace_id uuid,
  deleted_at timestamp with time zone,
  created_at timestamp with time zone,
  updated_at timestamp with time zone
)
language sql
security definer
set search_path = ''
as $$
  select
    n.id,
    n.user_id,
    case when n.lock_hash is null then n.title else '' end as title,
    case when n.lock_hash is null then n.body else null end as body,
    case when n.lock_hash is null then n.tags else '{}'::text[] end as tags,
    n.is_pinned,
    n.is_archived,
    (n.lock_hash is not null) as is_locked,
    case when n.lock_hash is null then n.reminder_at else null end as reminder_at,
    case when n.lock_hash is null then n.folder else '' end as folder,
    n.workspace_id,
    n.deleted_at,
    n.created_at,
    n.updated_at
  from public.note_grants g
  join public.notes n on n.id = g.note_id
  where g.grantee_id = (select auth.uid())
    and n.deleted_at is null
  order by n.updated_at asc, n.id asc;
$$;

revoke all on function public.granted_notes() from public;
revoke all on function public.granted_notes() from anon;
grant execute on function public.granted_notes() to authenticated;

-- 3) Per-tag length, share token bounds & attachment path constraint --------

create or replace function public.notes_tags_length_ok(p_tags text[])
returns boolean
language sql
immutable
set search_path = ''
as $$
  select coalesce(
    not exists (
      select 1
      from unnest(p_tags) as t
      where t is null or char_length(t) > 50
    ),
    true
  );
$$;

update public.notes
set tags = array(
  select left(coalesce(t, ''), 50)
  from unnest(tags) as t
)
where not public.notes_tags_length_ok(tags);

alter table public.notes
  drop constraint if exists notes_tags_elem_length_check;

alter table public.notes
  add constraint notes_tags_elem_length_check
  check (public.notes_tags_length_ok(tags)) not valid;

alter table public.notes
  validate constraint notes_tags_elem_length_check;

alter table public.note_shares
  drop constraint if exists note_shares_token_length_check;

alter table public.note_shares
  add constraint note_shares_token_length_check
  check (char_length(token) between 16 and 128) not valid;

alter table public.note_shares
  validate constraint note_shares_token_length_check;

alter table public.note_attachments
  drop constraint if exists note_attachments_path_owner_check;

alter table public.note_attachments
  add constraint note_attachments_path_owner_check
  check (
    path like (user_id::text || '/' || note_id::text || '/%')
    and position('..' in path) = 0
  ) not valid;

alter table public.note_attachments
  validate constraint note_attachments_path_owner_check;

-- 4) Workspace departure ownership transfer & strict RLS --------------------

create or replace function public.guard_note_ownership()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_existing public.notes;
begin
  if new.workspace_id is not null and new.lock_hash is not null then
    raise exception 'locked notes cannot be placed in a shared workspace'
      using errcode = '42501';
  end if;

  -- Trusted internal RPC transfer on workspace member removal / leave.
  if coalesce(current_setting('tether.admin_transfer', true), '') = '1' then
    return new;
  end if;

  if v_uid is null then
    if current_user in ('postgres', 'supabase_admin', 'service_role') then
      return new;
    end if;
    raise exception 'authentication required' using errcode = '42501';
  end if;

  if tg_op = 'INSERT' then
    if new.user_id = v_uid then
      if new.workspace_id is not null and not public.is_workspace_member(new.workspace_id) then
        raise exception 'must be a workspace member to create a workspace note'
          using errcode = '42501';
      end if;
      return new;
    end if;
    select * into v_existing from public.notes where id = new.id;
    if v_existing.id is null
      or v_existing.user_id is distinct from new.user_id
      or v_existing.workspace_id is null
      or v_existing.lock_hash is not null
      or new.workspace_id is distinct from v_existing.workspace_id
      or not public.is_workspace_member(v_existing.workspace_id)
    then
      raise exception 'note owner must be the authenticated user'
        using errcode = '42501';
    end if;
    return new;
  end if;

  if new.user_id is distinct from old.user_id then
    raise exception 'note ownership is immutable' using errcode = '42501';
  end if;

  if new.lock_hash is distinct from old.lock_hash
     and old.user_id is distinct from v_uid then
    raise exception 'only the note owner can lock or unlock a note'
      using errcode = '42501';
  end if;

  if new.workspace_id is distinct from old.workspace_id then
    if old.user_id is distinct from v_uid then
      if not (
        new.workspace_id is null
        and old.workspace_id is not null
        and not exists (
          select 1 from public.workspaces w where w.id = old.workspace_id
        )
      ) then
        raise exception 'only the note owner can move it between workspaces'
          using errcode = '42501';
      end if;
    elsif new.workspace_id is not null
      and not public.is_workspace_member(new.workspace_id) then
      raise exception 'must be a workspace member to move a note into it'
        using errcode = '42501';
    end if;
  end if;

  return new;
end;
$$;

revoke all on function public.guard_note_ownership() from public;

create or replace function public.remove_workspace_member(p_workspace_id uuid, p_user_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner_id uuid;
begin
  select w.owner_id into v_owner_id
  from public.workspaces w
  where w.id = p_workspace_id and w.owner_id = (select auth.uid());

  if v_owner_id is null then
    raise exception 'only the workspace owner can remove members' using errcode = '42501';
  end if;

  if p_user_id = v_owner_id then
    return;
  end if;

  perform set_config('tether.admin_transfer', '1', true);
  update public.notes
  set user_id = v_owner_id
  where workspace_id = p_workspace_id
    and user_id = p_user_id;

  delete from public.workspace_members
  where workspace_id = p_workspace_id
    and user_id = p_user_id
    and role <> 'owner';
end;
$$;
revoke all on function public.remove_workspace_member(uuid, uuid) from public;
grant execute on function public.remove_workspace_member(uuid, uuid) to authenticated;

create or replace function public.leave_workspace(p_workspace_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_owner_id uuid;
begin
  if v_uid is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;

  select w.owner_id into v_owner_id
  from public.workspaces w
  where w.id = p_workspace_id;

  if v_owner_id is not null and v_owner_id <> v_uid then
    perform set_config('tether.admin_transfer', '1', true);
    update public.notes
    set user_id = v_owner_id
    where workspace_id = p_workspace_id
      and user_id = v_uid;
  end if;

  delete from public.workspace_members
  where workspace_id = p_workspace_id
    and user_id = v_uid
    and role <> 'owner';
end;
$$;
revoke all on function public.leave_workspace(uuid) from public;
grant execute on function public.leave_workspace(uuid) to authenticated;

drop policy if exists notes_select_own_or_workspace on public.notes;
create policy notes_select_own_or_workspace on public.notes for select
  using (
    (
      (select auth.uid()) = user_id
      and (workspace_id is null or public.is_workspace_member(workspace_id))
    )
    or (
      workspace_id is not null
      and lock_hash is null
      and public.is_workspace_member(workspace_id)
    )
  );

drop policy if exists notes_delete_own on public.notes;
create policy notes_delete_own on public.notes for delete
  using (
    (select auth.uid()) = user_id
    and (workspace_id is null or public.is_workspace_member(workspace_id))
  );

-- 5) Harden note_attachments & storage.objects policies ---------------------

update storage.buckets
set allowed_mime_types = array[
  'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp',
  'application/pdf', 'text/plain', 'text/markdown', 'text/csv', 'application/json',
  'application/zip', 'application/octet-stream',
  'audio/mpeg', 'audio/wav', 'audio/ogg', 'audio/webm', 'audio/mp4', 'audio/aac',
  'video/mp4', 'video/webm'
]
where id = 'attachments';

drop policy if exists attachments_select on public.note_attachments;
create policy attachments_select on public.note_attachments for select
  using (
    public.can_grantee_read_note_attachments(note_attachments.note_id)
    or exists (
      select 1 from public.notes n
      where n.id = note_attachments.note_id
        and (
          (n.user_id = (select auth.uid()) and (n.workspace_id is null or public.is_workspace_member(n.workspace_id)))
          or (n.workspace_id is not null and n.lock_hash is null and public.is_workspace_member(n.workspace_id))
        )
    )
  );

drop policy if exists attachments_delete on public.note_attachments;
create policy attachments_delete on public.note_attachments for delete
  using (
    exists (
      select 1 from public.notes n
      where n.id = note_attachments.note_id
        and (
          (n.user_id = (select auth.uid()) and (n.workspace_id is null or public.is_workspace_member(n.workspace_id)))
          or (
            note_attachments.user_id = (select auth.uid())
            and n.workspace_id is not null
            and n.lock_hash is null
            and public.is_workspace_member(n.workspace_id)
          )
        )
    )
  );

drop policy if exists "attachments owner manage objects" on storage.objects;
drop policy if exists "attachments authenticated insert" on storage.objects;
create policy "attachments authenticated insert" on storage.objects for insert
  to authenticated
  with check (
    bucket_id = 'attachments'
    and position('..' in name) = 0
    and (storage.foldername(name))[1] = (select auth.uid())::text
    and exists (
      select 1 from public.notes n
      where n.id::text = (storage.foldername(name))[2]
        and n.lock_hash is null
        and (
          (n.user_id = (select auth.uid()) and (n.workspace_id is null or public.is_workspace_member(n.workspace_id)))
          or (n.workspace_id is not null and public.is_workspace_member(n.workspace_id))
        )
    )
  );

drop policy if exists "attachments grantee read" on storage.objects;
create policy "attachments grantee read" on storage.objects for select
  to authenticated
  using (
    bucket_id = 'attachments'
    and (
      exists (
        select 1
        from public.note_attachments a
        where a.path = storage.objects.name
          and public.can_grantee_read_note_attachments(a.note_id)
      )
      or exists (
        select 1
        from public.note_attachments a
        join public.notes n on n.id = a.note_id
        where a.path = storage.objects.name
          and (
            (n.user_id = (select auth.uid()) and (n.workspace_id is null or public.is_workspace_member(n.workspace_id)))
            or (n.workspace_id is not null and n.lock_hash is null and public.is_workspace_member(n.workspace_id))
          )
      )
    )
  );

drop policy if exists "attachments owner delete objects" on storage.objects;
create policy "attachments owner delete objects" on storage.objects for delete
  to authenticated
  using (
    bucket_id = 'attachments'
    and (
      exists (
        select 1
        from public.note_attachments a
        join public.notes n on n.id = a.note_id
        where a.path = storage.objects.name
          and (
            (n.user_id = (select auth.uid()) and (n.workspace_id is null or public.is_workspace_member(n.workspace_id)))
            or (
              a.user_id = (select auth.uid())
              and n.workspace_id is not null
              and n.lock_hash is null
              and public.is_workspace_member(n.workspace_id)
            )
          )
      )
      or (
        -- Allow uploader to clean up their own orphan object if metadata insert failed.
        (storage.foldername(name))[1] = (select auth.uid())::text
        and not exists (select 1 from public.note_attachments a where a.path = storage.objects.name)
      )
    )
  );

-- 6) Block direct UUID-to-email stuffing, allow grantee dismiss, & account delete

revoke insert, update on public.note_grants from authenticated;
revoke insert, update on public.workspace_members from authenticated;

drop policy if exists "members_owner_insert" on public.workspace_members;
drop policy if exists "grants_grantee_delete" on public.note_grants;
create policy "grants_grantee_delete" on public.note_grants for delete
  to authenticated
  using ((select auth.uid()) = grantee_id);

create or replace function public.share_note_with_email(p_note_id uuid, p_email text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_clean_email text := lower(btrim(coalesce(p_email, '')));
  v_note record;
  v_grantee uuid;
begin
  if v_uid is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;

  if v_clean_email = '' or char_length(v_clean_email) > 320 or position('@' in v_clean_email) <= 1 then
    raise exception 'enter a valid email address' using errcode = '22023';
  end if;

  select id, user_id, lock_hash, deleted_at into v_note
  from public.notes
  where id = p_note_id and user_id = v_uid;
  if v_note.id is null then
    raise exception 'you can only share notes you own' using errcode = '42501';
  end if;
  if v_note.lock_hash is not null or v_note.deleted_at is not null then
    raise exception 'locked or trashed notes cannot be shared' using errcode = '42501';
  end if;

  select id into v_grantee
  from auth.users
  where lower(email) = v_clean_email;

  if v_grantee is not null and v_grantee <> v_uid then
    insert into public.note_grants (note_id, owner_id, grantee_id)
    values (v_note.id, v_note.user_id, v_grantee)
    on conflict (note_id, grantee_id) do nothing;
  end if;
end;
$$;
revoke all on function public.share_note_with_email(uuid, text) from public;
grant execute on function public.share_note_with_email(uuid, text) to authenticated;

create or replace function public.leave_shared_note(p_note_id uuid)
returns void
language sql
security definer
set search_path = ''
as $$
  delete from public.note_grants
  where note_id = p_note_id
    and grantee_id = (select auth.uid());
$$;
revoke all on function public.leave_shared_note(uuid) from public;
grant execute on function public.leave_shared_note(uuid) to authenticated;

create or replace function public.delete_my_account()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
begin
  if v_uid is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;

  delete from storage.objects
  where bucket_id = 'attachments'
    and (
      (storage.foldername(name))[1] = v_uid::text
      or exists (
        select 1
        from public.note_attachments a
        join public.notes n on n.id = a.note_id
        where a.path = storage.objects.name
          and n.user_id = v_uid
      )
    );

  delete from auth.users where id = v_uid;
end;
$$;
revoke all on function public.delete_my_account() from public;
revoke all on function public.delete_my_account() from anon;
grant execute on function public.delete_my_account() to authenticated;
