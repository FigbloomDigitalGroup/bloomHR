-- HR sets a company up from the Figbloom platform's company profile (ERP/PORTAL_CONTRACT.md 11.3): the fuller
-- platform.module.enabled carries the company's profile (name, KRA PIN, address, contact, currency, financial year)
-- and its branches, and says where the switch-on came from (source: console, portal, signup, payment).
--
--   platform_setup_hr(p_platform_tenant, p_name, p_slug, p_admins, p_source, p_profile, p_branches)
--       platform_enable_hr() as before (finds or creates the company, invites the admins), then fills the company in
--       from the profile, in the same transaction. Answers platform_enable_hr()'s columns and `profile`, a summary of
--       what was filled in and what was left (no values in it). Server only (service_role). Safe to run again.
--
--   Where a company comes from: a product whose people HR maps (platform_sources(): schools, fleet, property) as
--   before. p_source 'portal' (a customer asked for HR on erp.figbloom.org) or 'signup' (self sign-up) is no such
--   product: the company is made as for an unknown source, then remembers 'portal' / 'signup' and gets the plain
--   "Company admin" leave chain (Leave Approver, then HR's ADMIN role) instead of the Schools one. A later staff event
--   from a product still corrects it (platform_upsert_staff()). Anything else keeps the old guess (schools).
--
--   What the profile fills in. Never anything a company already has: an existing value always wins.
--     company_profile   registration_no, official_email, official_phone, address_line1, address_line2, city,
--                       postal_code: only where empty, and only a value HR's own checks accept (else left, and named
--                       in the summary). country, base_currency, fiscal_year_start_month always have a value (HR's
--                       defaults: Kenya, KES, January), so they are taken only for a company this call created.
--                       Countries HR knows: KE Kenya, TZ Tanzania, UG Uganda, RW Rwanda; any other keeps Kenya.
--     employer KRA PIN  company_payroll_settings.employer_kra_pin, only where empty and in HR's shape (A or P, nine
--                       digits, a letter).
--     branches          each active platform branch HR doesn't have by name (ignoring case) becomes an HR branch in
--                       the company's country (city, and the address in one line). For a company created now the
--                       head office branch takes the place of HR's own "Head office" (its name, city and address).
--                       Closed branches are not added; HR's branches are never changed or closed.
--     not taken         the logo (the platform's link works for 15 minutes; HR would need its own copy of the file),
--                       the region, contact names, display name. Named in the summary when the profile has them.
--
-- Additive: one new function. platform_enable_hr() and every existing company are unchanged.

create or replace function public.platform_hr_country(p_code text) returns text
language sql immutable as $$
  select case upper(btrim(coalesce(p_code, '')))
    when 'KE' then 'Kenya' when 'TZ' then 'Tanzania' when 'UG' then 'Uganda' when 'RW' then 'Rwanda' end
$$;
revoke all on function public.platform_hr_country(text) from public, anon, authenticated;

create or replace function public.platform_setup_hr(
  p_platform_tenant uuid, p_name text, p_slug text default null, p_admins jsonb default '[]'::jsonb,
  p_source text default 'schools', p_profile jsonb default null, p_branches jsonb default null)
returns table (tenant_id uuid, slug text, name text, created boolean, invited integer, profile jsonb)
language plpgsql security definer set search_path = public as $$
#variable_conflict use_column
declare
  r record;
  pr public.company_profile;
  p jsonb := case when jsonb_typeof(p_profile) = 'object' then p_profile else '{}'::jsonb end;
  v_standalone boolean := p_source in ('portal', 'signup') and not (p_source = any (public.platform_sources()));
  v_filled text[] := '{}';
  v_left text[] := '{}';
  v_added int := 0;
  v_country text;
  v_value text;
  v_pin text;
  v_month int;
  b jsonb;
  v_branch_name text;
  v_address text;
  v_head uuid;
  k text;
begin
  select * into r from public.platform_enable_hr(p_platform_tenant, p_name, p_slug, p_admins,
                                                 case when v_standalone then 'schools' else p_source end) x;

  -- a company made for the portal or a self sign-up: it remembers that, with the plain leave chain
  if r.created and v_standalone then
    update public.tenants x set platform_source = p_source where x.id = r.tenant_id;
    perform public.platform_leave_chain(r.tenant_id);
  end if;

  -- one profile change at a time per company (two deliveries of the same event)
  perform pg_advisory_xact_lock(hashtextextended('platform_setup_hr:' || r.tenant_id::text, 0));
  insert into public.company_profile (tenant_id, company_name)
  values (r.tenant_id, left(coalesce(nullif(btrim(r.name), ''), 'Company'), 120))
  on conflict on constraint company_profile_pkey do nothing;
  select * into pr from public.company_profile x where x.tenant_id = r.tenant_id for update;

  -- text fields: only where empty, only values HR's checks accept
  v_value := nullif(btrim(p ->> 'registration_no'), '');
  if v_value is not null then
    if pr.registration_no is not null then v_left := array_append(v_left, 'registration_no');
    elsif char_length(v_value) <= 40 then pr.registration_no := v_value; v_filled := array_append(v_filled, 'registration_no');
    else v_left := array_append(v_left, 'registration_no'); end if;
  end if;
  v_value := lower(nullif(btrim(p ->> 'contact_email'), ''));
  if v_value is not null then
    if pr.official_email is not null then v_left := array_append(v_left, 'contact_email');
    elsif v_value ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then pr.official_email := v_value; v_filled := array_append(v_filled, 'contact_email');
    else v_left := array_append(v_left, 'contact_email'); end if;
  end if;
  v_value := nullif(btrim(p ->> 'contact_phone'), '');
  if v_value is not null then
    if pr.official_phone is not null then v_left := array_append(v_left, 'contact_phone');
    elsif v_value ~ '^\+?[0-9][0-9 ()-]{6,19}$' then pr.official_phone := v_value; v_filled := array_append(v_filled, 'contact_phone');
    else v_left := array_append(v_left, 'contact_phone'); end if;
  end if;
  v_value := nullif(btrim(p ->> 'address_line1'), '');
  if v_value is not null then
    if pr.address_line1 is not null then v_left := array_append(v_left, 'address_line1');
    elsif char_length(v_value) <= 120 then pr.address_line1 := v_value; v_filled := array_append(v_filled, 'address_line1');
    else v_left := array_append(v_left, 'address_line1'); end if;
  end if;
  v_value := nullif(btrim(p ->> 'address_line2'), '');
  if v_value is not null then
    if pr.address_line2 is not null then v_left := array_append(v_left, 'address_line2');
    elsif char_length(v_value) <= 120 then pr.address_line2 := v_value; v_filled := array_append(v_filled, 'address_line2');
    else v_left := array_append(v_left, 'address_line2'); end if;
  end if;
  v_value := nullif(btrim(p ->> 'city'), '');
  if v_value is not null then
    if pr.city is not null then v_left := array_append(v_left, 'city');
    elsif char_length(v_value) <= 60 then pr.city := v_value; v_filled := array_append(v_filled, 'city');
    else v_left := array_append(v_left, 'city'); end if;
  end if;
  v_value := nullif(btrim(p ->> 'postal_code'), '');
  if v_value is not null then
    if pr.postal_code is not null then v_left := array_append(v_left, 'postal_code');
    elsif char_length(v_value) <= 20 then pr.postal_code := v_value; v_filled := array_append(v_filled, 'postal_code');
    else v_left := array_append(v_left, 'postal_code'); end if;
  end if;

  -- fields with HR defaults: only for a company made now
  if p ? 'country' and nullif(btrim(p ->> 'country'), '') is not null then
    v_country := public.platform_hr_country(p ->> 'country');
    if r.created and v_country is not null then pr.country := v_country; v_filled := array_append(v_filled, 'country');
    else v_left := array_append(v_left, 'country'); end if;
  end if;
  v_value := upper(nullif(btrim(p ->> 'currency'), ''));
  if v_value is not null then
    if r.created and v_value ~ '^[A-Z]{3}$' then pr.base_currency := v_value; v_filled := array_append(v_filled, 'currency');
    else v_left := array_append(v_left, 'currency'); end if;
  end if;
  if coalesce(p ->> 'financial_year_start_month', '') ~ '^\d{1,2}$' then
    v_month := (p ->> 'financial_year_start_month')::int;
    if r.created and v_month between 1 and 12 then pr.fiscal_year_start_month := v_month; v_filled := array_append(v_filled, 'financial_year_start_month');
    elsif v_month is distinct from pr.fiscal_year_start_month then v_left := array_append(v_left, 'financial_year_start_month'); end if;
  end if;

  update public.company_profile x set
    registration_no = pr.registration_no, official_email = pr.official_email, official_phone = pr.official_phone,
    address_line1 = pr.address_line1, address_line2 = pr.address_line2, city = pr.city, postal_code = pr.postal_code,
    country = pr.country, base_currency = pr.base_currency, fiscal_year_start_month = pr.fiscal_year_start_month
  where x.tenant_id = r.tenant_id
    and (x.registration_no, x.official_email, x.official_phone, x.address_line1, x.address_line2, x.city, x.postal_code,
         x.country, x.base_currency, x.fiscal_year_start_month)
        is distinct from
        (pr.registration_no, pr.official_email, pr.official_phone, pr.address_line1, pr.address_line2, pr.city,
         pr.postal_code, pr.country, pr.base_currency, pr.fiscal_year_start_month);

  -- the employer's KRA PIN, kept with payroll's settings
  v_pin := upper(nullif(btrim(p ->> 'tax_pin'), ''));
  if v_pin is not null then
    if exists (select 1 from public.company_payroll_settings s where s.tenant_id = r.tenant_id and s.employer_kra_pin is not null) then
      v_left := array_append(v_left, 'tax_pin');
    elsif v_pin !~ '^[AP]\d{9}[A-Z]$' then
      v_left := array_append(v_left, 'tax_pin');
    else
      insert into public.company_payroll_settings as s (tenant_id, employer_kra_pin)
      values (r.tenant_id, v_pin)
      on conflict on constraint company_payroll_settings_pkey do update set employer_kra_pin = excluded.employer_kra_pin
        where s.employer_kra_pin is null;
      v_filled := array_append(v_filled, 'tax_pin');
    end if;
  end if;

  -- branches: the head office takes the place of HR's own for a company made now; others are added by name
  v_country := public.company_country(r.tenant_id);
  for b in select x.value from jsonb_array_elements(case when jsonb_typeof(p_branches) = 'array' then p_branches else '[]'::jsonb end) x loop
    continue when jsonb_typeof(b) <> 'object' or coalesce(b ->> 'status', 'active') <> 'active';
    v_branch_name := left(nullif(btrim(regexp_replace(coalesce(b ->> 'name', ''), '\s+', ' ', 'g')), ''), 100);
    continue when v_branch_name is null;
    v_address := nullif(concat_ws(', ', nullif(btrim(b ->> 'address_line1'), ''), nullif(btrim(b ->> 'address_line2'), ''),
                                  nullif(btrim(b ->> 'region'), ''), nullif(btrim(b ->> 'postal_code'), '')), '');
    if r.created and coalesce((b ->> 'is_head_office')::boolean, false) then
      select x.id into v_head from public.branches x
      where x.tenant_id = r.tenant_id and x.is_default and lower(x.name) = 'head office';
      if v_head is not null and not exists (select 1 from public.branches x
                                            where x.tenant_id = r.tenant_id and x.id <> v_head and lower(btrim(x.name)) = lower(v_branch_name)) then
        update public.branches x set name = v_branch_name, city = nullif(btrim(b ->> 'city'), ''), address = v_address
        where x.id = v_head;
        v_added := v_added + 1;
        continue;
      end if;
    end if;
    insert into public.branches (tenant_id, name, country, city, address)
    values (r.tenant_id, v_branch_name, v_country, nullif(btrim(b ->> 'city'), ''), v_address)
    on conflict (tenant_id, lower(btrim(name))) do nothing;
    if found then v_added := v_added + 1; end if;
  end loop;

  -- what HR doesn't take (yet), when the profile has it
  foreach k in array array['logo_url', 'region', 'display_name'] loop
    if nullif(btrim(coalesce(p ->> k, '')), '') is not null then v_left := array_append(v_left, k); end if;
  end loop;

  return query select r.tenant_id, r.slug, r.name, r.created, r.invited,
    jsonb_build_object('filled', to_jsonb(v_filled), 'left', to_jsonb(v_left), 'branches_added', v_added);
end $$;
revoke all on function public.platform_setup_hr(uuid, text, text, jsonb, text, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.platform_setup_hr(uuid, text, text, jsonb, text, jsonb, jsonb) to service_role;

notify pgrst, 'reload schema';
