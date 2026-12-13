-- Security & Workspace Lifecycle Fix (2026-12-13):
-- 1) Allow delete_workspace()'s FK ON DELETE SET NULL cascade to unfile
--    workspace notes authored by non-owner members when the parent workspace
--    no longer exists in public.workspaces.
-- 2) Require role = 'invited' on direct INSERT into public.workspace_members
--    so workspace owners cannot bypass the invite consent flow.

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

  -- Administrative sessions (SQL editor / service role) are not end users.
  if v_uid is null then
    if current_user in ('postgres', 'supabase_admin', 'service_role') then
      return new;
    end if;
    raise exception 'authentication required' using errcode = '42501';
  end if;

  if tg_op = 'INSERT' then
    if new.user_id = v_uid then
      return new;
    end if;
    -- The only legitimate insert carrying another owner is an upsert of an
    -- existing collaborative workspace row (ON CONFLICT DO UPDATE fires the
    -- INSERT trigger first, before the conflict resolves).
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

  -- UPDATE: ownership never moves.
  if new.user_id is distinct from old.user_id then
    raise exception 'note ownership is immutable' using errcode = '42501';
  end if;
  -- Only the owner may lock or unlock a note.
  if new.lock_hash is distinct from old.lock_hash
     and old.user_id is distinct from v_uid then
    raise exception 'only the note owner can lock or unlock a note'
      using errcode = '42501';
  end if;
  -- Only the owner may re-file a note into (or out of) a workspace, except when
  -- the parent workspace is being deleted (ON DELETE SET NULL). Even the owner
  -- must be a member of the destination workspace.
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

drop policy if exists "members_owner_insert" on public.workspace_members;
create policy "members_owner_insert"
on public.workspace_members for insert
to authenticated
with check (
  workspace_members.role = 'invited'
  and exists (
    select 1 from public.workspaces w
    where w.id = workspace_members.workspace_id
      and w.owner_id = (select auth.uid())
  )
);

-- 3) Close workspace-injection bypass on UPDATE public.notes:
--    Even the note owner must be a member of new.workspace_id when filing a note
--    into a shared workspace.
drop policy if exists notes_update_own_or_workspace on public.notes;
create policy notes_update_own_or_workspace on public.notes for update
  using (
    (select auth.uid()) = user_id
    or (
      workspace_id is not null
      and lock_hash is null
      and public.is_workspace_member(workspace_id)
    )
  )
  with check (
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

-- 4) Mask tags, folder, and reminder_at on locked notes in granted_notes().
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
    and n.deleted_at is null;
$$;

revoke all on function public.granted_notes() from public;
revoke all on function public.granted_notes() from anon;
grant execute on function public.granted_notes() to authenticated;
