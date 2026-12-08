-- Company Admins from the platform (ERP/PORTAL_CONTRACT.md 11.1): the platform's platform.member.changed says whether
-- someone is an Owner or company Admin (is_admin), and so an administrator in every product the company has.
--
--   memberships.admin_from_platform       this login is ADMIN here only because the company level made it so
--   memberships.platform_prior_role       what it was before (role and company role), to go back to
--   memberships.platform_prior_company_role
--   invite_queue.company_admin            an ADMIN invitation queued for a company Admin who had no HR login here yet;
--                                         the login made from it is marked admin_from_platform (and the row spent)
--   platform_enable_hr()                  marks switch-on invitations with role owner/admin as company_admin = true
--   platform_member_changed(p_platform_tenant, p_sub, p_email, p_is_admin)
--       is_admin true:  the person's active login (identity_links, customers pool) in the company becomes ADMIN,
--                       remembered as from the platform. Already ADMIN (given in HR): left alone, and stays HR's.
--                       Suspended/deactivated login: untouched (not_active). No login in the company: an ADMIN
--                       invitation is queued for p_email (once), upgrading any queued non-ADMIN invitation in place.
--       is_admin false: only an ADMIN the platform gave is taken back, to the role it had before (STAFF for an
--                       invited one). An ADMIN given in HR stays. Never the company's last active ADMIN: kept, and said.
--                       Pending company-admin invitations are revoked and queued ones dropped.
--       Promotions, demotions and invitations are written to audit_log. Running it again changes nothing more.
--       Server only (service_role).
--   Anyone changing a marked login's role or company role in HR (admin_routes.js, the SQL editor) makes it HR's:
--   the mark is cleared.
--
-- Safe to run again.

alter table public.memberships add column if not exists admin_from_platform boolean not null default false;
alter table public.memberships add column if not exists platform_prior_role text;
alter table public.memberships add column if not exists platform_prior_company_role uuid;
alter table public.invite_queue add column if not exists company_admin boolean not null default false;

-- A role change made anywhere but platform_member_changed() makes the role HR's own; a new ADMIN login made from a
-- sent/sending company-admin invitation is marked as the platform's.
create or replace function public.membership_platform_admin() returns trigger
language plpgsql security definer set search_path = public, auth as $$
declare
  v_queue bigint;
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
      select q.id into v_queue
      from public.invite_queue q
      where q.tenant_id = new.tenant_id
        and lower(q.email) = v_email
        and q.company_admin
        and upper(q.role) = 'ADMIN'
        and q.status in ('sending', 'sent')
      order by q.id desc limit 1;
      if v_queue is not null then
        new.admin_from_platform := true;
        new.platform_prior_role := 'STAFF';
        update public.invite_queue set company_admin = false, updated_at = now()
        where tenant_id = new.tenant_id and company_admin and lower(email) = v_email;
      end if;
    end if;
  end if;
  return new;
end $$;
revoke all on function public.membership_platform_admin() from public, anon, authenticated;
drop trigger if exists memberships_platform_admin on public.memberships;
create trigger memberships_platform_admin before insert or update on public.memberships
  for each row execute function public.membership_platform_admin();

-- (20261112100000's platform_enable_hr(), marking switch-on invitations whose platform role is owner/admin as company_admin)
create or replace function public.platform_enable_hr(p_platform_tenant uuid, p_name text, p_slug text default null,
                                                     p_admins jsonb default '[]'::jsonb, p_source text default 'schools')
returns table (tenant_id uuid, slug text, name text, created boolean, invited integer)
language plpgsql security definer set search_path = public as $$
#variable_conflict use_column
declare
  t public.tenants;
  v_source text := case when p_source = any (public.platform_sources()) then p_source else 'schools' end;
  v_name text := left(btrim(regexp_replace(coalesce(p_name, ''), '\s+', ' ', 'g')), 80);
  v_wanted text := lower(btrim(coalesce(p_slug, '')));
  v_base text;
  v_slug text;
  v_batch uuid := gen_random_uuid();
  v_invited integer := 0;
  a jsonb;
  v_email text;
begin
  if p_platform_tenant is null then
    raise exception 'The platform tenant is missing' using errcode = '22023';
  end if;
  -- one at a time per platform tenant, so two deliveries of the same event make one company
  perform pg_advisory_xact_lock(hashtextextended('platform_enable_hr:' || p_platform_tenant::text, 0));

  select * into t from public.tenants x where x.platform_tenant_id = p_platform_tenant;
  if t.id is not null then
    if t.platform_source is null then
      update public.tenants x set platform_source = v_source where x.id = t.id;
    end if;
    return query select t.id, t.slug, t.name, false, 0;
    return;
  end if;

  if char_length(v_name) < 2 then
    raise exception 'The customer''s name is missing' using errcode = '22023';
  end if;

  -- the customer's own address if it is free and valid here, else one made from the name (as create_company)
  if v_wanted ~ '^[a-z0-9-]{3,40}$' and not exists (select 1 from public.tenants x where x.slug = v_wanted) then
    v_slug := v_wanted;
  else
    v_base := btrim(regexp_replace(lower(v_name), '[^a-z0-9]+', '-', 'g'), '-');
    if char_length(v_base) < 3 then v_base := v_base || '-co'; end if;
    v_base := btrim(left(v_base, 30), '-');
    if char_length(v_base) < 3 then v_base := case when v_source = 'schools' then 'school' else 'company' end; end if;
    v_slug := v_base;
    while exists (select 1 from public.tenants x where x.slug = v_slug) loop
      v_slug := v_base || '-' || substr(md5(random()::text || clock_timestamp()::text), 1, 5);
    end loop;
  end if;

  -- active straight away: Figbloom staff switched HR on from the console
  insert into public.tenants (name, slug, plan, status, platform_tenant_id, platform_source)
  values (v_name, v_slug, 'trial', 'active', p_platform_tenant, v_source)
  returning * into t;

  insert into public.role_permissions (tenant_id, role_name, permissions)
  select t.id, rp.role_name, rp.permissions
  from public.role_permissions rp
  where rp.tenant_id = '00000000-0000-0000-0000-000000000001'
    and rp.role_name = any (public.system_role_names())
  on conflict do nothing;

  insert into public.channels (tenant_id, name, description, type, is_private, created_by, is_default)
  values (t.id, 'general', 'Company-wide chat and announcements', 'channel', false, null, true);

  perform public.seed_default_leave_types(t.id);
  -- leave goes to the person's Leave Approver, then the customer's admins (not to an HR role nobody here has)
  perform public.platform_leave_chain(t.id);

  -- the customer's admins, invited as administrators (never matched to anyone by email: the invitation is the link)
  for a in select x.value from jsonb_array_elements(case when jsonb_typeof(p_admins) = 'array' then p_admins else '[]'::jsonb end) x loop
    v_email := lower(btrim(coalesce(a->>'email', '')));
    continue when v_email !~ '^[^\s@]+@[^\s@]+\.[^\s@]+$' or char_length(v_email) > 254;
    insert into public.invite_queue (tenant_id, batch_id, email, role, requested_by, via_platform, company_admin)
    values (t.id, v_batch, v_email, 'ADMIN', null, true, coalesce(lower(btrim(a->>'role')), '') in ('owner', 'admin'))
    on conflict do nothing;
    if found then v_invited := v_invited + 1; end if;
  end loop;

  return query select t.id, t.slug, t.name, true, v_invited;
end $$;
revoke all on function public.platform_enable_hr(uuid, text, text, jsonb, text) from public, anon, authenticated;
grant execute on function public.platform_enable_hr(uuid, text, text, jsonb, text) to service_role;

create or replace function public.platform_member_changed(
  p_platform_tenant uuid, p_sub text, p_email text, p_is_admin boolean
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
begin
  select * into t from public.tenants where platform_tenant_id = p_platform_tenant;
  if not found then
    return jsonb_build_object('outcome', 'no_company');
  end if;
  perform pg_advisory_xact_lock(hashtextextended('platform_member_changed:' || t.id::text, 0));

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
        insert into public.invite_queue (tenant_id, batch_id, email, role, requested_by, via_platform, company_admin)
        values (t.id, gen_random_uuid(), v_email, 'ADMIN', null, true, true)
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
    update public.invite_queue set company_admin = false, status = 'skipped', error = 'no longer a company Admin', updated_at = now()
    where tenant_id = t.id and lower(email) = v_email and company_admin and status = 'queued';
    update public.invite_queue set company_admin = false, updated_at = now()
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
revoke all on function public.platform_member_changed(uuid, text, text, boolean) from public, anon, authenticated;
grant execute on function public.platform_member_changed(uuid, text, text, boolean) to service_role;

notify pgrst, 'reload schema';
