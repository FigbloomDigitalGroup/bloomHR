-- Company Admins from the platform, review follow-up to 20261208100000_platform_company_admins.sql (PR #441):
--
--   1. The last ADMIN, whoever changes roles. platform_member_changed() takes the advisory lock
--      platform_member_changed:<tenant> and never takes back the last active ADMIN, but HR's own role changes
--      (admin_routes.js, anything else writing memberships) didn't take it: an HR demote and a platform demote at once
--      could each see the other still ADMIN and leave none. Now a trigger on memberships takes the same lock whenever an
--      active ADMIN of a platform-linked company stops being one (role, status, another company, or removed), so the
--      two paths are applied one after the other and the platform always counts what HR did. A role change away from
--      ADMIN that would leave no active ADMIN is refused (the platform's own demote never does that either);
--      suspending or removing the last ADMIN is only serialised (current behaviour, kept pending the owner's decision).
--   2. In order. platform_member_changed() takes p_occurred_at (required): the newest occurred_at applied per
--      (company, person) is kept in platform_member_event_order; an older event arriving later is "stale" and changes
--      nothing (a promote retried after a newer demote stays demoted). The 4-argument version stays for one release as
--      a thin wrapper (occurred_at = now()), so the server running before this deploy keeps working; a later migration
--      drops it.
--   3. The INSERT trigger marks a new ADMIN login as the platform's only when it came from the company-admin
--      invitation itself: that invitation is accepted and is the newest invitation for the address. An ADMIN HR gave
--      (HR's own invitation, or a login added in HR) stays HR's. Accepting an invitation now marks it accepted before
--      the membership is made, so the trigger can see it.
--   4. An invitation HR made itself that the company level upgraded to ADMIN is remembered (invite_queue
--      platform_prior_*): taken back, it is HR's again (back in place if still queued, queued again if its
--      company-admin link was revoked), never "skipped". A login made from it goes back to HR's role, not STAFF.
--
-- Add-only for data (one table, four columns); functions and triggers replaced. Safe to run again.

create table if not exists public.platform_member_event_order (
  tenant_id uuid not null references public.tenants (id) on delete cascade,
  person text not null,
  occurred_at timestamptz not null,
  updated_at timestamptz not null default now(),
  primary key (tenant_id, person)
);
alter table public.platform_member_event_order enable row level security;
-- server only (no grants below); the company's own policy as every company table has (platform_member_removals')
drop policy if exists tenant_isolation on public.platform_member_event_order;
create policy tenant_isolation on public.platform_member_event_order as restrictive for all
  using (tenant_id = (select public.current_tenant_id()))
  with check (tenant_id = (select public.current_tenant_id()));
revoke all on table public.platform_member_event_order from public, anon, authenticated;
grant select, insert, update, delete on table public.platform_member_event_order to service_role;

alter table public.invite_queue add column if not exists platform_prior_role text;
alter table public.invite_queue add column if not exists platform_prior_company_role uuid;
alter table public.invite_queue add column if not exists platform_prior_requested_by uuid;
alter table public.invite_queue add column if not exists platform_prior_via_platform boolean;

-- 1. Never leave a platform-linked company without an active ADMIN, serialised with platform_member_changed()
create or replace function public.membership_keep_an_admin() returns trigger
language plpgsql security definer set search_path = public, auth as $$
declare
  v_others integer;
begin
  if upper(coalesce(old.role, '')) <> 'ADMIN' or upper(coalesce(old.account_status, 'ACTIVE')) <> 'ACTIVE' then
    return case when tg_op = 'DELETE' then old else new end;
  end if;
  if tg_op = 'UPDATE' and new.tenant_id = old.tenant_id and upper(coalesce(new.role, '')) = 'ADMIN'
     and upper(coalesce(new.account_status, 'ACTIVE')) = 'ACTIVE' then
    return new;
  end if;
  -- only companies on the platform (where the company level changes ADMINs too); a company or login being deleted
  -- takes its memberships with it
  if not exists (select 1 from public.tenants x where x.id = old.tenant_id and x.platform_tenant_id is not null)
     or not exists (select 1 from auth.users u where u.id = old.user_id) then
    return case when tg_op = 'DELETE' then old else new end;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('platform_member_changed:' || old.tenant_id::text, 0));
  -- counted after the lock (a new snapshot): a platform change that just committed is seen
  select count(*) into v_others from public.memberships m
  where m.tenant_id = old.tenant_id and m.user_id <> old.user_id
    and upper(m.role) = 'ADMIN' and upper(coalesce(m.account_status, 'ACTIVE')) = 'ACTIVE';
  if v_others = 0 and tg_op = 'UPDATE' and new.tenant_id = old.tenant_id and upper(coalesce(new.role, '')) <> 'ADMIN' then
    raise exception 'The company needs at least one active administrator: make someone else an administrator first'
      using errcode = 'P0001', hint = 'last_admin';
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end $$;
revoke all on function public.membership_keep_an_admin() from public, anon, authenticated;
drop trigger if exists memberships_keep_an_admin on public.memberships;
create trigger memberships_keep_an_admin before update or delete on public.memberships
  for each row execute function public.membership_keep_an_admin();

-- 3. (20261208100000's trigger) a new ADMIN login is the platform's only if it came from the company-admin invitation
create or replace function public.membership_platform_admin() returns trigger
language plpgsql security definer set search_path = public, auth as $$
declare
  q public.invite_queue;
  v_email text;
begin
  if coalesce(current_setting('bloomhr.platform_admin_change', true), '') = 'on' then
    return new;
  end if;
  if tg_op = 'UPDATE' then
    if (new.role is distinct from old.role or new.company_role_id is distinct from old.company_role_id)
       and new.admin_from_platform and old.admin_from_platform then
      new.admin_from_platform := false;
      new.platform_prior_role := null;
      new.platform_prior_company_role := null;
    end if;
    return new;
  end if;
  -- INSERT
  new.admin_from_platform := false;
  new.platform_prior_role := null;
  new.platform_prior_company_role := null;
  if upper(coalesce(new.role, '')) = 'ADMIN' then
    select lower(btrim(u.email)) into v_email from auth.users u where u.id = new.user_id;
    if v_email is not null then
      -- the company-admin invitation was accepted just now, and is the newest invitation for this address here (a
      -- newer one, HR's, replaces its link: then the login is HR's)
      select qq.* into q
      from public.invite_queue qq
      join public.invitations i on i.id = qq.invitation_id
      where qq.tenant_id = new.tenant_id
        and lower(qq.email) = v_email
        and qq.company_admin
        and upper(qq.role) = 'ADMIN'
        and qq.status in ('sending', 'sent')
        and i.status = 'accepted'
        and i.accepted_at > now() - interval '1 hour'
        and not exists (select 1 from public.invitations o
                        where o.tenant_id = new.tenant_id and lower(o.email) = v_email and o.id <> i.id
                          and o.created_at >= i.created_at)
      order by qq.id desc limit 1;
      if q.id is not null then
        new.admin_from_platform := true;
        new.platform_prior_role := coalesce(nullif(upper(q.platform_prior_role), 'ADMIN'), 'STAFF');
        new.platform_prior_company_role := q.platform_prior_company_role;
        update public.invite_queue set company_admin = false, platform_prior_role = null, platform_prior_company_role = null,
               platform_prior_requested_by = null, platform_prior_via_platform = null, updated_at = now()
        where tenant_id = new.tenant_id and company_admin and lower(email) = v_email;
      end if;
    end if;
  end if;
  return new;
end $$;
revoke all on function public.membership_platform_admin() from public, anon, authenticated;

-- (20261019700000's accept functions) the invitation is marked accepted before the membership is made
create or replace function public.accept_invitation(p_token text) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_inv public.invitations;
  v_email text;
  v_company_role uuid;
begin
  if auth.uid() is null then
    raise exception 'Not signed in' using errcode = '42501';
  end if;

  select i.* into v_inv
  from public.invitations i
  join public.tenants t on t.id = i.tenant_id and t.status = 'active'
  where i.token_hash = public.hash_invite_token(p_token) and i.status = 'pending' and i.expires_at > now()
  for update of i;
  if not found then
    raise exception 'This invitation is not valid any more' using errcode = '22023';
  end if;

  select lower(u.email) into v_email from auth.users u where u.id = auth.uid();
  if v_email is distinct from lower(v_inv.email) then
    raise exception 'This invitation was sent to a different email address' using errcode = '42501';
  end if;

  -- accepted before the membership is made, so the memberships trigger can tell which invitation it came from
  update public.invitations
    set status = 'accepted', accepted_at = now(), accepted_by = auth.uid()
    where id = v_inv.id;
  v_company_role := public.invitation_company_role(v_inv.tenant_id, v_inv.role, v_inv.company_role_id);
  insert into public.memberships (user_id, tenant_id, role, company_role_id, account_status)
  values (auth.uid(), v_inv.tenant_id, v_inv.role, v_company_role, 'ACTIVE')
  on conflict (user_id, tenant_id) do update
    set role = excluded.role, company_role_id = excluded.company_role_id, account_status = 'ACTIVE',
        -- what the INSERT trigger decided (from the company-admin invitation, or not) holds here too
        admin_from_platform = excluded.admin_from_platform, platform_prior_role = excluded.platform_prior_role,
        platform_prior_company_role = excluded.platform_prior_company_role;

  -- they joined to work there: make it their current company
  update public.user_profiles
    set tenant_id = v_inv.tenant_id, role = v_inv.role, account_status = 'ACTIVE'
    where user_id = auth.uid();


  return v_inv.tenant_id;
end;
$$;

create or replace function public.accept_my_invitation(p_id uuid) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_inv public.invitations;
  v_email text;
  v_confirmed timestamptz;
  v_company_role uuid;
begin
  if auth.uid() is null then
    raise exception 'Not signed in' using errcode = '42501';
  end if;

  select lower(u.email), u.email_confirmed_at into v_email, v_confirmed from auth.users u where u.id = auth.uid();
  if v_confirmed is null then
    raise exception 'Confirm your email address first' using errcode = '42501';
  end if;

  select i.* into v_inv
  from public.invitations i
  join public.tenants t on t.id = i.tenant_id and t.status = 'active'
  where i.id = p_id and i.status = 'pending' and i.expires_at > now() and lower(i.email) = v_email
  for update of i;
  if not found then
    raise exception 'This invitation is not valid any more' using errcode = '22023';
  end if;

  -- accepted before the membership is made, so the memberships trigger can tell which invitation it came from
  update public.invitations
    set status = 'accepted', accepted_at = now(), accepted_by = auth.uid()
    where id = v_inv.id;
  v_company_role := public.invitation_company_role(v_inv.tenant_id, v_inv.role, v_inv.company_role_id);
  insert into public.memberships (user_id, tenant_id, role, company_role_id, account_status)
  values (auth.uid(), v_inv.tenant_id, v_inv.role, v_company_role, 'ACTIVE')
  on conflict (user_id, tenant_id) do update
    set role = excluded.role, company_role_id = excluded.company_role_id, account_status = 'ACTIVE',
        -- what the INSERT trigger decided (from the company-admin invitation, or not) holds here too
        admin_from_platform = excluded.admin_from_platform, platform_prior_role = excluded.platform_prior_role,
        platform_prior_company_role = excluded.platform_prior_company_role;

  update public.user_profiles
    set tenant_id = v_inv.tenant_id, role = v_inv.role, account_status = 'ACTIVE'
    where user_id = auth.uid();


  return v_inv.tenant_id;
end;
$$;


-- 2 and 4. (20261208100000's platform_member_changed) in order, with HR's own invitations kept
create or replace function public.platform_member_changed(
  p_platform_tenant uuid, p_sub text, p_email text, p_is_admin boolean, p_occurred_at timestamptz
) returns jsonb
language plpgsql security definer set search_path = public, auth as $$
declare
  t public.tenants;
  m public.memberships;
  v_open public.invite_queue;
  v_user uuid;
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_sub text := nullif(btrim(coalesce(p_sub, '')), '');
  v_admins integer;
  v_queue_id bigint;
  v_prior_role text;
  v_prior_company_role uuid;
  v_key text;
  v_last timestamptz;
begin
  if p_occurred_at is null then
    raise exception 'occurred_at is required' using errcode = '22023';
  end if;
  select * into t from public.tenants where platform_tenant_id = p_platform_tenant;
  if not found then
    return jsonb_build_object('outcome', 'no_company');
  end if;
  perform pg_advisory_xact_lock(hashtextextended('platform_member_changed:' || t.id::text, 0));

  -- in order: an event older than the newest applied for this person is dropped (a promote retried after a demote)
  v_key := coalesce(v_sub, case when v_email <> '' then 'email:' || v_email end);
  if v_key is not null then
    select o.occurred_at into v_last from public.platform_member_event_order o where o.tenant_id = t.id and o.person = v_key;
    if v_last is not null and v_last > p_occurred_at then
      return jsonb_build_object('outcome', 'stale', 'tenant_id', t.id);
    end if;
    insert into public.platform_member_event_order (tenant_id, person, occurred_at)
    values (t.id, v_key, p_occurred_at)
    on conflict (tenant_id, person) do update set occurred_at = excluded.occurred_at, updated_at = now();
  end if;

  if v_sub is not null then
    select l.user_id into v_user from public.identity_links l where l.pool = 'customers' and l.sub = v_sub;
  end if;
  if v_user is not null then
    select * into m from public.memberships where tenant_id = t.id and user_id = v_user;
  end if;

  if coalesce(p_is_admin, false) then
    if m.user_id is not null then
      if upper(coalesce(m.account_status, 'ACTIVE')) <> 'ACTIVE' then
        return jsonb_build_object('outcome', 'not_active', 'tenant_id', t.id);
      end if;
      if upper(m.role) = 'ADMIN' then
        return jsonb_build_object('outcome', 'already_admin', 'tenant_id', t.id, 'from_platform', m.admin_from_platform);
      end if;
      perform set_config('bloomhr.platform_admin_change', 'on', true);
      update public.memberships
      set role = 'ADMIN', company_role_id = null, admin_from_platform = true,
          platform_prior_role = m.role, platform_prior_company_role = m.company_role_id
      where tenant_id = t.id and user_id = v_user;
      perform set_config('bloomhr.platform_admin_change', 'off', true);

      insert into public.audit_log (tenant_id, record_id, record_key, table_name, action_type, old_data, new_data, performed_by)
      values (t.id, v_user,
              coalesce(nullif(v_email, ''), (select lower(u.email) from auth.users u where u.id = v_user), v_user::text),
              'memberships', 'PLATFORM_COMPANY_ADMIN_PROMOTED',
              jsonb_build_object('role', m.role, 'company_role_id', m.company_role_id, 'admin_from_platform', m.admin_from_platform),
              jsonb_build_object('role', 'ADMIN', 'company_role_id', null, 'admin_from_platform', true,
                                 'platform_tenant_id', p_platform_tenant, 'sub', v_sub),
              null);
      return jsonb_build_object('outcome', 'promoted', 'tenant_id', t.id);
    end if;

    if v_email !~ '^[^\s@]+@[^\s@]+\.[^\s@]+$' or char_length(v_email) > 254 then
      return jsonb_build_object('outcome', 'no_login', 'tenant_id', t.id);
    end if;
    if exists (select 1 from public.memberships mm join auth.users u on u.id = mm.user_id
               where mm.tenant_id = t.id and lower(u.email) = v_email) then
      -- a login with this address but not (yet) linked to this Figbloom account: never matched by email
      return jsonb_build_object('outcome', 'not_linked', 'tenant_id', t.id);
    end if;

    select * into v_open from public.invite_queue q
    where q.tenant_id = t.id and lower(q.email) = v_email and q.status in ('queued', 'sending')
    order by q.id desc limit 1;

    if v_open.id is not null then
      if upper(v_open.role) = 'ADMIN' then
        return jsonb_build_object('outcome', 'already_invited', 'tenant_id', t.id);
      end if;
      if v_open.status = 'queued' then
        update public.invite_queue
        set role = 'ADMIN', company_role_id = null, requested_by = null,
            via_platform = true, company_admin = true,
            -- HR's own invitation, put back if the company level is taken back before it is sent
            platform_prior_role = v_open.role, platform_prior_company_role = v_open.company_role_id,
            platform_prior_requested_by = v_open.requested_by, platform_prior_via_platform = v_open.via_platform,
            attempts = 0, error = null, next_attempt_at = now(), updated_at = now()
        where id = v_open.id
        returning id into v_queue_id;
      else
        -- status = 'sending' for a non-ADMIN invite: revoke pending invite, skip old queue row, insert new ADMIN invite
        if v_open.invitation_id is not null then
          update public.invitations set status = 'revoked'
          where id = v_open.invitation_id and status = 'pending';
        end if;
        update public.invite_queue
        set status = 'skipped', error = 'superseded by company Admin invitation', updated_at = now()
        where id = v_open.id;
        insert into public.invite_queue (tenant_id, batch_id, email, role, requested_by, via_platform, company_admin,
                                         platform_prior_role, platform_prior_company_role,
                                         platform_prior_requested_by, platform_prior_via_platform)
        values (t.id, gen_random_uuid(), v_email, 'ADMIN', null, true, true,
                v_open.role, v_open.company_role_id, v_open.requested_by, v_open.via_platform)
        on conflict do nothing
        returning id into v_queue_id;
      end if;
    else
      if exists (select 1 from public.invitations i
                 where i.tenant_id = t.id and lower(i.email) = v_email
                   and upper(i.role) = 'ADMIN' and i.status = 'pending' and i.expires_at > now()) then
        return jsonb_build_object('outcome', 'already_invited', 'tenant_id', t.id);
      end if;
      insert into public.invite_queue (tenant_id, batch_id, email, role, requested_by, via_platform, company_admin)
      values (t.id, gen_random_uuid(), v_email, 'ADMIN', null, true, true)
      on conflict do nothing
      returning id into v_queue_id;
    end if;

    if v_queue_id is null then
      return jsonb_build_object('outcome', 'already_invited', 'tenant_id', t.id);
    end if;

    insert into public.audit_log (tenant_id, record_id, record_key, table_name, action_type, old_data, new_data, performed_by)
    values (t.id, null, v_email, 'invite_queue', 'PLATFORM_COMPANY_ADMIN_INVITED',
            case when v_open.id is not null then
              jsonb_build_object('role', v_open.role, 'company_role_id', v_open.company_role_id, 'status', v_open.status)
            end,
            jsonb_build_object('email', v_email, 'role', 'ADMIN', 'queue_id', v_queue_id, 'company_admin', true,
                               'platform_tenant_id', p_platform_tenant, 'sub', v_sub),
            null);
    return jsonb_build_object('outcome', 'invited', 'tenant_id', t.id);
  end if;

  -- is_admin false: take back only what the platform gave
  if v_email <> '' then
    update public.invitations i set status = 'revoked'
    where i.tenant_id = t.id
      and i.status = 'pending'
      and i.id in (
        select q.invitation_id from public.invite_queue q
        where q.tenant_id = t.id and lower(q.email) = v_email and q.company_admin and q.invitation_id is not null
      );
    -- an invitation HR made itself that the company level upgraded: HR's again (never skipped). Still queued: back
    -- in place. Already sent: its company-admin link was revoked above, so HR's is queued again (once).
    update public.invite_queue
    set role = platform_prior_role, company_role_id = platform_prior_company_role,
        requested_by = platform_prior_requested_by, via_platform = coalesce(platform_prior_via_platform, false),
        company_admin = false, platform_prior_role = null, platform_prior_company_role = null,
        platform_prior_requested_by = null, platform_prior_via_platform = null, updated_at = now()
    where tenant_id = t.id and lower(email) = v_email and company_admin and status = 'queued' and platform_prior_role is not null;
    with gone as (
      update public.invite_queue q
      set status = case when q.status = 'sending' then 'skipped' else q.status end,
          error = 'no longer a company Admin', updated_at = now()
      from public.invitations i
      where i.id = q.invitation_id and i.status = 'revoked'
        and q.tenant_id = t.id and lower(q.email) = v_email and q.company_admin and q.platform_prior_role is not null
        and q.status in ('sending', 'sent')
      returning q.*
    )
    insert into public.invite_queue (tenant_id, batch_id, email, role, company_role_id, requested_by, via_platform, company_admin)
    select g.tenant_id, gen_random_uuid(), lower(g.email), g.platform_prior_role, g.platform_prior_company_role,
           g.platform_prior_requested_by, coalesce(g.platform_prior_via_platform, false), false
    from gone g
    where not exists (select 1 from public.memberships mm join auth.users u on u.id = mm.user_id
                      where mm.tenant_id = t.id and lower(u.email) = v_email)
    order by g.id desc limit 1
    on conflict do nothing;
    update public.invite_queue set company_admin = false, status = 'skipped', error = 'no longer a company Admin', updated_at = now()
    where tenant_id = t.id and lower(email) = v_email and company_admin and status = 'queued';
    update public.invite_queue set company_admin = false, platform_prior_role = null, platform_prior_company_role = null,
           platform_prior_requested_by = null, platform_prior_via_platform = null, updated_at = now()
    where tenant_id = t.id and lower(email) = v_email and company_admin;
  end if;

  if m.user_id is null or not m.admin_from_platform or upper(coalesce(m.role, '')) <> 'ADMIN' then
    return jsonb_build_object('outcome', case when m.user_id is null then 'no_login' else 'unchanged' end, 'tenant_id', t.id);
  end if;

  select count(*) into v_admins from public.memberships
  where tenant_id = t.id and user_id <> v_user and upper(role) = 'ADMIN' and upper(coalesce(account_status, 'ACTIVE')) = 'ACTIVE';
  if v_admins = 0 then
    return jsonb_build_object('outcome', 'kept_last_admin', 'tenant_id', t.id);
  end if;

  v_prior_role := coalesce(nullif(upper(m.platform_prior_role), 'ADMIN'), 'STAFF');
  select cr.id into v_prior_company_role
  from public.company_roles cr
  where cr.id = m.platform_prior_company_role and cr.tenant_id = t.id and cr.active
    and upper(cr.base_role) = v_prior_role;

  perform set_config('bloomhr.platform_admin_change', 'on', true);
  update public.memberships
  set role = v_prior_role,
      company_role_id = v_prior_company_role,
      admin_from_platform = false, platform_prior_role = null, platform_prior_company_role = null
  where tenant_id = t.id and user_id = v_user;
  perform set_config('bloomhr.platform_admin_change', 'off', true);

  insert into public.audit_log (tenant_id, record_id, record_key, table_name, action_type, old_data, new_data, performed_by)
  values (t.id, v_user,
          coalesce(nullif(v_email, ''), (select lower(u.email) from auth.users u where u.id = v_user), v_user::text),
          'memberships', 'PLATFORM_COMPANY_ADMIN_DEMOTED',
          jsonb_build_object('role', m.role, 'company_role_id', m.company_role_id, 'admin_from_platform', m.admin_from_platform),
          jsonb_build_object('role', v_prior_role, 'company_role_id', v_prior_company_role, 'admin_from_platform', false,
                             'platform_tenant_id', p_platform_tenant, 'sub', v_sub),
          null);
  return jsonb_build_object('outcome', 'demoted', 'tenant_id', t.id);
end $$;
revoke all on function public.platform_member_changed(uuid, text, text, boolean, timestamptz) from public, anon, authenticated;
grant execute on function public.platform_member_changed(uuid, text, text, boolean, timestamptz) to service_role;

-- the server before this change calls the 4-argument version: kept for one release, in order as of now
create or replace function public.platform_member_changed(
  p_platform_tenant uuid, p_sub text, p_email text, p_is_admin boolean
) returns jsonb
language sql security definer set search_path = public as $$
  select public.platform_member_changed(p_platform_tenant, p_sub, p_email, p_is_admin, now());
$$;
revoke all on function public.platform_member_changed(uuid, text, text, boolean) from public, anon, authenticated;
grant execute on function public.platform_member_changed(uuid, text, text, boolean) to service_role;

notify pgrst, 'reload schema';
