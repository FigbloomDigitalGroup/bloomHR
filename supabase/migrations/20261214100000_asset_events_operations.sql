-- Figbloom HR + Figbloom Operations: company assets (ERP/HR_OPERATIONS_ASSETS_CONTRACT.md sections 2 and 3).
--
-- HR owns its assets; Operations shows them read-only. Every change to an asset is sent to the platform as an event
-- carrying the whole current asset (never a diff), through the existing outbox (platform_event_outbox, sent by
-- POST /api/platform/outbox/flush). The web app writes assets to the database directly, so a trigger, not an API
-- route, is the one place every change passes.
--
--   assets.assigned_employee_id   the employee it is assigned to (employees.id, same company), or null. assigned_to
--                                 (free text) stays for old rows; when an employee is chosen it reads
--                                 "First Last (Employee Number)", as before (notifications and exits read that).
--   assets.assigned_at            when it was assigned to its current holder.
--   assets.version                1 on insert, +1 on every update (set here, whatever the client sends).
--
--   hr.asset.upserted             on insert and every update: asset_event_payload().
--   hr.asset.deleted              on delete: {asset_id, version}.
--                                 Nothing is queued for a company without tenants.platform_tenant_id, or while the
--                                 switch is off.
--
--   platform_settings.asset_events_enabled   the ASSET_EVENTS_ENABLED switch (default off), in the database because
--                                            the trigger reads it. platform_settings.hr_site_url: where hr_url points.
--                                            Set with set_asset_events_settings() (service role).
--   platform_queue_asset_backfill()          hr.asset.upserted for every asset of one company (go-live, or
--                                            platform.module.enabled for Operations). Idempotent per reason.
--   platform_operations_enabled()            platform.module.enabled (module operations): the backfill for the
--                                            platform tenant's HR company.
--   platform_backfill_assets()               the one-off go-live backfill, for one company or every linked one.
--
-- Nothing changes for the app as it is: the columns are new and nullable or defaulted, and nothing is queued until the
-- switch is turned on.

-- ---------------------------------------------------------------------------------------------
-- 1. the columns
-- ---------------------------------------------------------------------------------------------
alter table public.assets add column if not exists assigned_employee_id uuid references public.employees(id) on delete set null;
alter table public.assets add column if not exists assigned_at timestamptz;
alter table public.assets add column if not exists version bigint not null default 1;
create index if not exists assets_assigned_employee_idx on public.assets (assigned_employee_id) where assigned_employee_id is not null;

-- ---------------------------------------------------------------------------------------------
-- 2. the switch and the HR site address
-- ---------------------------------------------------------------------------------------------
alter table public.platform_settings add column if not exists asset_events_enabled boolean not null default false;
alter table public.platform_settings add column if not exists hr_site_url text
  check (hr_site_url is null or hr_site_url ~* '^https?://[^\s/]+[^\s]*[^/]$');

create or replace function public.asset_events_enabled() returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select s.asset_events_enabled from public.platform_settings s where s.id), false)
$$;
revoke all on function public.asset_events_enabled() from public, anon, authenticated;
grant execute on function public.asset_events_enabled() to service_role;

/** ASSET_EVENTS_ENABLED on or off, and (when given) the HR site address used in hr_url. Service role only. */
create or replace function public.set_asset_events_settings(p_on boolean, p_site_url text default null) returns void
language plpgsql security definer set search_path = public as $$
begin
  if p_on is null then
    raise exception 'Say whether asset events are sent' using errcode = '22023';
  end if;
  insert into public.platform_settings (id, asset_events_enabled, hr_site_url, updated_at)
  values (true, p_on, nullif(rtrim(btrim(coalesce(p_site_url, '')), '/'), ''), now())
  on conflict (id) do update set asset_events_enabled = excluded.asset_events_enabled,
    hr_site_url = coalesce(excluded.hr_site_url, public.platform_settings.hr_site_url), updated_at = excluded.updated_at;
end $$;
revoke all on function public.set_asset_events_settings(boolean, text) from public, anon, authenticated;
grant execute on function public.set_asset_events_settings(boolean, text) to service_role;

-- ---------------------------------------------------------------------------------------------
-- 3. before a write: the version, the holder, when it was assigned
-- ---------------------------------------------------------------------------------------------
create or replace function public.assets_before_write() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  e record;
begin
  if tg_op = 'INSERT' then
    new.version := 1;
  else
    new.version := old.version + 1;
  end if;

  if new.assigned_employee_id is not null
     and (tg_op = 'INSERT' or new.assigned_employee_id is distinct from old.assigned_employee_id
          or new.assigned_to is distinct from old.assigned_to) then
    select x."Employee Number" as number, concat_ws(' ', nullif(btrim(x."First Name"), ''), nullif(btrim(x."Last Name"), '')) as name
      into e
    from public.employees x where x.id = new.assigned_employee_id and x.tenant_id = new.tenant_id;
    if e.number is null then
      raise exception 'That employee is not in this company' using errcode = '23503';
    end if;
    if nullif(btrim(coalesce(new.assigned_to, '')), '') is null
       or (tg_op = 'UPDATE' and new.assigned_employee_id is distinct from old.assigned_employee_id
           and new.assigned_to is not distinct from old.assigned_to) then
      new.assigned_to := coalesce(nullif(e.name, ''), e.number) || ' (' || e.number || ')';
    end if;
  end if;

  if nullif(btrim(coalesce(new.assigned_to, '')), '') is null and new.assigned_employee_id is null then
    new.assigned_at := null;
  elsif tg_op = 'INSERT' then
    new.assigned_at := coalesce(new.assigned_at, now());
  elsif (new.assigned_employee_id is distinct from old.assigned_employee_id or new.assigned_to is distinct from old.assigned_to)
        and new.assigned_at is not distinct from old.assigned_at then
    new.assigned_at := now();
  end if;
  return new;
end $$;
revoke all on function public.assets_before_write() from public, anon, authenticated;
drop trigger if exists assets_before_write on public.assets;
create trigger assets_before_write before insert or update on public.assets
  for each row execute function public.assets_before_write();

-- ---------------------------------------------------------------------------------------------
-- 4. the event's data: the whole current asset
-- ---------------------------------------------------------------------------------------------
/**
 * hr.asset.upserted's data for one asset (contract section 2). The holder is the linked employee; for an old row
 * with only free text, the employee whose number is in its "(...)" when there is one in the company, else just the
 * text as full_name (employee_id null). purchase_cost is a decimal string, never a float.
 */
create or replace function public.asset_event_payload(a public.assets) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  e record;
  v_text text := nullif(btrim(coalesce(a.assigned_to, '')), '');
  v_number text;
  v_holder jsonb;
  v_site text;
  v_currency text;
  v_found boolean := false;
begin
  if a.assigned_employee_id is not null then
    select x.id, x."Employee Number" as number, x."First Name" as first, x."Middle Name" as middle, x."Last Name" as last, x."Work Email" as email
      into e from public.employees x where x.id = a.assigned_employee_id and x.tenant_id = a.tenant_id;
    v_found := found;
  elsif v_text is not null then
    v_number := substring(v_text from '\(([^()]+)\)\s*$');
    if v_number is not null then
      select x.id, x."Employee Number" as number, x."First Name" as first, x."Middle Name" as middle, x."Last Name" as last, x."Work Email" as email
        into e from public.employees x where x.tenant_id = a.tenant_id and x."Employee Number" = btrim(v_number);
      v_found := found;
    end if;
  end if;

  if v_found then
    v_holder := jsonb_build_object(
      'employee_id', e.id,
      'employee_number', e.number,
      'full_name', coalesce(nullif(concat_ws(' ', nullif(btrim(e.first), ''), nullif(btrim(e.middle), ''), nullif(btrim(e.last), '')), ''),
                            v_text, e.number),
      'email', nullif(btrim(coalesce(e.email, '')), ''),
      'assigned_at', a.assigned_at);
  elsif v_text is not null then
    v_holder := jsonb_build_object(
      'employee_id', null,
      'employee_number', null,
      'full_name', coalesce(nullif(btrim(regexp_replace(v_text, '\s*\([^()]*\)\s*$', '')), ''), v_text),
      'email', null,
      'assigned_at', a.assigned_at);
  end if;

  select coalesce(s.hr_site_url, 'https://hr.figbloom.org') into v_site from public.platform_settings s where s.id;
  select p.base_currency into v_currency from public.company_profile p where p.tenant_id = a.tenant_id;

  return jsonb_build_object(
    'asset_id', a.id,
    'version', a.version,
    'asset_tag', nullif(btrim(coalesce(a.asset_tag, '')), ''),
    'name', nullif(btrim(coalesce(a.asset_name, '')), ''),
    'category', nullif(btrim(coalesce(a.category, '')), ''),
    'brand', nullif(btrim(coalesce(a.brand, '')), ''),
    'model', nullif(btrim(coalesce(a.model, '')), ''),
    'serial_number', nullif(btrim(coalesce(a.serial_number, '')), ''),
    'status', coalesce(nullif(btrim(coalesce(a.status, '')), ''), 'available'),
    'condition', nullif(btrim(coalesce(a.condition, '')), ''),
    'location', nullif(btrim(coalesce(a.location, '')), ''),
    'purchase_date', to_char(a.purchase_date, 'YYYY-MM-DD'),
    'warranty_expiry', to_char(a.warranty_expiry, 'YYYY-MM-DD'),
    'purchase_cost', a.purchase_value::text,
    -- the app records the value in the company's base currency (KES unless the company profile says otherwise)
    'currency', case when a.purchase_value is null then null else coalesce(v_currency, 'KES') end,
    'holder', v_holder,
    'hr_url', coalesce(v_site, 'https://hr.figbloom.org') || '/asset?asset=' || a.id::text);
end $$;
revoke all on function public.asset_event_payload(public.assets) from public, anon, authenticated;
grant execute on function public.asset_event_payload(public.assets) to service_role;

/** Whether this company's asset changes go to the platform: the switch is on and it has a platform tenant. */
create or replace function public.asset_events_for(p_tenant uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select public.asset_events_enabled()
     and exists (select 1 from public.tenants t where t.id = p_tenant and t.platform_tenant_id is not null)
$$;
revoke all on function public.asset_events_for(uuid) from public, anon, authenticated;

-- ---------------------------------------------------------------------------------------------
-- 5. after a write: the event, in the same transaction
-- ---------------------------------------------------------------------------------------------
-- Queued once per (asset, version). A failure here never blocks saving the asset (as hr.employee.left); the next
-- change, or a backfill, sends the whole asset again.
create or replace function public.assets_platform_event() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  begin
    if tg_op = 'DELETE' then
      if public.asset_events_for(old.tenant_id) then
        insert into public.platform_event_outbox (tenant_id, event_type, dedupe_key, data)
        values (old.tenant_id, 'hr.asset.deleted', old.id::text,
                jsonb_build_object('asset_id', old.id, 'version', old.version + 1))
        on conflict (event_type, tenant_id, dedupe_key) do nothing;
      end if;
      return null;
    end if;
    if public.asset_events_for(new.tenant_id) then
      insert into public.platform_event_outbox (tenant_id, event_type, dedupe_key, data)
      values (new.tenant_id, 'hr.asset.upserted', new.id::text || ':' || new.version::text, public.asset_event_payload(new))
      on conflict (event_type, tenant_id, dedupe_key) do nothing;
    end if;
  exception when others then
    raise warning 'asset event not queued for asset %: %', coalesce(new.id, old.id), sqlerrm;
  end;
  return null;
end $$;
revoke all on function public.assets_platform_event() from public, anon, authenticated;
drop trigger if exists assets_platform_event on public.assets;
create trigger assets_platform_event after insert or update or delete on public.assets
  for each row execute function public.assets_platform_event();

-- ---------------------------------------------------------------------------------------------
-- 6. backfills: every asset of a company, at once
-- ---------------------------------------------------------------------------------------------
/**
 * hr.asset.upserted for every asset of one company, as it is now. p_reason names the run (the platform event's id,
 * or 'go-live'): the same reason queues nothing twice, a new one sends everything again (harmless: Operations
 * answers "unchanged" for a version it has). Returns how many were queued (0 while the switch is off or the company
 * has no platform tenant).
 */
create or replace function public.platform_queue_asset_backfill(p_tenant uuid, p_reason text) returns integer
language plpgsql security definer set search_path = public as $$
declare
  n integer;
begin
  if p_tenant is null or nullif(btrim(coalesce(p_reason, '')), '') is null or char_length(p_reason) > 200 then
    raise exception 'A company and a reason are needed' using errcode = '22023';
  end if;
  if not public.asset_events_for(p_tenant) then
    return 0;
  end if;
  insert into public.platform_event_outbox (tenant_id, event_type, dedupe_key, data)
  select a.tenant_id, 'hr.asset.upserted', 'backfill:' || btrim(p_reason) || ':' || a.id::text, public.asset_event_payload(a)
  from public.assets a where a.tenant_id = p_tenant
  on conflict (event_type, tenant_id, dedupe_key) do nothing;
  get diagnostics n = row_count;
  return n;
end $$;
revoke all on function public.platform_queue_asset_backfill(uuid, text) from public, anon, authenticated;
grant execute on function public.platform_queue_asset_backfill(uuid, text) to service_role;

/**
 * platform.module.enabled for module operations: the backfill for that platform tenant's HR company. One row:
 * tenant_id (null when HR has no company for it: nothing to send) and queued.
 */
create or replace function public.platform_operations_enabled(p_platform_tenant uuid, p_event_id text)
returns table (tenant_id uuid, queued integer)
language plpgsql security definer set search_path = public as $$
declare
  v_tenant uuid;
begin
  select t.id into v_tenant from public.tenants t where t.platform_tenant_id = p_platform_tenant;
  if v_tenant is null then
    return query select null::uuid, 0;
    return;
  end if;
  return query select v_tenant, public.platform_queue_asset_backfill(v_tenant, 'module:' || coalesce(nullif(btrim(p_event_id), ''), 'unknown'));
end $$;
revoke all on function public.platform_operations_enabled(uuid, text) from public, anon, authenticated;
grant execute on function public.platform_operations_enabled(uuid, text) to service_role;

/**
 * The one-off go-live backfill: one company (p_tenant), or every company with a platform tenant (null). Safe to run
 * again: a second run queues nothing. Run after set_asset_events_settings(true, ...).
 */
create or replace function public.platform_backfill_assets(p_tenant uuid default null)
returns table (tenant_id uuid, queued integer)
language plpgsql security definer set search_path = public as $$
begin
  return query
    select t.id, public.platform_queue_asset_backfill(t.id, 'go-live')
    from public.tenants t
    where t.platform_tenant_id is not null and (p_tenant is null or t.id = p_tenant)
    order by t.id;
end $$;
revoke all on function public.platform_backfill_assets(uuid) from public, anon, authenticated;
grant execute on function public.platform_backfill_assets(uuid) to service_role;
