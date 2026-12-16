-- Figbloom Ministry + Figbloom HR (ERP/MINISTRY_HR_CONTRACT.md, decided 2026-12-16): missionaries and dairy farm
-- workers that a Ministry organisation ticks "Managed in Figbloom HR" arrive as ministry.staff.created / .updated and
-- become draft employees, as Property's people do (20261124100000). Product id 'ministry'.
--
--   platform_sources()                 now also 'ministry', so hr.employee.left and hr.leave.* go back to Ministry for
--                                      its people (data.source 'ministry'), unchanged in shape. The leave chain for a
--                                      Ministry company is platform_leave_steps()'s default: Leave Approver, then
--                                      "Company admin" (HR's ADMIN role).
--   external_people                    three columns, used for Ministry only:
--                                        source_version   the Ministry row version last applied; an event whose version
--                                                         is not higher is "stale" and changes nothing
--                                        sign_in_subject  the person's Figbloom (Cognito) sub, if they have one
--                                        country_shared   false when Ministry withheld the country (a sensitive country):
--                                                         HR shows "not shared by Ministry" and enters it by hand
--   platform_upsert_ministry_staff()   the event: a new draft (or an update) through platform_upsert_staff(), then the
--                                      country (only when shared), the start date (only on create, HR may change it),
--                                      the version and the sub. A new person is announced back as hr.employee.linked
--                                      {external_id, employee_number, source} so Ministry can show "Open in HR". When
--                                      the sub is already an HR login (identity_links, customers pool), that login is
--                                      linked to the person (external_logins): never by email.
--   external_link_requests             a backfilled person Ministry says is already employee X
--                                      (existing_employee_number): nothing is created until an HR administrator
--                                      confirms ("Link people from Ministry"); never matched automatically.
--   ministry_link_decide()             that confirmation: link to X, or refuse and make a new draft instead.
--   employees_ministry_fields_guard    name, job title and (when shared) country of a person from Ministry are
--                                      Ministry's: a signed-in user changing them is refused. The backend (service role)
--                                      and ministry_link_decide() are not.
--
-- Nothing changes for Schools, Fleet or Property people. Safe to run again.

-- ---------------------------------------------------------------------------------------------
-- 1. the products whose people HR maps
-- ---------------------------------------------------------------------------------------------
create or replace function public.platform_sources() returns text[] language sql immutable as $$
  select array['schools', 'fleet', 'property', 'ministry']::text[]
$$;
revoke all on function public.platform_sources() from public, anon, authenticated;

-- ---------------------------------------------------------------------------------------------
-- 2. what HR keeps about a Ministry person
-- ---------------------------------------------------------------------------------------------
alter table public.external_people add column if not exists source_version integer;
alter table public.external_people add column if not exists sign_in_subject text;
alter table public.external_people add column if not exists country_shared boolean;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'external_people_sign_in_subject_check') then
    alter table public.external_people add constraint external_people_sign_in_subject_check
      check (sign_in_subject is null or char_length(sign_in_subject) between 1 and 200);
  end if;
end $$;

create table if not exists public.external_link_requests (
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  source text not null check (source ~ '^[a-z][a-z0-9_]{0,31}$'),
  external_id text not null check (char_length(external_id) between 1 and 200),
  -- who the other product says this person already is in HR
  employee_number text not null check (char_length(employee_number) between 1 and 60),
  -- the event's fields as platform_upsert_ministry_staff() takes them, applied on the decision
  payload jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, source, external_id)
);
alter table public.external_link_requests enable row level security;
drop policy if exists tenant_isolation on public.external_link_requests;
create policy tenant_isolation on public.external_link_requests as restrictive for all
  using (tenant_id = (select public.current_tenant_id()))
  with check (tenant_id = (select public.current_tenant_id()));
drop policy if exists module_select on public.external_link_requests;
create policy module_select on public.external_link_requests for select to authenticated
  using ((select public.has_module('hr-admin')));
revoke all on public.external_link_requests from anon;
revoke insert, update, delete, truncate on public.external_link_requests from authenticated;
grant select on public.external_link_requests to authenticated;

drop trigger if exists audit_external_link_requests on public.external_link_requests;
create trigger audit_external_link_requests after insert or update or delete on public.external_link_requests
  for each row execute function public.audit_row_change();

-- ---------------------------------------------------------------------------------------------
-- 3. applying ministry.staff.created / .updated
-- ---------------------------------------------------------------------------------------------
/**
 * The fields of a Ministry person that platform_upsert_staff() doesn't set: country (only when Ministry shared it; a
 * new person without one gets no country, not the column's default), start date (only on create), and on the mapping
 * the version, the sub and whether the country was shared. Links the sub's HR login, if any. Internal.
 */
create or replace function public.platform_ministry_fields(p_tenant uuid, p_person text, p_number text, p jsonb, p_new boolean)
returns void
language plpgsql security definer set search_path = public as $$
declare
  v_country text := nullif(left(btrim(coalesce(p ->> 'country', '')), 80), '');
  v_shared boolean := coalesce((p ->> 'country_shared')::boolean, v_country is not null);
  v_start text := case when coalesce(p ->> 'start_date', '') ~ '^\d{4}-\d{2}-\d{2}$' then p ->> 'start_date' end;
  v_sub text := nullif(left(btrim(coalesce(p ->> 'sign_in_subject', '')), 200), '');
  v_version integer := case when coalesce(p ->> 'version', '') ~ '^\d{1,9}$' then (p ->> 'version')::integer end;
  v_user uuid;
begin
  perform set_config('app.platform_sync', 'on', true);
  update public.employees e set
    "Country" = case when v_shared and v_country is not null then v_country
                     when p_new then null
                     else e."Country" end,
    "Start Date" = case when p_new and v_start is not null then v_start else e."Start Date" end
  where e.tenant_id = p_tenant and e."Employee Number" = p_number;
  update public.external_people m set
    source_version = coalesce(v_version, m.source_version),
    sign_in_subject = v_sub,
    country_shared = v_shared,
    updated_at = now()
  where m.tenant_id = p_tenant and m.source = 'ministry' and m.external_id = p_person;
  perform set_config('app.platform_sync', '', true);

  if v_sub is not null then
    select l.user_id into v_user from public.identity_links l where l.pool = 'customers' and l.sub = v_sub;
    if v_user is not null then
      insert into public.external_logins (tenant_id, source, external_id, user_id)
      values (p_tenant, 'ministry', p_person, v_user)
      on conflict do nothing;
    end if;
  end if;
end $$;
revoke all on function public.platform_ministry_fields(uuid, text, text, jsonb, boolean) from public, anon, authenticated;

/** hr.employee.linked for a Ministry person, once per (person, employee). Internal. */
create or replace function public.platform_ministry_linked(p_tenant uuid, p_person text, p_number text)
returns void
language sql security definer set search_path = public as $$
  insert into public.platform_event_outbox (tenant_id, event_type, dedupe_key, data)
  values (p_tenant, 'hr.employee.linked', p_person || ':' || p_number,
          jsonb_build_object('external_id', p_person, 'employee_number', p_number, 'source', 'ministry'))
  on conflict (event_type, tenant_id, dedupe_key) do nothing
$$;
revoke all on function public.platform_ministry_linked(uuid, text, text) from public, anon, authenticated;

/**
 * ministry.staff.created / .updated (the backend, platform_events_routes.js). p: first, middle, last, job_title,
 * country (a name, or null when not shared), country_shared, start_date, sign_in_subject, version, and on a backfill
 * existing_employee_number. Returns (employee_number, outcome):
 *   created / updated   the draft employee made or brought up to date
 *   stale               a version not higher than the one applied: nothing changes
 *   awaiting_link       Ministry says they are already an employee here: waiting for an HR administrator to confirm
 * P0002 when the platform tenant has no HR company yet (the platform tries again).
 */
create or replace function public.platform_upsert_ministry_staff(p_platform_tenant uuid, p_person text, p jsonb)
returns table (employee_number text, outcome text)
language plpgsql security definer set search_path = public as $$
#variable_conflict use_column
declare
  v_tenant uuid;
  v_number text;
  v_applied integer;
  v_version integer := case when coalesce(p ->> 'version', '') ~ '^\d{1,9}$' then (p ->> 'version')::integer end;
  v_hint text := nullif(btrim(coalesce(p ->> 'existing_employee_number', '')), '');
  v_waiting public.external_link_requests;
  r record;
begin
  if coalesce(p_person, '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'The person''s id must be a uuid' using errcode = '22023';
  end if;
  p_person := lower(p_person);
  select x.id into v_tenant from public.tenants x where x.platform_tenant_id = p_platform_tenant;
  if v_tenant is null then
    raise exception 'No HR company for platform tenant %', p_platform_tenant using errcode = 'P0002';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('external_people:' || v_tenant::text || ':ministry:' || p_person, 0));

  select m.employee_number, m.source_version into v_number, v_applied from public.external_people m
  where m.tenant_id = v_tenant and m.source = 'ministry' and m.external_id = p_person;
  if v_number is not null and v_applied is not null and v_version is not null and v_version <= v_applied then
    return query select v_number, 'stale'::text;
    return;
  end if;

  if v_number is null then
    select * into v_waiting from public.external_link_requests w
    where w.tenant_id = v_tenant and w.source = 'ministry' and w.external_id = p_person;
    -- a person already waiting for a decision: keep the newest fields with the same suggestion
    if v_waiting.tenant_id is not null then
      if v_version is null or coalesce((v_waiting.payload ->> 'version')::integer, -1) < v_version then
        update public.external_link_requests w
        set payload = p || jsonb_build_object('existing_employee_number', v_waiting.employee_number), updated_at = now()
        where w.tenant_id = v_tenant and w.source = 'ministry' and w.external_id = p_person;
      end if;
      return query select v_waiting.employee_number, 'awaiting_link'::text;
      return;
    end if;
    -- a suggestion for an employee who exists and is nobody's from Ministry yet: an HR administrator decides
    if v_hint is not null and exists (
         select 1 from public.employees e where e.tenant_id = v_tenant and e."Employee Number" = v_hint)
       and not exists (
         select 1 from public.external_people m where m.tenant_id = v_tenant and m.source = 'ministry' and m.employee_number = v_hint) then
      insert into public.external_link_requests (tenant_id, source, external_id, employee_number, payload)
      values (v_tenant, 'ministry', p_person, left(v_hint, 60), p);
      return query select left(v_hint, 60), 'awaiting_link'::text;
      return;
    end if;
  end if;

  perform set_config('app.platform_sync', 'on', true);
  select * into r from public.platform_upsert_staff(p_platform_tenant, 'ministry', p_person,
    p ->> 'first', p ->> 'middle', p ->> 'last', null, null, p ->> 'job_title');
  perform set_config('app.platform_sync', '', true);
  perform public.platform_ministry_fields(v_tenant, p_person, r.employee_number, p, r.created);
  if r.created then
    perform public.platform_ministry_linked(v_tenant, p_person, r.employee_number);
  end if;
  return query select r.employee_number, case when r.created then 'created' else 'updated' end;
end $$;
revoke all on function public.platform_upsert_ministry_staff(uuid, text, jsonb) from public, anon, authenticated;
grant execute on function public.platform_upsert_ministry_staff(uuid, text, jsonb) to service_role;

-- ---------------------------------------------------------------------------------------------
-- 4. "Link people from Ministry": an HR administrator confirms or refuses a suggested match
-- ---------------------------------------------------------------------------------------------
/**
 * p_confirm true: the person is linked to the suggested employee, who takes Ministry's name, job title and (when
 * shared) country; Ministry is told (hr.employee.linked). false: a new draft employee is made instead (also told).
 * Needs HR administration in the signed-in company. Returns { outcome, employee_number }.
 */
create or replace function public.ministry_link_decide(p_external_id text, p_confirm boolean)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_tenant uuid := public.current_tenant_id();
  v_platform uuid;
  w public.external_link_requests;
  r record;
begin
  if v_tenant is null or not public.has_module('hr-admin') then
    raise exception 'Only HR administrators can link people from Ministry' using errcode = '42501';
  end if;
  select * into w from public.external_link_requests x
  where x.tenant_id = v_tenant and x.source = 'ministry' and x.external_id = p_external_id for update;
  if w.tenant_id is null then
    raise exception 'Nobody from Ministry is waiting with that id' using errcode = 'P0002';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('external_people:' || v_tenant::text || ':ministry:' || w.external_id, 0));
  delete from public.external_link_requests x where x.tenant_id = v_tenant and x.source = 'ministry' and x.external_id = w.external_id;

  if p_confirm then
    if not exists (select 1 from public.employees e where e.tenant_id = v_tenant and e."Employee Number" = w.employee_number) then
      raise exception 'Employee % no longer exists', w.employee_number using errcode = 'P0002';
    end if;
    if exists (select 1 from public.external_people m where m.tenant_id = v_tenant and m.source = 'ministry' and m.employee_number = w.employee_number) then
      raise exception 'Employee % is already linked to someone else from Ministry', w.employee_number using errcode = '23505';
    end if;
    insert into public.external_people (tenant_id, employee_number, source, external_id)
    values (v_tenant, w.employee_number, 'ministry', w.external_id);
    perform set_config('app.platform_sync', 'on', true);
    update public.employees e set
      "First Name" = coalesce(nullif(left(btrim(coalesce(w.payload ->> 'first', '')), 100), ''), e."First Name"),
      "Middle Name" = case when nullif(btrim(coalesce(w.payload ->> 'first', '')), '') is not null
                           then nullif(left(btrim(coalesce(w.payload ->> 'middle', '')), 100), '') else e."Middle Name" end,
      "Last Name" = case when nullif(btrim(coalesce(w.payload ->> 'first', '')), '') is not null
                         then nullif(left(btrim(coalesce(w.payload ->> 'last', '')), 100), '') else e."Last Name" end,
      "Job Title" = coalesce(nullif(left(btrim(coalesce(w.payload ->> 'job_title', '')), 120), ''), e."Job Title")
    where e.tenant_id = v_tenant and e."Employee Number" = w.employee_number;
    perform set_config('app.platform_sync', '', true);
    perform public.platform_ministry_fields(v_tenant, w.external_id, w.employee_number, w.payload, false);
    perform public.platform_ministry_linked(v_tenant, w.external_id, w.employee_number);
    return jsonb_build_object('outcome', 'linked', 'employee_number', w.employee_number);
  end if;

  select t.platform_tenant_id into v_platform from public.tenants t where t.id = v_tenant;
  select * into r from public.platform_upsert_ministry_staff(v_platform, w.external_id, w.payload - 'existing_employee_number');
  return jsonb_build_object('outcome', r.outcome, 'employee_number', r.employee_number);
end $$;
revoke all on function public.ministry_link_decide(text, boolean) from public, anon;
grant execute on function public.ministry_link_decide(text, boolean) to authenticated;

-- ---------------------------------------------------------------------------------------------
-- 5. Ministry's fields stay Ministry's
-- ---------------------------------------------------------------------------------------------
create or replace function public.employees_ministry_fields_guard() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_shared boolean;
begin
  if auth.uid() is null or coalesce(current_setting('app.platform_sync', true), '') = 'on' then
    return new;
  end if;
  select coalesce(m.country_shared, false) into v_shared from public.external_people m
  where m.tenant_id = old.tenant_id and m.employee_number = old."Employee Number" and m.source = 'ministry';
  if not found then
    return new;
  end if;
  if new."First Name" is distinct from old."First Name" or new."Middle Name" is distinct from old."Middle Name"
     or new."Last Name" is distinct from old."Last Name" or new."Job Title" is distinct from old."Job Title"
     or (v_shared and new."Country" is distinct from old."Country") then
    raise exception 'The name, job title and country of someone from Figbloom Ministry are changed in Ministry'
      using errcode = '42501';
  end if;
  return new;
end $$;
revoke all on function public.employees_ministry_fields_guard() from public, anon, authenticated;

drop trigger if exists employees_ministry_fields_guard on public.employees;
create trigger employees_ministry_fields_guard before update of "First Name", "Middle Name", "Last Name", "Job Title", "Country"
  on public.employees for each row execute function public.employees_ministry_fields_guard();

notify pgrst, 'reload schema';
