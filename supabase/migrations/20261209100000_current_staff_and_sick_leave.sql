-- People who have left drop out of current-staff lists, and each company sets its own sick leave (Mike, 2026-12-09).
--
-- 1. Who still works here. Someone has left when their Status says so (terminated, inactive, exited, resigned,
--    dismissed) or their "Termination Date" is today or past. public.employee_is_current() says so in one place.
--      * former_employee_numbers(): the employee numbers of the caller's company who have left, for the app's
--        pickers. Only the numbers: termination dates stay private (employee_directory never shows them).
--      * work_people() (piece rate, tasks for a team), my_team() (a supervisor's team) and company_directory() (the
--        staff portal's company page) leave out anyone with a termination date today or past; before, only the
--        Status was checked.
--      * Leave stops building up after someone leaves: leave_year_allowance() counts the months of a leave year from
--        when they joined up to the month they leave (that month in full). The monthly accrual and the yearly grant
--        both use it. Balances already written are not lowered: final dues and audit read them as they are.
--    Kept on purpose: payroll history, final dues, overtime for the last payroll (overtime_people keeps 62 days),
--    audit trails and the former employees view.
--
-- 2. Sick leave per company. The 14 days come from seed_default_leave_types (Sick Leave, 14 days, granted up front):
--    the Kenyan minimum, kept as the default for new and existing companies. Each company already sets a leave type's
--    days a year and how they are given (granted up front, or accrued monthly) under Leave > Leave types; this adds
--    set_company_sick_leave() to change a company's Sick Leave the same way, re-working its balances for the current
--    leave year, and uses it once for Figbloom Digital Group: 30 days a year, accrued monthly (2.5 days for each month
--    worked), all on full pay, and usable in full from the start of the year (balance rule "full year": the accrual
--    then only shows what has been earned so far, and pro-rates joiners and leavers). Plus 15 days of Unpaid Sick
--    Leave, granted up front, that can be taken only once the paid sick days are used up. Matched by name; nothing
--    happens if no company, or more than one, has that name.
--
-- 3. Leave that can be taken only once another is used up: leave_types.use_after_type_id (Leave > Leave types >
--    "Only once this is used up"). An application for it is refused while the other type still has days left. Any
--    company can add its own unpaid sick days this way (a leave type set to Unpaid, which payroll already deducts);
--    by default there are none. set_company_unpaid_sick_leave() sets it up for one company.
--
-- Safe to run again.

-- ---------------------------------------------------------------------------------------------
-- 1. who still works here
-- ---------------------------------------------------------------------------------------------
create or replace function public.employee_is_current(p_status text, p_termination text) returns boolean
language sql stable set search_path = public as $$
  select coalesce(p_status, '') !~* '(terminat|resign|exit|left|inactive|dismiss)'
         and coalesce(public.employee_start_date(p_termination) > current_date, true)
$$;
grant execute on function public.employee_is_current(text, text) to authenticated;

create or replace function public.former_employee_numbers() returns setof text
language sql stable security definer set search_path = public as $$
  select e."Employee Number"::text
  from public.employees e
  where auth.uid() is not null
    and public.current_tenant_id() is not null
    and e.tenant_id = public.current_tenant_id()
    and e."Employee Number" is not null
    and not public.employee_is_current(e."Status", e."Termination Date")
$$;
revoke all on function public.former_employee_numbers() from public, anon;
grant execute on function public.former_employee_numbers() to authenticated;

create or replace function public.work_people()
returns table (
  employee_number text, first_name text, last_name text, job_title text, department text, worker_kind text,
  pay_basis text, pay_frequency text, wht_category text, supervisor text, status text, is_team boolean
)
language sql stable security definer set search_path = public as $$
  select e."Employee Number", e."First Name", e."Last Name", e."Job Title",
         coalesce(d.name, nullif(btrim(e."Job Level"), '')), e.worker_kind, e.pay_basis, e.pay_frequency, e.wht_category,
         coalesce(nullif(btrim(e.manager_email), ''), nullif(btrim(e.regional_manager), '')), e."Status",
         e."Employee Number" in (select public.supervised_employee_numbers())
  from public.employees e
  left join public.departments d on d.id = e.department_id and d.tenant_id = e.tenant_id
  where auth.uid() is not null
    and e.tenant_id = public.current_tenant_id()
    and e."Employee Number" is not null
    and coalesce(e.worker_kind, 'employee') <> 'casual'
    -- people who have left stay for 62 days after their termination date, so their last period's work can be recorded
    and coalesce(e."Status", '') !~* '(terminat|resign|exit|left|inactive|dismiss)'
    and coalesce(public.employee_start_date(e."Termination Date") >= current_date - 62, true)
    and (public.manages_work()
         or (e."Employee Number" in (select public.supervised_employee_numbers())
             and e."Employee Number" is distinct from public.current_employee_number()))
  order by e."First Name", e."Last Name", e."Employee Number"
$$;
revoke all on function public.work_people() from public, anon;
grant execute on function public.work_people() to authenticated;

create or replace function public.my_team()
returns table (
  employee_number text, first_name text, last_name text, job_title text, department_id uuid, department text,
  photo text, worker_kind text, status text
)
language sql stable security definer set search_path = public as $$
  select e."Employee Number", e."First Name", e."Last Name", e."Job Title", e.department_id,
         coalesce(d.name, nullif(btrim(e."Job Level"), '')), nullif(btrim(e."Profile Image"), ''), e.worker_kind, e."Status"
  from public.employees e
  left join public.departments d on d.id = e.department_id and d.tenant_id = e.tenant_id
  where auth.uid() is not null
    and e.tenant_id = public.current_tenant_id()
    and e."Employee Number" in (select public.supervised_employee_numbers())
    and e."Employee Number" is distinct from public.current_employee_number()
    and public.employee_is_current(e."Status", e."Termination Date")
  order by e."First Name", e."Last Name", e."Employee Number"
$$;
revoke all on function public.my_team() from public, anon;
grant execute on function public.my_team() to authenticated;

create or replace function public.company_directory()
returns table (id uuid, employee_number text, first_name text, middle_name text, last_name text, job_title text,
               department_id uuid, department text, reports_to_id uuid, photo text)
language sql stable security definer set search_path = public as $$
  select e.id, e."Employee Number"::text, e."First Name"::text, e."Middle Name"::text, e."Last Name"::text,
         e."Job Title"::text, e.department_id, e."Job Level"::text, e.reports_to_id, e."Profile Image"::text
  from public.employees e
  where public.current_tenant_id() is not null
    and e.tenant_id = public.current_tenant_id()
    and public.employee_is_current(e."Status", e."Termination Date")
  order by e."First Name", e."Employee Number"
$$;
revoke all on function public.company_directory() from public, anon;
grant execute on function public.company_directory() to authenticated;

-- months of leave year p_year (starting in month p_start_month), up to month p_upto, before someone left: all of
-- them if they haven't left (or we don't know when), none if they left before it, else up to the month they left
create or replace function public.leave_months_before_leaving(p_left date, p_year integer, p_upto integer, p_start_month integer)
returns integer
language sql immutable as $$
  select case
    when p_left is null or p_left >= (make_date(p_year, p_start_month, 1) + interval '1 year')::date then least(greatest(p_upto, 0), 12)
    when p_left < make_date(p_year, p_start_month, 1) then 0
    else least(greatest(p_upto, 0), (extract(month from p_left)::int - p_start_month + 12) % 12 + 1)
  end
$$;

create or replace function public.leave_year_allowance(p_tenant uuid, p_employee text, p_yearly numeric, p_year integer, p_upto integer)
returns numeric
language sql stable security definer set search_path = public as $$
  select round(coalesce(p_yearly, 0)
               * public.leave_service_months(public.employee_joined(p_tenant, p_employee), p_year,
                   public.leave_months_before_leaving(
                     (select public.employee_start_date(e."Termination Date") from public.employees e
                      where e.tenant_id = p_tenant and e."Employee Number" = p_employee limit 1),
                     p_year, p_upto, public.leave_year_start_month(p_tenant)),
                   public.leave_year_start_month(p_tenant)) / 12.0, 2)
$$;

-- ---------------------------------------------------------------------------------------------
-- 2. sick leave per company
-- ---------------------------------------------------------------------------------------------
-- p_method: 'annual' (granted up front) or 'monthly_cumulative' (accrued monthly). Returns the balances re-worked.
create or replace function public.set_company_sick_leave(p_tenant uuid, p_days numeric, p_method text)
returns integer
language plpgsql security definer set search_path = public as $$
declare
  v_type uuid;
  v_year integer := public.leave_year_of(p_tenant, current_date);
  r record;
  v_new numeric;
  v_count integer := 0;
begin
  if p_method not in ('annual', 'monthly_cumulative') then
    raise exception 'Sick leave is granted up front (annual) or accrued monthly (monthly_cumulative), not %', p_method;
  end if;
  if p_days is null or p_days <= 0 or p_days > 366 then
    raise exception 'Sick leave days a year must be between 1 and 366';
  end if;
  select id into v_type from public.leave_types where tenant_id = p_tenant and name = 'Sick Leave';
  if v_type is null or not exists (select 1 from public.current_leave_policies where leave_type_id = v_type) then
    raise notice 'No Sick Leave policy for company %: nothing changed', p_tenant;
    return 0;
  end if;

  update public.leave_policies p
  set days_allotted = p_days,
      accrual_method = p_method,
      half_pay_days = p.half_pay_days
  where p.id = (select c.id from public.current_leave_policies c where c.leave_type_id = v_type);

  -- this leave year's balances, re-worked for people still here (those who left keep theirs, for final dues)
  for r in
    -- each balance once, even if an employee number appears twice
    select b.* from public.leave_balances b
    where b.tenant_id = p_tenant and b.leave_type_id = v_type and b.year = v_year and b.month = 0
      and exists (select 1 from public.employees e
                  where e.tenant_id = b.tenant_id and e."Employee Number" = b.employee_number
                    and public.employee_is_current(e."Status", e."Termination Date"))
  loop
    -- never lower a balance: days already granted stay (e.g. a leave year that started weeks ago)
    v_new := greatest(public.leave_seed_days(p_tenant, r.employee_number, p_method,
      public.leave_entitlement(p_tenant, r.employee_number, v_type, p_days), v_year), r.accrued_days);
    if v_new is distinct from r.accrued_days then
      update public.leave_balances set accrued_days = v_new, updated_at = now() where id = r.id;
      insert into public.leave_balance_adjustments
        (tenant_id, leave_balance_id, change_type, delta_days, used_days_before, used_days_after, accrued_days_before, accrued_days_after, reason)
      values
        (p_tenant, r.id, 'allowance_change', v_new - r.accrued_days, r.used_days, r.used_days, r.accrued_days, v_new,
         format('Sick leave set to %s days a year, %s', trim_scale(p_days),
                case when p_method = 'monthly_cumulative' then 'accrued monthly' else 'granted up front' end));
      v_count := v_count + 1;
    end if;
  end loop;
  return v_count;
end $$;
revoke all on function public.set_company_sick_leave(uuid, numeric, text) from public, anon, authenticated;

-- ---------------------------------------------------------------------------------------------
-- 3. leave taken only once another is used up, and unpaid sick days
-- ---------------------------------------------------------------------------------------------
alter table public.leave_types add column if not exists use_after_type_id uuid references public.leave_types(id) on delete set null;

create or replace function public.leave_use_after_check() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  t public.leave_types;
  v_first text;
  v_method text;
  v_start date := public.leave_parse_date(new."Start Date");
  v_left numeric;
begin
  if lower(btrim(coalesce(new.status, ''))) = 'rejected' or v_start is null then
    return new;
  end if;
  select * into t from public.leave_types where tenant_id = new.tenant_id and name = btrim(coalesce(new."Leave Type", ''));
  if t.use_after_type_id is null then
    return new;
  end if;
  select lt.name, c.accrual_method into v_first, v_method
  from public.leave_types lt left join public.current_leave_policies c on c.leave_type_id = lt.id
  where lt.id = t.use_after_type_id;
  if v_method is null or v_method = 'none' then
    return new;
  end if;
  v_left := public.leave_available(new.tenant_id, new."Employee Number", t.use_after_type_id,
    public.leave_bucket_year(new.tenant_id, v_method, v_start), public.leave_bucket_month(v_method, v_start));
  if v_left is not null and v_left > 0 then
    raise exception '% can be taken only once % is used up: % day% of it left', t.name, v_first, trim_scale(v_left),
      case when v_left = 1 then '' else 's' end using errcode = 'P0001';
  end if;
  return new;
end $$;
drop trigger if exists leave_use_after_check on public.leave_application;
create trigger leave_use_after_check before insert on public.leave_application
  for each row execute function public.leave_use_after_check();

-- p_days unpaid sick days a year, granted up front, only after Sick Leave is used up (0 = none)
create or replace function public.set_company_unpaid_sick_leave(p_tenant uuid, p_days numeric)
returns void
language plpgsql security definer set search_path = public as $$
declare
  v_sick uuid;
  v_type uuid;
  v_pol uuid;
begin
  if p_days is null or p_days < 0 or p_days > 366 then
    raise exception 'Unpaid sick days a year must be between 0 and 366';
  end if;
  select id into v_sick from public.leave_types where tenant_id = p_tenant and name = 'Sick Leave';
  select id into v_type from public.leave_types where tenant_id = p_tenant and name = 'Unpaid Sick Leave';
  if p_days = 0 then
    update public.leave_policies set days_allotted = 0
    where id = (select c.id from public.current_leave_policies c where c.leave_type_id = v_type);
    return;
  end if;
  if v_type is null then
    insert into public.leave_types (tenant_id, name, description, is_deductible, is_continuous, icon, paid, use_after_type_id)
    values (p_tenant, 'Unpaid Sick Leave', 'Sick leave without pay, once the paid sick days are used up', true, true, 'Heart', false, v_sick)
    returning id into v_type;
  else
    update public.leave_types set paid = false, is_deductible = true, use_after_type_id = coalesce(use_after_type_id, v_sick)
    where id = v_type;
  end if;
  select c.id into v_pol from public.current_leave_policies c where c.leave_type_id = v_type;
  if v_pol is null then
    insert into public.leave_policies (tenant_id, leave_type_id, days_allotted, accrual_method, carry_forward_max_days, balance_rule, effective_from)
    values (p_tenant, v_type, p_days, 'annual', 0, 'full_year', make_date(2000, 1, 1));
  else
    update public.leave_policies set days_allotted = p_days, accrual_method = 'annual' where id = v_pol;
  end if;
end $$;
revoke all on function public.set_company_unpaid_sick_leave(uuid, numeric) from public, anon, authenticated;

-- Figbloom Digital Group: 30 days a year, accrued monthly. Only when exactly one company has that name.
do $$
declare
  v_ids uuid[];
begin
  select array_agg(t.id) into v_ids from public.tenants t
  where lower(btrim(t.name)) in ('figbloom digital group', 'figbloom digital group ltd', 'figbloom digital group limited');
  if coalesce(array_length(v_ids, 1), 0) = 1 then
    perform public.set_company_sick_leave(v_ids[1], 30, 'monthly_cumulative');
    -- all 30 on full pay, usable from the start of the year
    update public.leave_policies p set half_pay_days = 0, balance_rule = 'full_year'
    where p.id = (select c.id from public.current_leave_policies c join public.leave_types t on t.id = c.leave_type_id
                  where t.tenant_id = v_ids[1] and t.name = 'Sick Leave');
    perform public.set_company_unpaid_sick_leave(v_ids[1], 15);
  else
    raise notice 'Figbloom Digital Group sick leave NOT changed: % companies have that name. Set it under Leave > Leave types: Sick Leave 30 days a year, accrued monthly, full year, no half pay; and Unpaid Sick Leave, Unpaid, 15 days granted up front, only once Sick Leave is used up.',
      coalesce(array_length(v_ids, 1), 0);
  end if;
end $$;

notify pgrst, 'reload schema';
