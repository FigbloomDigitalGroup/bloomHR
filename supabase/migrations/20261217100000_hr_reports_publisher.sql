-- HR's figures for the ERP portal's Reports page (ERP/REPORTS_PLATFORM_CONTRACT.md, phase 1b): every night the backend
-- (hr_reports.js) works out two totals per company linked to the Figbloom platform and sends them to the platform as
-- metric observations (contract v2). Only totals leave HR: no names, numbers or free text.
--
--   hr.people.headcount   people employed on a day (hr_report_month(): headcount)
--   hr.payroll.cost       gross pay plus the employer's costs of the month's approved payroll (paid_people, payroll_cost)
--
-- 1. hr_report_month(tenant, month, as_at): the month's figures, worked out here so the rules sit next to the data.
--      headcount        employees (worker_kind 'employee': not contractors, not casuals) who had started by as_at
--                       ("Start Date", else the day they were added) and had not left: a "Termination Date" after
--                       as_at, or no termination date and a Status that doesn't say they left (the same words as
--                       employee_is_current()). Someone marked as left without a termination date is not counted in
--                       any month: the day they left isn't known.
--      payroll          the payslips (salary_history) of the month's payroll run whose country is approved or paid
--                       (payroll_run_countries; the run's own status where a payslip's country has no row). Drafts
--                       never count. Each payslip costs its gross pay plus the employer's costs its country's engine
--                       shows on the payslip (src/lib/payroll/countries): Kenya NSSF (employer) and housing levy
--                       (employer), worked out from the employee's share at the month's rates as kenya.ts does, and
--                       the NITA levy; Tanzania employer NSSF, SDL and WCF; Uganda employer NSSF. Contractors paid
--                       through the run count too (they are on the payroll). Casual pay runs do not (a separate
--                       register, not the monthly payroll).
--      currency         the company's base currency (company_profile, KES when not set). A payslip in another
--                       currency counts at its saved rate when it was paid in USD for a country of that currency
--                       (salary_history.fx_rate, local_currency); any other is left out and counted in
--                       other_currency_people, so the sender marks the figure partial. Currencies are never mixed.
--      paid_people      the people with a counted payslip of more than 0 gross pay (the privacy count: fewer than 5
--                       is never sent as a value).
--    Server only (service_role): the publisher and the backfill script call it.
--
-- 2. hr_report_observations: what was sent, one row per observation revision (the document as sent, totals only). It
--    is how a changed figure becomes revision n+1 (supersedes the previous observation_id) and an unchanged one is not
--    sent again; a row is 'pending' until the platform answers 200 (then 'sent'), and the same document is sent again
--    while it is pending, so a lost answer can never make two different revision 1s. 'refused' rows (the platform
--    answered 400 or 409 for that observation) are kept for the record and don't hold a revision number.
--    Server only: row level security with no policy, no grant to the app's roles.
--
-- 3. Every night at 02:00 Nairobi time (23:00 UTC) pg_cron asks the backend to publish
--    (POST /api/platform/reports/publish), with the address and secret the platform events outbox already keeps in
--    Vault (hr_api_url, platform_outbox_cron_secret; set_platform_outbox_settings()). The backend does nothing unless
--    HR_REPORTS_PUBLISH_ENABLED is on.
--
-- Adds a table and functions only: works with the app as it is before this change. Safe to run again.

-- ---------------------------------------------------------------------------------------------
-- 1. the month's figures
-- ---------------------------------------------------------------------------------------------
-- The employer's share of a Kenyan contribution from the employee's, at the rates in force on the day, exactly as
-- src/lib/payroll/countries/kenya.ts works it out: no employee rate, the employer matches; no employer rate, the
-- same rate; an employee rate of 0, nothing. Rounded to the cent per payslip.
create or replace function public.hr_report_kenya_employer_share(
  p_tenant uuid, p_employee numeric, p_rate text, p_employer_rate text, p_day date
) returns numeric
language plpgsql stable security definer set search_path = public as $$
declare
  r numeric := public.statutory_rate_for(p_tenant, p_rate, p_day, 'Kenya');
  er numeric := public.statutory_rate_for(p_tenant, p_employer_rate, p_day, 'Kenya');
begin
  if p_employee = 0 then return 0; end if;
  if r is null then return p_employee; end if;
  if r <= 0 then return 0; end if;
  return round(p_employee * coalesce(er, r) / r, 2);
end $$;

create or replace function public.hr_report_month(p_tenant uuid, p_month date, p_as_at date)
returns table (
  headcount integer, currency text, paid_people integer, payroll_cost numeric, payslips integer, other_currency_people integer
)
language sql stable security definer set search_path = public as $$
  with params as (
    select to_char(p_month, 'YYYY-MM') as pay_period,
           (date_trunc('month', p_month) + interval '1 month - 1 day')::date as last_day,
           coalesce((select upper(p.base_currency) from public.company_profile p where p.tenant_id = p_tenant), 'KES') as base
  ),
  people as (
    select count(*)::integer as n
    from public.employees e
    where e.tenant_id = p_tenant
      and coalesce(e.worker_kind, 'employee') = 'employee'
      and coalesce(public.employee_start_date(e."Start Date"), (e.created_at at time zone 'Africa/Nairobi')::date) <= p_as_at
      and case
            when public.employee_start_date(e."Termination Date") is not null then public.employee_start_date(e."Termination Date") > p_as_at
            else coalesce(e."Status", '') !~* '(terminat|resign|exit|left|inactive|dismiss)'
          end
  ),
  slips as (
    select h.employee_id, coalesce(h.gross_pay, 0) as gross, upper(h.currency) as cur, upper(h.local_currency) as local_cur,
           h.fx_rate,
           coalesce(h.gross_pay, 0) + case coalesce(public.tidy_country(h.country), 'Kenya')
             when 'Kenya' then
                 public.hr_report_kenya_employer_share(p_tenant, coalesce(h.nssf_deduction, 0), 'nssf_rate', 'nssf_employer_rate', params.last_day)
               + public.hr_report_kenya_employer_share(p_tenant, coalesce(h.housing_levy, 0), 'ahl_rate', 'ahl_employer_rate', params.last_day)
               + coalesce(h.nita_levy, 0)
             when 'Tanzania' then coalesce(h.employer_nssf, 0) + coalesce(h.sdl_levy, 0) + coalesce(h.wcf_levy, 0)
             else coalesce(h.employer_nssf, 0)
           end as cost
    from params
    join public.payroll_runs r on r.tenant_id = p_tenant and r.pay_period = params.pay_period
    join public.salary_history h on h.run_id = r.id and h.tenant_id = p_tenant
    left join public.payroll_run_countries rc on rc.run_id = r.id and rc.country = h.country
    where coalesce(rc.status, r.status) in ('approved', 'paid')
  ),
  counted as (
    select s.*,
           case when s.cur = params.base then s.cost
                when s.local_cur = params.base and s.fx_rate > 0 then s.cost * s.fx_rate
           end as cost_in_base
    from slips s, params
  )
  select (select n from people),
         (select base from params),
         (select count(distinct employee_id) from counted where cost_in_base is not null and gross > 0)::integer,
         (select round(coalesce(sum(cost_in_base), 0), 2) from counted where cost_in_base is not null),
         (select count(*) from counted where cost_in_base is not null)::integer,
         (select count(distinct employee_id) from counted where cost_in_base is null)::integer
$$;

revoke all on function public.hr_report_month(uuid, date, date) from public, anon, authenticated;
grant execute on function public.hr_report_month(uuid, date, date) to service_role;
revoke all on function public.hr_report_kenya_employer_share(uuid, numeric, text, text, date) from public, anon, authenticated;
grant execute on function public.hr_report_kenya_employer_share(uuid, numeric, text, text, date) to service_role;

-- ---------------------------------------------------------------------------------------------
-- 2. what was sent
-- ---------------------------------------------------------------------------------------------
create table if not exists public.hr_report_observations (
  observation_id uuid primary key,
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  platform_tenant_id uuid not null,
  series_key text not null check (series_key ~ '^[0-9a-f]{64}$'),
  metric_key text not null check (char_length(metric_key) between 1 and 100),
  period_from date not null,
  revision integer not null check (revision >= 1),
  supersedes uuid,
  -- what decides "changed": the value, its state, currency, closed and quality (never names or ids)
  fingerprint text not null check (char_length(fingerprint) <= 300),
  document jsonb not null,
  status text not null default 'pending' check (status in ('pending', 'sent', 'refused')),
  attempts integer not null default 0,
  last_error text check (last_error is null or char_length(last_error) <= 1000),
  created_at timestamptz not null default now(),
  sent_at timestamptz
);
-- one revision n per series (a refused one doesn't hold its number)
create unique index if not exists hr_report_observations_revision_idx
  on public.hr_report_observations (series_key, revision) where status <> 'refused';
create index if not exists hr_report_observations_tenant_idx on public.hr_report_observations (tenant_id, period_from);

alter table public.hr_report_observations enable row level security;
-- like every company table: never another company's rows (the app's roles have no grant on it anyway)
drop policy if exists tenant_isolation on public.hr_report_observations;
create policy tenant_isolation on public.hr_report_observations as restrictive for all
  using (tenant_id = (select public.current_tenant_id()))
  with check (tenant_id = (select public.current_tenant_id()));
revoke all on public.hr_report_observations from public, anon, authenticated;
grant select, insert, update on public.hr_report_observations to service_role;

-- ---------------------------------------------------------------------------------------------
-- 3. every night: ask the backend to publish
-- ---------------------------------------------------------------------------------------------
do $$
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_cron')
     and exists (select 1 from pg_available_extensions where name = 'pg_net') then
    create extension if not exists pg_cron;
    create extension if not exists pg_net;
    if exists (select 1 from cron.job where jobname = 'platform-reports-publish') then
      perform cron.unschedule('platform-reports-publish');
    end if;
    perform cron.schedule(
      'platform-reports-publish',
      '0 23 * * *',
      $c$
      select net.http_post(
        url := (select decrypted_secret from vault.decrypted_secrets where name = 'hr_api_url') || '/api/platform/reports/publish',
        headers := jsonb_build_object(
          'Content-Type', 'application/json',
          'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'platform_outbox_cron_secret')),
        body := '{}'::jsonb,
        timeout_milliseconds := 300000
      ) where exists (select 1 from vault.decrypted_secrets where name = 'hr_api_url')
          and exists (select 1 from vault.decrypted_secrets where name = 'platform_outbox_cron_secret');
      $c$
    );
  else
    raise notice 'pg_cron or pg_net is not available on this project - HR reports are not published by schedule.';
  end if;
end $$;

notify pgrst, 'reload schema';
