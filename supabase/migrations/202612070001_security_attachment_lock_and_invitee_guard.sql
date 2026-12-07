-- Security fix:
-- 1) Grantees on note_grants must not see attachment metadata or download
--    Storage objects for locked (lock_hash is not null) or trashed
--    (deleted_at is not null) notes.
-- 2) Pending workspace invitees (role = 'invited') must not be able to
--    enumerate workspace member emails and user IDs via workspace_members_list.

drop policy if exists attachments_select on public.note_attachments;
create policy attachments_select on public.note_attachments for select
  using (
    (select auth.uid()) = user_id
    or exists (
      select 1
      from public.note_grants g
      join public.notes n on n.id = g.note_id
      where g.note_id = note_attachments.note_id
        and g.grantee_id = (select auth.uid())
        and n.lock_hash is null
        and n.deleted_at is null
    )
    or exists (
      select 1 from public.notes n
      where n.id = note_attachments.note_id
        and n.workspace_id is not null
        and public.is_workspace_member(n.workspace_id)
    )
  );

drop policy if exists "attachments grantee read" on storage.objects;
create policy "attachments grantee read" on storage.objects for select
  using (
    bucket_id = 'attachments'
    and (
      exists (
        select 1
        from public.note_attachments a
        join public.note_grants g on g.note_id = a.note_id
        join public.notes n on n.id = a.note_id
        where a.path = objects.name
          and g.grantee_id = (select auth.uid())
          and n.lock_hash is null
          and n.deleted_at is null
      )
      or exists (
        select 1
        from public.note_attachments a
        join public.notes n on n.id = a.note_id
        where a.path = objects.name
          and n.workspace_id is not null
          and public.is_workspace_member(n.workspace_id)
      )
    )
  );

create or replace function public.workspace_members_list(p_workspace_id uuid)
returns table (user_id uuid, email text, role text)
language sql
security definer
set search_path = ''
as $$
  select m.user_id, u.email, m.role
  from public.workspace_members m
  join auth.users u on u.id = m.user_id
  where m.workspace_id = p_workspace_id
    and exists (
      select 1 from public.workspace_members m2
      where m2.workspace_id = p_workspace_id
        and m2.user_id = (select auth.uid())
        and m2.role in ('owner', 'member')
    )
  order by m.created_at;
$$;
revoke all on function public.workspace_members_list(uuid) from public;
grant execute on function public.workspace_members_list(uuid) to authenticated;
