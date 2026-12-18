-- Bloom Loan: an outside lending system that decides and pays out a company's staff loans (docs/BLOOM_LOAN_API.md).
--
--   loan_settings.decided_by        'hr' (the default: nothing changes) or 'bloom_loan'. Each loan keeps who decides it
--                                   from when it was asked for (employee_loans.decision_source), so switching later
--                                   never moves a loan already on its way.
--   For a Bloom Loan loan, HR keeps the application, the form, guarantor, witness, signing and attachments, and payroll
--   (the deduction schedule from Bloom Loan's figures, the deductions and their tracking). Bloom Loan decides and pays:
--     * no HR approval chain is started for it (approval_start), and nobody in HR can approve, reject or mark it paid
--       out (employee_loans_u_bloom); HR, the staff member, and the payment to make are never asked;
--     * HR's "Payments to make" is not used (loan_open_payment);
--     * Bloom Loan calls HR's API (bloom_loan_routes.js) with a company API key: bloom_loan_decide() writes the decision
--       with its amount, rate and months (or its own schedule), bloom_loan_disbursed() the payout; the usual triggers
--       then build the schedule, tell the staff member, settle a top-up's earlier loan and start payroll.
--   bloom_loan_outbox                what HR tells Bloom Loan, sent by the server (POST /api/loans/bloom/outbox/flush,
--                                   called every minute by pg_cron) to BLOOM_LOAN_WEBHOOK_URL, signed, retried with
--                                   backoff: loan.requested (the application, once the borrower and, when the form is
--                                   required, the guarantor have signed), loan.form_accepted, loan.cancelled,
--                                   loan.repayment_recorded, loan.repayment_reversed, loan.settled.
--   bloom_loan_api_keys              the company's keys for Bloom Loan (scopes loans:read, loans:decide), made by an
--                                   administrator in loan settings and shown once; only a SHA-256 hash is kept.
--   bloom_loan_api_calls             every call Bloom Loan made (audit), and the answer kept for its idempotency key.
-- Additive: the app before this change keeps working. Safe to run again.

-- ---------------------------------------------------------------------------------------------
-- 1. who decides
-- ---------------------------------------------------------------------------------------------
alter table public.loan_settings
  add column if not exists decided_by text not null default 'hr' check (decided_by in ('hr', 'bloom_loan'));

alter table public.employee_loans
  add column if not exists decision_source text not null default 'hr' check (decision_source in ('hr', 'bloom_loan')),
  add column if not exists external_ref text check (external_ref is null or length(external_ref) <= 200),
  add column if not exists disbursement_ref text check (disbursement_ref is null or length(disbursement_ref) <= 200);
create index if not exists employee_loans_bloom on public.employee_loans (tenant_id, status) where decision_source = 'bloom_loan';

-- who decides is the administrators' choice (a company's whole lending moves with it), not any loan manager's; the
-- server and migrations (no signed-in user) may set it too
create or replace function public.loan_settings_decided_by_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.decided_by is distinct from (case when tg_op = 'UPDATE' then old.decided_by else 'hr' end)
     and auth.uid() is not null and not public.bloom_loan_key_admin() then
    raise exception 'Only an administrator can change who decides loans' using errcode = '42501';
  end if;
  return new;
end $$;
revoke all on function public.loan_settings_decided_by_guard() from public, anon, authenticated;

-- Bloom Loan is acting (only the bloom_loan_* functions below turn this on, for one transaction)
create or replace function public.bloom_loan_acting() returns boolean language sql stable as $$
  select coalesce(current_setting('figbloom.bloom_loan', true), '') = 'on'
$$;

-- (runs after employee_loans_guard, employee_loans_term_rate and employee_loans_topup, before employee_loans_within_pay)
create or replace function public.employee_loans_u_bloom() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    new.decision_source := coalesce((select s.decided_by from public.loan_settings s where s.tenant_id = new.tenant_id), 'hr');
    new.external_ref := null;
    new.disbursement_ref := null;
    -- HR setting up a loan for a Bloom Loan company asks Bloom Loan like anyone else
    if new.decision_source = 'bloom_loan' and new.status = 'approved' then
      new.status := 'requested';
      new.decided_by := null; new.decided_by_email := null; new.decided_at := null;
    end if;
    return new;
  end if;

  if new.decision_source is distinct from old.decision_source then
    raise exception 'Who decides a loan can''t change once it is asked for' using errcode = '42501';
  end if;
  if not public.bloom_loan_acting() then
    new.external_ref := old.external_ref;
    new.disbursement_ref := old.disbursement_ref;
  end if;
  if new.decision_source <> 'bloom_loan' or new.status is not distinct from old.status then
    return new;
  end if;
  if new.status in ('approved', 'rejected', 'disbursed') and old.status in ('requested', 'approved') and not public.bloom_loan_acting() then
    raise exception 'Bloom Loan decides and pays out this loan: it can''t be % in HR', new.status using errcode = '42501';
  end if;
  if public.bloom_loan_acting() and new.status = 'approved' then
    -- Bloom Loan's rate and method (the guard copied the company's, as for any approval)
    new.annual_rate := current_setting('figbloom.bloom_rate')::numeric;
    new.interest_method := current_setting('figbloom.bloom_method');
    select sch.payment into new.monthly_instalment
    from public.loan_schedule(new.principal, new.annual_rate, new.interest_method, new.months, new.start_period) sch
    where sch.instalment_no = 1;
    select sum(sch.interest), sum(sch.payment) into new.total_interest, new.total_repayable
    from public.loan_schedule(new.principal, new.annual_rate, new.interest_method, new.months, new.start_period) sch;
    new.decided_by_email := 'Bloom Loan';
    if public.loan_paid_out(new) <= 0 then
      raise exception 'The approved amount pays out nothing: it must be more than the % this top-up settles (and any interest up front)',
        public.kes(coalesce(new.settled_amount, 0)) using errcode = '23514';
    end if;
  elsif public.bloom_loan_acting() and new.status = 'rejected' then
    new.decided_by_email := 'Bloom Loan';
  elsif public.bloom_loan_acting() and new.status = 'disbursed' then
    new.disbursed_by_email := 'Bloom Loan';
    new.disbursed_at := coalesce(nullif(current_setting('figbloom.bloom_disbursed_at', true), '')::timestamptz, new.disbursed_at);
  end if;
  return new;
end $$;
revoke all on function public.employee_loans_u_bloom() from public, anon, authenticated;
drop trigger if exists employee_loans_u_bloom on public.employee_loans;
create trigger employee_loans_u_bloom before insert or update on public.employee_loans
  for each row execute function public.employee_loans_u_bloom();

-- (20261118500000's) Bloom Loan's term and rate are its own, whatever the company's fixed terms
create or replace function public.employee_loans_term_rate() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_terms jsonb;
  v_rate numeric;
  v_list text;
begin
  if new.status not in ('requested', 'approved') or public.bloom_loan_acting() then
    return new;
  end if;
  if tg_op = 'UPDATE'
     and (new.months, new.principal, new.annual_rate, new.interest_method, new.status, new.start_period)
         is not distinct from (old.months, old.principal, old.annual_rate, old.interest_method, old.status, old.start_period) then
    return new;
  end if;
  select s.term_rates into v_terms from public.loan_settings s where s.tenant_id = new.tenant_id;
  if v_terms is null or jsonb_array_length(v_terms) = 0 then
    return new;
  end if;
  select (e ->> 'rate')::numeric into v_rate from jsonb_array_elements(v_terms) e where (e ->> 'months')::int = new.months;
  if v_rate is null then
    select string_agg(e ->> 'months', ' or ' order by (e ->> 'months')::int) into v_list from jsonb_array_elements(v_terms) e;
    raise exception 'Loans are for % months', v_list using errcode = '23514';
  end if;
  if new.annual_rate is distinct from v_rate then
    new.annual_rate := v_rate;
    select sch.payment into new.monthly_instalment
    from public.loan_schedule(new.principal, new.annual_rate, new.interest_method, new.months, new.start_period) sch
    where sch.instalment_no = 1;
    select sum(sch.interest), sum(sch.payment) into new.total_interest, new.total_repayable
    from public.loan_schedule(new.principal, new.annual_rate, new.interest_method, new.months, new.start_period) sch;
  end if;
  return new;
end $$;

-- (20261218100000's) no HR approval chain for a loan Bloom Loan decides
create or replace function public.approval_start(p_tenant uuid, p_kind text, p_record uuid, p_requester text)
returns public.approval_requests
language plpgsql security definer set search_path = public as $$
declare
  w public.approval_workflows;
  v_steps jsonb;
  r public.approval_requests;
begin
  if p_kind = 'loan' and exists (select 1 from public.employee_loans l where l.id = p_record and l.decision_source = 'bloom_loan') then
    return null;
  end if;
  w := public.approval_workflow_create(p_tenant, p_kind);
  select jsonb_agg(public.approval_step_json(s) order by s.position) into v_steps
  from public.approval_steps s where s.workflow_id = w.id;
  v_steps := coalesce(v_steps, public.approval_default_steps(p_kind));
  if p_kind = 'loan' and exists (select 1 from public.employee_loans l where l.id = p_record and l.repeat_of_loan_id is not null) then
    v_steps := jsonb_build_array(v_steps -> (jsonb_array_length(v_steps) - 1));
  end if;
  insert into public.approval_requests (tenant_id, workflow_id, kind, record_id, requester_employee_number, steps, admins_can_act, notify_roles)
  values (p_tenant, w.id, p_kind, p_record, p_requester, v_steps, w.admins_can_act, coalesce(w.notify_roles, '{}'))
  on conflict (kind, record_id) do nothing
  returning * into r;
  if r.id is null then
    select * into r from public.approval_requests where kind = p_kind and record_id = p_record;
    return r;
  end if;
  return public.approval_advance(r.id, 1, null);
end $$;
revoke all on function public.approval_start(uuid, text, uuid, text) from public, anon, authenticated;

-- (20261218100000's) Bloom Loan pays its loans out: nothing for finance's Payments to make
create or replace function public.loan_open_payment(l public.employee_loans) returns void
language plpgsql security definer set search_path = public as $$
begin
  if l.decision_source = 'bloom_loan' then
    return;
  end if;
  perform public.payment_request_open(l.tenant_id, 'loan', l.id, l.employee_number,
    public.employee_display_name(l.tenant_id, l.employee_number), nullif(btrim(coalesce(l.disbursement_account, '')), ''),
    public.loan_paid_out(l),
    coalesce(l.product_name, 'Loan') || ' over ' || l.months || ' months'
    || case when l.interest_method = 'upfront'
         then ' (' || public.kes(l.principal) || ' less ' || public.kes(coalesce(l.total_interest, 0)) || ' interest)'
         else '' end
    || case when coalesce(l.settled_amount, 0) > 0
         then ', top-up: ' || public.kes(l.settled_amount) || ' clears the earlier loan, the rest is paid out'
         else '' end
    || coalesce(': ' || nullif(btrim(l.reason), ''), ''));
end $$;
revoke all on function public.loan_open_payment(public.employee_loans) from public, anon, authenticated;

-- ---------------------------------------------------------------------------------------------
-- 2. what Bloom Loan is told: the loan as HR has it
-- ---------------------------------------------------------------------------------------------
create or replace function public.bloom_loan_reference(p_loan uuid) returns text language sql immutable as $$
  select 'LN-' || upper(left(replace(p_loan::text, '-', ''), 8))
$$;

-- what is repaid and still owed
create or replace function public.bloom_loan_balances(l public.employee_loans) returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'total_repayable', l.total_repayable,
    'repaid', public.loan_repaid(l.id),
    'outstanding', public.loan_outstanding(l),
    'settled_by_loan_id', l.settled_by_loan_id,
    'settled_at', l.settled_at)
$$;
revoke all on function public.bloom_loan_balances(public.employee_loans) from public, anon, authenticated;

-- the short form, for repayments, settling and cancelling
create or replace function public.bloom_loan_brief(l public.employee_loans) returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'loan_id', l.id, 'reference', public.bloom_loan_reference(l.id), 'bloom_loan_id', l.external_ref,
    'company_id', l.tenant_id, 'employee_number', l.employee_number, 'status', l.status,
    'amount', l.principal, 'months', l.months, 'monthly_instalment', l.monthly_instalment,
    'balances', public.bloom_loan_balances(l))
$$;
revoke all on function public.bloom_loan_brief(public.employee_loans) from public, anon, authenticated;

-- the whole application, as loan.requested and GET /loans/v1/{id} give it
create or replace function public.bloom_loan_snapshot(p_loan uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  l public.employee_loans;
  p public.employee_loans;
  e public.employees;
  s public.loan_settings;
  f public.employee_loan_forms;
  g public.employee_loan_guarantors;
  w public.employee_loan_witnesses;
  v_net numeric;
  v_basic numeric;
begin
  select * into l from public.employee_loans where id = p_loan;
  if l.id is null then
    return null;
  end if;
  select * into e from public.employees where tenant_id = l.tenant_id and "Employee Number" = l.employee_number;
  select * into s from public.loan_settings where tenant_id = l.tenant_id;
  select * into f from public.employee_loan_forms where loan_id = l.id;
  select * into g from public.employee_loan_guarantors where loan_id = l.id;
  select * into w from public.employee_loan_witnesses where loan_id = l.id;
  if l.repeat_of_loan_id is not null then
    select * into p from public.employee_loans where id = l.repeat_of_loan_id;
  end if;
  v_basic := public.loan_basic_salary(l.tenant_id, l.employee_number);
  v_net := public.loan_net_pay(l.tenant_id, l.employee_number, l.id, l.stated_net_pay);
  return jsonb_build_object(
    'loan_id', l.id,
    'reference', public.bloom_loan_reference(l.id),
    'bloom_loan_id', l.external_ref,
    'status', l.status,
    'created_at', l.created_at,
    'company', jsonb_build_object('id', l.tenant_id,
                                  'name', (select c.company_name from public.company_profile c where c.tenant_id = l.tenant_id)),
    'staff', jsonb_build_object(
      'employee_id', e.id, 'employee_number', l.employee_number,
      'name', public.employee_display_name(l.tenant_id, l.employee_number),
      'national_id', nullif(btrim(coalesce(e."ID Number"::text, '')), ''),
      'kra_pin', nullif(btrim(coalesce(e."Tax PIN"::text, '')), ''),
      'phone', nullif(btrim(coalesce(e."Mobile Number"::text, '')), ''),
      'email', nullif(btrim(coalesce(e."Work Email"::text, '')), ''),
      'employment_ended', nullif(btrim(coalesce(e."Termination Date"::text, '')), '') is not null),
    'request', jsonb_build_object(
      'amount', l.principal, 'months', l.months, 'annual_rate', l.annual_rate, 'interest_method', l.interest_method,
      'start_period', l.start_period, 'monthly_instalment', l.monthly_instalment, 'total_interest', l.total_interest,
      'total_repayable', l.total_repayable, 'payout_amount', public.loan_paid_out(l), 'purpose', l.reason,
      'loan_type', l.product_name, 'disbursement_account', l.disbursement_account,
      'residential_address', l.residential_address),
    'pay', jsonb_build_object(
      'basic_salary', v_basic, 'net_pay', v_net,
      'other_loan_repayments', l.other_loan_repayments,
      'repayment_share_of_net_percent', public.loan_share_of_net(v_net, l.monthly_instalment),
      'company_rules', jsonb_build_object(
        'max_instalment_divisor', s.max_instalment_divisor, 'min_take_home_divisor', s.min_take_home_divisor,
        'affordability_flag_percent', s.affordability_flag_percent, 'max_amount', s.max_amount,
        'max_salary_multiple', s.max_salary_multiple)),
    'kind', case when l.repeat_of_loan_id is null then 'new' when coalesce(l.settled_amount, 0) > 0 then 'top_up' else 'repeat' end,
    'previous_loan', case when p.id is null then null else jsonb_build_object(
      'loan_id', p.id, 'reference', public.bloom_loan_reference(p.id), 'bloom_loan_id', p.external_ref,
      'amount', p.principal, 'status', p.status, 'balances', public.bloom_loan_balances(p),
      'settled_amount', l.settled_amount) end,
    'guarantor', case when g.loan_id is null then null else jsonb_build_object(
      'employee_number', g.employee_number, 'name', g.guarantor_name, 'status', g.status, 'signed_at', g.signed_at,
      'relationship', g.relationship, 'national_id', g.id_number, 'phone', g.mobile) end,
    'witness', case when w.loan_id is null and f.witness_name is null then null else jsonb_build_object(
      'employee_number', w.employee_number, 'name', coalesce(w.witness_name, f.witness_name),
      'status', coalesce(w.status, case when f.witness_signature is not null then 'signed' end)) end,
    'form', case when f.loan_id is null then null else jsonb_build_object(
      'required', f.required, 'status', f.status, 'borrower_signed_at', f.borrower_signed_at,
      'signed_in_app', f.borrower_signature is not null, 'has_signed_copy', f.file_path is not null,
      'accepted_at', case when f.status = 'accepted' then f.reviewed_at end) end,
    'decision', case when l.status in ('requested', 'cancelled') and l.decided_at is null then null else jsonb_build_object(
      'status', l.status, 'decided_at', l.decided_at, 'by', l.decided_by_email, 'reason', l.decision_comment,
      'disbursed_at', l.disbursed_at, 'disbursement_ref', l.disbursement_ref) end,
    'balances', public.bloom_loan_balances(l));
end $$;
revoke all on function public.bloom_loan_snapshot(uuid) from public, anon, authenticated;

-- ---------------------------------------------------------------------------------------------
-- 3. the outbox
-- ---------------------------------------------------------------------------------------------
create table if not exists public.bloom_loan_outbox (
  id uuid primary key default gen_random_uuid(),     -- the event's id: Bloom Loan applies an id once
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  loan_id uuid references public.employee_loans(id) on delete set null,
  event_type text not null check (event_type in ('loan.requested', 'loan.form_accepted', 'loan.cancelled',
    'loan.repayment_recorded', 'loan.repayment_reversed', 'loan.settled')),
  dedupe_key text not null,                          -- what it is about: queued once
  data jsonb not null,
  occurred_at timestamptz not null default now(),
  status text not null default 'pending' check (status in ('pending', 'sending', 'sent', 'failed')),
  attempts integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  claimed_at timestamptz,
  last_error text,
  last_status_code integer,
  sent_at timestamptz,
  created_at timestamptz not null default now(),
  unique (tenant_id, event_type, dedupe_key)
);
create index if not exists bloom_loan_outbox_due on public.bloom_loan_outbox (next_attempt_at) where status in ('pending', 'sending');
create index if not exists bloom_loan_outbox_loan on public.bloom_loan_outbox (loan_id);
alter table public.bloom_loan_outbox enable row level security;
drop policy if exists tenant_isolation on public.bloom_loan_outbox;
create policy tenant_isolation on public.bloom_loan_outbox as restrictive for all
  using (tenant_id = (select public.current_tenant_id()))
  with check (tenant_id = (select public.current_tenant_id()));
-- the delivery status, for those who manage loans; written only by the functions here
drop policy if exists manage_read on public.bloom_loan_outbox;
create policy manage_read on public.bloom_loan_outbox for select to authenticated using ((select public.manages_loans()));
revoke all on public.bloom_loan_outbox from anon;
revoke insert, update, delete on public.bloom_loan_outbox from authenticated;

-- queues an event about a Bloom Loan loan (nothing for HR's own loans)
create or replace function public.bloom_loan_enqueue(p_loan uuid, p_type text, p_dedupe text, p_data jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare
  l public.employee_loans;
begin
  select * into l from public.employee_loans where id = p_loan;
  if l.id is null or l.decision_source <> 'bloom_loan' then
    return;
  end if;
  insert into public.bloom_loan_outbox (tenant_id, loan_id, event_type, dedupe_key, data)
  values (l.tenant_id, l.id, p_type, p_dedupe, p_data)
  on conflict (tenant_id, event_type, dedupe_key) do nothing;
end $$;
revoke all on function public.bloom_loan_enqueue(uuid, text, text, jsonb) from public, anon, authenticated;

-- loan.requested once the application is complete: the borrower signed and, when the form is required, the guarantor too
-- (or a signed copy is uploaded). A witness is optional, as for HR's own loans.
create or replace function public.bloom_loan_submit_if_ready(p_loan uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  l public.employee_loans;
  f public.employee_loan_forms;
begin
  select * into l from public.employee_loans where id = p_loan;
  if l.id is null or l.decision_source <> 'bloom_loan' or l.status <> 'requested' then
    return;
  end if;
  select * into f from public.employee_loan_forms where loan_id = p_loan;
  -- (a signed paper copy uploaded counts as the borrower's and guarantor's signatures)
  if f.loan_id is not null and f.required and f.file_path is null and not (
       f.borrower_signature is not null
       and exists (select 1 from public.employee_loan_guarantors g where g.loan_id = p_loan and g.status = 'signed')) then
    return;
  end if;
  perform public.bloom_loan_enqueue(p_loan, 'loan.requested', p_loan::text, public.bloom_loan_snapshot(p_loan));
end $$;
revoke all on function public.bloom_loan_submit_if_ready(uuid) from public, anon, authenticated;

create or replace function public.employee_loans_v_bloom_after() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.decision_source <> 'bloom_loan' then
    return null;
  end if;
  if tg_op = 'INSERT' then
    perform public.bloom_loan_submit_if_ready(new.id);
    return null;
  end if;
  if new.status is not distinct from old.status then
    return null;
  end if;
  if new.status = 'cancelled' and old.status in ('requested', 'approved')
     and exists (select 1 from public.bloom_loan_outbox o where o.loan_id = new.id and o.event_type = 'loan.requested') then
    perform public.bloom_loan_enqueue(new.id, 'loan.cancelled', new.id::text,
      jsonb_build_object('loan', public.bloom_loan_brief(new), 'cancelled_at', new.cancelled_at, 'previous_status', old.status));
  elsif new.status = 'completed' then
    perform public.bloom_loan_enqueue(new.id, 'loan.settled', new.id::text || ':' || coalesce(extract(epoch from new.completed_at)::text, ''),
      jsonb_build_object('loan', public.bloom_loan_brief(new), 'completed_at', new.completed_at,
        'how', case when new.settled_by_loan_id is not null then 'settled_by_top_up' else 'repaid' end,
        'settled_by_loan_id', new.settled_by_loan_id,
        'settled_by_reference', case when new.settled_by_loan_id is not null then public.bloom_loan_reference(new.settled_by_loan_id) end,
        'settled_amount', (select t.settled_amount from public.employee_loans t where t.id = new.settled_by_loan_id)));
  end if;
  return null;
end $$;
revoke all on function public.employee_loans_v_bloom_after() from public, anon, authenticated;
drop trigger if exists employee_loans_v_bloom_after on public.employee_loans;
create trigger employee_loans_v_bloom_after after insert or update of status on public.employee_loans
  for each row execute function public.employee_loans_v_bloom_after();

-- the borrower's or the guarantor's signature may complete the application; HR accepting the signed copy is news too
create or replace function public.employee_loan_forms_bloom() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.borrower_signature is distinct from old.borrower_signature or new.file_path is distinct from old.file_path then
    perform public.bloom_loan_submit_if_ready(new.loan_id);
  end if;
  if new.status = 'accepted' and old.status is distinct from 'accepted' then
    perform public.bloom_loan_enqueue(new.loan_id, 'loan.form_accepted',
      new.loan_id::text || ':' || coalesce(extract(epoch from new.reviewed_at)::text, ''),
      jsonb_build_object('loan', public.bloom_loan_snapshot(new.loan_id), 'file_path', new.file_path));
  end if;
  return null;
end $$;
revoke all on function public.employee_loan_forms_bloom() from public, anon, authenticated;
drop trigger if exists employee_loan_forms_bloom on public.employee_loan_forms;
create trigger employee_loan_forms_bloom after update on public.employee_loan_forms
  for each row execute function public.employee_loan_forms_bloom();

create or replace function public.employee_loan_guarantors_bloom() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'signed' and (tg_op = 'INSERT' or old.status is distinct from 'signed') then
    perform public.bloom_loan_submit_if_ready(new.loan_id);
  end if;
  return null;
end $$;
revoke all on function public.employee_loan_guarantors_bloom() from public, anon, authenticated;
drop trigger if exists employee_loan_guarantors_bloom on public.employee_loan_guarantors;
create trigger employee_loan_guarantors_bloom after insert or update on public.employee_loan_guarantors
  for each row execute function public.employee_loan_guarantors_bloom();

-- each payroll deduction, as an approved payroll month records it (and takes it back when reopened)
create or replace function public.employee_loan_repayments_bloom() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  l public.employee_loans;
begin
  if tg_op = 'DELETE' then
    select * into l from public.employee_loans where id = old.loan_id;
    if l.id is not null then
      perform public.bloom_loan_enqueue(l.id, 'loan.repayment_reversed', old.id::text || ':' || old.amount::text,
        jsonb_build_object('loan', public.bloom_loan_brief(l),
          'repayment', jsonb_build_object('id', old.id, 'pay_period', old.pay_period, 'amount', old.amount, 'payroll_run_id', old.run_id)));
    end if;
    return null;
  end if;
  if tg_op = 'UPDATE' and (new.amount, new.pay_period) is not distinct from (old.amount, old.pay_period) then
    return null;
  end if;
  select * into l from public.employee_loans where id = new.loan_id;
  perform public.bloom_loan_enqueue(new.loan_id, 'loan.repayment_recorded',
    new.id::text || ':' || new.amount::text || ':' || coalesce(new.run_id::text, ''),
    jsonb_build_object('loan', public.bloom_loan_brief(l),
      'repayment', jsonb_build_object('id', new.id, 'pay_period', new.pay_period, 'amount', new.amount, 'payroll_run_id', new.run_id,
                                      'replaces_amount', case when tg_op = 'UPDATE' then old.amount end)));
  return null;
end $$;
revoke all on function public.employee_loan_repayments_bloom() from public, anon, authenticated;
drop trigger if exists employee_loan_repayments_bloom on public.employee_loan_repayments;
create trigger employee_loan_repayments_bloom after insert or update or delete on public.employee_loan_repayments
  for each row execute function public.employee_loan_repayments_bloom();

-- the server: what to send now (marked 'sending', SKIP LOCKED; one left 'sending' 10 minutes is claimed again)
create or replace function public.claim_bloom_loan_events(p_limit integer default 20)
returns table (id uuid, tenant_id uuid, loan_id uuid, event_type text, dedupe_key text, data jsonb, occurred_at timestamptz, attempts integer)
language plpgsql security definer set search_path = public as $$
#variable_conflict use_column
begin
  return query
  with due as (
    select o.id from public.bloom_loan_outbox o
    where (o.status = 'pending' and o.next_attempt_at <= now())
       or (o.status = 'sending' and o.claimed_at < now() - interval '10 minutes')
    order by o.next_attempt_at, o.created_at
    limit least(greatest(coalesce(p_limit, 20), 1), 100)
    for update skip locked
  )
  update public.bloom_loan_outbox o
    set status = 'sending', attempts = o.attempts + 1, claimed_at = now()
  from due where o.id = due.id
  returning o.id, o.tenant_id, o.loan_id, o.event_type, o.dedupe_key, o.data, o.occurred_at, o.attempts;
end $$;
revoke all on function public.claim_bloom_loan_events(integer) from public, anon, authenticated;
grant execute on function public.claim_bloom_loan_events(integer) to service_role;

-- sent; or tried again in 1, 2, 4 ... minutes (at most 6 hours apart) up to 20 times, unless refused for good: failed
create or replace function public.finish_bloom_loan_event(p_id uuid, p_ok boolean, p_error text default null,
                                                          p_retry boolean default true, p_status_code integer default null)
returns text language plpgsql security definer set search_path = public as $$
declare
  o public.bloom_loan_outbox;
begin
  select * into o from public.bloom_loan_outbox where id = p_id for update;
  if o.id is null then
    return null;
  end if;
  if p_ok then
    update public.bloom_loan_outbox set status = 'sent', sent_at = now(), last_error = null, last_status_code = p_status_code where id = p_id;
    return 'sent';
  end if;
  if not coalesce(p_retry, true) or o.attempts >= 20 then
    update public.bloom_loan_outbox set status = 'failed', last_error = left(p_error, 500), last_status_code = p_status_code where id = p_id;
    return 'failed';
  end if;
  update public.bloom_loan_outbox
    set status = 'pending', last_error = left(p_error, 500), last_status_code = p_status_code,
        next_attempt_at = now() + least(interval '6 hours', make_interval(mins => power(2, greatest(o.attempts - 1, 0))::integer))
    where id = p_id;
  return 'pending';
end $$;
revoke all on function public.finish_bloom_loan_event(uuid, boolean, text, boolean, integer) from public, anon, authenticated;
grant execute on function public.finish_bloom_loan_event(uuid, boolean, text, boolean, integer) to service_role;

-- HR sends a failed event again (from the loan settings)
create or replace function public.bloom_loan_retry_event(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.manages_loans() then
    raise exception 'Only HR can send it again' using errcode = '42501';
  end if;
  update public.bloom_loan_outbox set status = 'pending', attempts = 0, next_attempt_at = now(), last_error = null
  where id = p_id and tenant_id = public.current_tenant_id() and status = 'failed';
  if not found then
    raise exception 'There is no failed delivery to send again' using errcode = 'P0002';
  end if;
end $$;
revoke all on function public.bloom_loan_retry_event(uuid) from public, anon;
grant execute on function public.bloom_loan_retry_event(uuid) to authenticated;

-- ---------------------------------------------------------------------------------------------
-- 4. Bloom Loan's keys to HR's API
-- ---------------------------------------------------------------------------------------------
create table if not exists public.bloom_loan_api_keys (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null default public.current_tenant_id() references public.tenants(id) on delete cascade,
  name text not null check (btrim(name) <> '' and length(name) <= 100),
  key_prefix text not null unique check (key_prefix ~ '^[0-9a-f]{12}$'),
  key_hash text not null check (key_hash ~ '^[0-9a-f]{64}$'),
  scopes text[] not null check (cardinality(scopes) > 0 and scopes <@ array['loans:read', 'loans:decide']),
  created_by uuid default auth.uid() references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz,
  revoked_by uuid references auth.users(id) on delete set null
);
alter table public.bloom_loan_api_keys enable row level security;
drop policy if exists tenant_isolation on public.bloom_loan_api_keys;
create policy tenant_isolation on public.bloom_loan_api_keys as restrictive for all
  using (tenant_id = (select public.current_tenant_id()))
  with check (tenant_id = (select public.current_tenant_id()));
-- nobody reads or writes it directly (the hash stays on the server); bloom_loan_api_key_list() lists them
revoke all on public.bloom_loan_api_keys from anon, authenticated;
drop trigger if exists audit_bloom_loan_api_keys on public.bloom_loan_api_keys;
create trigger audit_bloom_loan_api_keys after insert or update or delete on public.bloom_loan_api_keys
  for each row execute function public.audit_row_change();

-- who may manage the keys: an administrator who manages loans (administrators hold every module)
create or replace function public.bloom_loan_key_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce(public.manages_loans(), false) and coalesce(public.has_any_module('settings'), false)
$$;
revoke all on function public.bloom_loan_key_admin() from public, anon;
grant execute on function public.bloom_loan_key_admin() to authenticated;
drop trigger if exists loan_settings_decided_by_guard on public.loan_settings;
create trigger loan_settings_decided_by_guard before insert or update on public.loan_settings
  for each row execute function public.loan_settings_decided_by_guard();

-- A new key: "blk_<prefix>_<secret>", returned this once. 12 + 64 hex characters from gen_random_uuid() (random v4 uuids:
-- 244 random bits in the secret). Only its SHA-256 is kept.
create or replace function public.bloom_loan_api_key_create(p_name text, p_scopes text[] default array['loans:read', 'loans:decide'])
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare
  v_prefix text := left(replace(gen_random_uuid()::text, '-', ''), 12);
  v_secret text := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
  v_key text;
  k public.bloom_loan_api_keys;
begin
  if public.current_tenant_id() is null or not public.bloom_loan_key_admin() then
    raise exception 'Only an administrator who manages loans can make a Bloom Loan key' using errcode = '42501';
  end if;
  if nullif(btrim(coalesce(p_name, '')), '') is null then
    raise exception 'Name the key (for example: Bloom Loan production)' using errcode = '22023';
  end if;
  if p_scopes is null or cardinality(p_scopes) = 0 or not p_scopes <@ array['loans:read', 'loans:decide'] then
    raise exception 'Choose what the key may do: loans:read, loans:decide' using errcode = '22023';
  end if;
  v_key := 'blk_' || v_prefix || '_' || v_secret;
  insert into public.bloom_loan_api_keys (tenant_id, name, key_prefix, key_hash, scopes)
  values (public.current_tenant_id(), left(btrim(p_name), 100), v_prefix, encode(sha256(convert_to(v_key, 'UTF8')), 'hex'),
          array(select distinct s from unnest(p_scopes) s order by s))
  returning * into k;
  return jsonb_build_object('id', k.id, 'name', k.name, 'key', v_key, 'key_prefix', k.key_prefix, 'scopes', to_jsonb(k.scopes),
                            'created_at', k.created_at);
end $$;
revoke all on function public.bloom_loan_api_key_create(text, text[]) from public, anon;
grant execute on function public.bloom_loan_api_key_create(text, text[]) to authenticated;

create or replace function public.bloom_loan_api_key_list()
returns table (id uuid, name text, key_prefix text, scopes text[], created_at timestamptz, last_used_at timestamptz, revoked_at timestamptz)
language sql stable security definer set search_path = public as $$
  select k.id, k.name, k.key_prefix, k.scopes, k.created_at, k.last_used_at, k.revoked_at
  from public.bloom_loan_api_keys k
  where k.tenant_id = public.current_tenant_id() and public.manages_loans()
  order by k.revoked_at nulls first, k.created_at desc
$$;
revoke all on function public.bloom_loan_api_key_list() from public, anon;
grant execute on function public.bloom_loan_api_key_list() to authenticated;

create or replace function public.bloom_loan_api_key_revoke(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.bloom_loan_key_admin() then
    raise exception 'Only an administrator who manages loans can revoke a Bloom Loan key' using errcode = '42501';
  end if;
  update public.bloom_loan_api_keys set revoked_at = now(), revoked_by = auth.uid()
  where id = p_id and tenant_id = public.current_tenant_id() and revoked_at is null;
  if not found then
    raise exception 'No such key, or it is revoked already' using errcode = 'P0002';
  end if;
end $$;
revoke all on function public.bloom_loan_api_key_revoke(uuid) from public, anon;
grant execute on function public.bloom_loan_api_key_revoke(uuid) to authenticated;

-- the server: the key with this prefix (it compares the hash itself, in constant time), and when it was last used
create or replace function public.bloom_loan_api_key_find(p_prefix text)
returns table (id uuid, tenant_id uuid, key_hash text, scopes text[], revoked boolean)
language sql stable security definer set search_path = public as $$
  select k.id, k.tenant_id, k.key_hash, k.scopes, k.revoked_at is not null from public.bloom_loan_api_keys k where k.key_prefix = p_prefix
$$;
revoke all on function public.bloom_loan_api_key_find(text) from public, anon, authenticated;
grant execute on function public.bloom_loan_api_key_find(text) to service_role;

-- ---------------------------------------------------------------------------------------------
-- 5. every call Bloom Loan makes, and the answer kept for its idempotency key
-- ---------------------------------------------------------------------------------------------
create table if not exists public.bloom_loan_api_calls (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  key_id uuid references public.bloom_loan_api_keys(id) on delete set null,
  method text not null,
  route text not null,
  loan_id uuid,
  idempotency_key text check (idempotency_key is null or length(idempotency_key) <= 200),
  request_hash text,
  status_code integer not null,
  error_code text,
  response jsonb,
  created_at timestamptz not null default now()
);
create unique index if not exists bloom_loan_api_calls_idempotency on public.bloom_loan_api_calls (tenant_id, idempotency_key)
  where idempotency_key is not null;
create index if not exists bloom_loan_api_calls_tenant on public.bloom_loan_api_calls (tenant_id, created_at desc);
alter table public.bloom_loan_api_calls enable row level security;
drop policy if exists tenant_isolation on public.bloom_loan_api_calls;
create policy tenant_isolation on public.bloom_loan_api_calls as restrictive for all
  using (tenant_id = (select public.current_tenant_id()))
  with check (tenant_id = (select public.current_tenant_id()));
-- HR reads the log (not the stored answers, which bloom_loan_recent_calls() leaves out); the server writes it
drop policy if exists manage_read on public.bloom_loan_api_calls;
revoke all on public.bloom_loan_api_calls from anon, authenticated;

create or replace function public.bloom_loan_recent_calls(p_limit integer default 50)
returns table (id uuid, method text, route text, loan_id uuid, status_code integer, error_code text, created_at timestamptz)
language sql stable security definer set search_path = public as $$
  select c.id, c.method, c.route, c.loan_id, c.status_code, c.error_code, c.created_at
  from public.bloom_loan_api_calls c
  where c.tenant_id = public.current_tenant_id() and public.manages_loans()
  order by c.created_at desc limit least(greatest(coalesce(p_limit, 50), 1), 200)
$$;
revoke all on function public.bloom_loan_recent_calls(integer) from public, anon;
grant execute on function public.bloom_loan_recent_calls(integer) to authenticated;

-- the server: the earlier answer for an idempotency key, and the log (the key's last use with it)
create or replace function public.bloom_loan_call_find(p_tenant uuid, p_idempotency_key text)
returns table (request_hash text, status_code integer, response jsonb, route text)
language sql stable security definer set search_path = public as $$
  select c.request_hash, c.status_code, c.response, c.route from public.bloom_loan_api_calls c
  where c.tenant_id = p_tenant and c.idempotency_key = p_idempotency_key
$$;
revoke all on function public.bloom_loan_call_find(uuid, text) from public, anon, authenticated;
grant execute on function public.bloom_loan_call_find(uuid, text) to service_role;

create or replace function public.bloom_loan_call_log(p_tenant uuid, p_key uuid, p_method text, p_route text, p_loan uuid,
  p_idempotency_key text, p_request_hash text, p_status integer, p_error text, p_response jsonb)
returns void language plpgsql security definer set search_path = public as $$
begin
  -- only answers worth replaying are kept against the key (a 5xx may be tried again with it)
  insert into public.bloom_loan_api_calls (tenant_id, key_id, method, route, loan_id, idempotency_key, request_hash, status_code,
                                           error_code, response)
  values (p_tenant, p_key, left(p_method, 10), left(p_route, 200), p_loan,
          case when p_status < 500 then p_idempotency_key end, p_request_hash, p_status, left(p_error, 100),
          case when p_status < 500 and p_idempotency_key is not null then p_response end)
  on conflict (tenant_id, idempotency_key) where idempotency_key is not null do nothing;
  update public.bloom_loan_api_keys set last_used_at = now() where id = p_key;
end $$;
revoke all on function public.bloom_loan_call_log(uuid, uuid, text, text, uuid, text, text, integer, text, jsonb) from public, anon, authenticated;
grant execute on function public.bloom_loan_call_log(uuid, uuid, text, text, uuid, text, text, integer, text, jsonb) to service_role;

-- ---------------------------------------------------------------------------------------------
-- 6. what Bloom Loan reads and decides (the server calls these with the key's company)
-- ---------------------------------------------------------------------------------------------
-- 'P0002': no such loan in the company; '55000': not one Bloom Loan decides, or not in a state for it; '22023': the
-- request itself is wrong; '23514': HR's own rules refuse it (the take-home pay the law requires, for one).
create or replace function public.bloom_loan_find(p_tenant uuid, p_loan uuid) returns public.employee_loans
language plpgsql stable security definer set search_path = public as $$
declare
  l public.employee_loans;
begin
  select * into l from public.employee_loans where id = p_loan and tenant_id = p_tenant;
  if l.id is null then
    raise exception 'No such loan in this company' using errcode = 'P0002';
  end if;
  return l;
end $$;
revoke all on function public.bloom_loan_find(uuid, uuid) from public, anon, authenticated;

create or replace function public.bloom_loan_get(p_tenant uuid, p_loan uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  l public.employee_loans := public.bloom_loan_find(p_tenant, p_loan);
begin
  return public.bloom_loan_snapshot(l.id) || jsonb_build_object(
    'decision_source', l.decision_source,
    'signed_form_path', (select f.file_path from public.employee_loan_forms f where f.loan_id = l.id),
    'schedule', coalesce((select jsonb_agg(jsonb_build_object('instalment_no', i.instalment_no, 'period', i.period, 'payment', i.payment,
                                                             'principal', i.principal, 'interest', i.interest, 'balance', i.balance)
                                           order by i.instalment_no)
                          from public.employee_loan_instalments i where i.loan_id = l.id), '[]'::jsonb),
    'repayments', coalesce((select jsonb_agg(jsonb_build_object('id', r.id, 'pay_period', r.pay_period, 'amount', r.amount,
                                                               'payroll_run_id', r.run_id) order by r.pay_period)
                            from public.employee_loan_repayments r where r.loan_id = l.id), '[]'::jsonb));
end $$;
revoke all on function public.bloom_loan_get(uuid, uuid) from public, anon, authenticated;
grant execute on function public.bloom_loan_get(uuid, uuid) to service_role;

-- every loan of one employee (by HR's employee id or employee number), with balances, and whether they may repeat or
-- top up now (as src/lib/loans.ts repeatLoanOption)
create or replace function public.bloom_loan_staff_loans(p_tenant uuid, p_employee text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  e public.employees;
  s public.loan_settings;
  latest public.employee_loans;
  v_total numeric;
  v_repaid numeric;
  v_percent numeric;
begin
  select * into e from public.employees
  where tenant_id = p_tenant and (id::text = p_employee or "Employee Number" = p_employee)
  order by (id::text = p_employee) desc limit 1;
  if e.id is null then
    raise exception 'No such employee in this company' using errcode = 'P0002';
  end if;
  select * into s from public.loan_settings where tenant_id = p_tenant;
  select * into latest from public.employee_loans l
  where l.tenant_id = p_tenant and l.employee_number = e."Employee Number" and l.status in ('disbursed', 'repaying', 'completed')
    and l.settled_by_loan_id is null
  order by l.created_at desc limit 1;
  if latest.id is not null then
    v_total := coalesce(latest.total_repayable, 0);
    v_repaid := public.loan_repaid(latest.id);
    v_percent := case when latest.status = 'completed' or v_total <= 0 then 100 else round(v_repaid * 100 / v_total, 1) end;
  end if;
  return jsonb_build_object(
    'employee', jsonb_build_object('employee_id', e.id, 'employee_number', e."Employee Number",
                                   'name', public.employee_display_name(p_tenant, e."Employee Number"),
                                   'employment_ended', nullif(btrim(coalesce(e."Termination Date"::text, '')), '') is not null),
    'loans', coalesce((select jsonb_agg(public.bloom_loan_brief(l) || jsonb_build_object(
                         'created_at', l.created_at, 'decision_source', l.decision_source, 'repeat_of_loan_id', l.repeat_of_loan_id,
                         'settled_amount', l.settled_amount, 'annual_rate', l.annual_rate, 'interest_method', l.interest_method,
                         'start_period', l.start_period, 'disbursed_at', l.disbursed_at) order by l.created_at desc)
                       from public.employee_loans l where l.tenant_id = p_tenant and l.employee_number = e."Employee Number"), '[]'::jsonb),
    'repeat', jsonb_build_object(
      'loan_id', latest.id,
      'repeat_loans_on', coalesce(s.repeat_loans, true),
      'min_repaid_percent', coalesce(s.topup_min_repaid_percent, 50),
      'repaid_percent', v_percent,
      'outstanding', case when latest.id is null then null else public.loan_outstanding(latest) end,
      'eligible', latest.id is not null and coalesce(s.repeat_loans, true)
                  and not exists (select 1 from public.employee_loans r where r.tenant_id = p_tenant
                                    and r.employee_number = e."Employee Number" and r.status = 'requested')
                  and not exists (select 1 from public.employee_loans r where r.repeat_of_loan_id = latest.id and r.status not in ('rejected', 'cancelled'))
                  and v_percent >= coalesce(s.topup_min_repaid_percent, 50)));
end $$;
revoke all on function public.bloom_loan_staff_loans(uuid, text) from public, anon, authenticated;
grant execute on function public.bloom_loan_staff_loans(uuid, text) to service_role;

-- A schedule Bloom Loan gives: one instalment a month from the first repayment month, its principal adding up to the
-- approved amount (to the shilling).
create or replace function public.bloom_loan_check_schedule(p_schedule jsonb, p_amount numeric, p_months integer, p_start text)
returns void language plpgsql immutable set search_path = public as $$
declare
  i jsonb;
  n integer := 0;
  v_principal numeric := 0;
begin
  if jsonb_typeof(p_schedule) <> 'array' or jsonb_array_length(p_schedule) <> p_months then
    raise exception 'schedule must have one instalment for each of the % months', p_months using errcode = '22023';
  end if;
  for i in select value from jsonb_array_elements(p_schedule) loop
    n := n + 1;
    if jsonb_typeof(i) <> 'object' or jsonb_typeof(i -> 'payment') <> 'number' or jsonb_typeof(i -> 'principal') <> 'number'
       or jsonb_typeof(i -> 'interest') <> 'number' or (i ->> 'payment')::numeric <= 0 or (i ->> 'principal')::numeric < 0
       or (i ->> 'interest')::numeric < 0 or abs((i ->> 'principal')::numeric + (i ->> 'interest')::numeric - (i ->> 'payment')::numeric) > 0.01 then
      raise exception 'schedule[%]: payment, principal and interest are numbers, payment = principal + interest', n - 1 using errcode = '22023';
    end if;
    if coalesce(i ->> 'period', '') <> to_char(to_date(p_start || '-01', 'YYYY-MM-DD') + make_interval(months => n - 1), 'YYYY-MM') then
      raise exception 'schedule[%].period must be %', n - 1,
        to_char(to_date(p_start || '-01', 'YYYY-MM-DD') + make_interval(months => n - 1), 'YYYY-MM') using errcode = '22023';
    end if;
    v_principal := v_principal + (i ->> 'principal')::numeric;
  end loop;
  if abs(v_principal - p_amount) > 1 then
    raise exception 'The schedule''s principal adds up to %, not the approved amount %', v_principal, p_amount using errcode = '22023';
  end if;
end $$;
revoke all on function public.bloom_loan_check_schedule(jsonb, numeric, integer, text) from public, anon, authenticated;

-- Bloom Loan's decision. p: {decision, reason, approved_amount, rate, months, interest_method?, start_period?, schedule?,
-- bloom_loan_id?, disbursed_at?, disbursement_ref?} (checked by the server first, and again here). The same decision
-- again answers the loan as it is; the other one is refused.
create or replace function public.bloom_loan_decide(p_tenant uuid, p_loan uuid, p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  l public.employee_loans := public.bloom_loan_find(p_tenant, p_loan);
  v_decision text := p ->> 'decision';
  v_reason text := nullif(btrim(coalesce(p ->> 'reason', '')), '');
  v_amount numeric;
  v_rate numeric;
  v_months integer;
  v_method text;
  v_start text;
  v_paid jsonb;
  v_pending boolean := false;
begin
  if l.decision_source <> 'bloom_loan' then
    raise exception 'This loan is decided in HR, not by Bloom Loan' using errcode = '55000';
  end if;
  if v_decision not in ('approved', 'rejected') then
    raise exception 'decision must be approved or rejected' using errcode = '22023';
  end if;
  if l.status <> 'requested' then
    if (v_decision = 'approved' and l.status in ('approved', 'disbursed', 'repaying', 'completed'))
       or (v_decision = 'rejected' and l.status = 'rejected') then
      return public.bloom_loan_get(p_tenant, p_loan) || jsonb_build_object('already', true);
    end if;
    raise exception 'The loan is % and can''t be %', l.status, v_decision using errcode = '55000';
  end if;

  perform set_config('figbloom.bloom_loan', 'on', true);
  perform set_config('app.approval_decision', 'on', true);
  if v_decision = 'rejected' then
    if v_reason is null then
      raise exception 'reason is needed to reject a loan' using errcode = '22023';
    end if;
    update public.employee_loans
    set status = 'rejected', decision_comment = left(v_reason, 1000),
        external_ref = coalesce(left(nullif(btrim(coalesce(p ->> 'bloom_loan_id', '')), ''), 200), external_ref)
    where id = l.id;
  else
    v_amount := (p ->> 'approved_amount')::numeric;
    v_rate := (p ->> 'rate')::numeric;
    v_months := (p ->> 'months')::integer;
    v_method := coalesce(nullif(p ->> 'interest_method', ''), l.interest_method);
    v_start := coalesce(nullif(p ->> 'start_period', ''), l.start_period);
    if v_amount is null or v_amount <= 0 or v_amount > 100000000 then
      raise exception 'approved_amount must be above 0' using errcode = '22023';
    end if;
    if v_rate is null or v_rate < 0 or v_rate > 100 then
      raise exception 'rate must be between 0 and 100' using errcode = '22023';
    end if;
    if v_months is null or v_months < 1 or v_months > 120 then
      raise exception 'months must be 1 to 120' using errcode = '22023';
    end if;
    if v_method not in ('reducing_balance', 'flat', 'upfront') then
      raise exception 'interest_method must be reducing_balance, flat or upfront' using errcode = '22023';
    end if;
    if v_start !~ '^\d{4}-(0[1-9]|1[0-2])$' then
      raise exception 'start_period must be YYYY-MM' using errcode = '22023';
    end if;
    if p ? 'schedule' and jsonb_typeof(p -> 'schedule') <> 'null' then
      perform public.bloom_loan_check_schedule(p -> 'schedule', v_amount, v_months, v_start);
    end if;
    -- Bloom Loan assessed affordability: the approver's confirmation the flag asks for is theirs
    insert into public.employee_loan_affordability (loan_id, tenant_id, checked_by_name, net_pay, share_percent)
    values (l.id, l.tenant_id, 'Bloom Loan', public.loan_net_pay(l.tenant_id, l.employee_number, l.id, l.stated_net_pay), null)
    on conflict (loan_id) do nothing;
    perform set_config('figbloom.bloom_rate', v_rate::text, true);
    perform set_config('figbloom.bloom_method', v_method, true);
    update public.employee_loans
    set principal = v_amount, months = v_months, start_period = v_start, annual_rate = v_rate, interest_method = v_method,
        status = 'approved', decision_comment = left(v_reason, 1000),
        external_ref = coalesce(left(nullif(btrim(coalesce(p ->> 'bloom_loan_id', '')), ''), 200), external_ref)
    where id = l.id;
    -- Bloom Loan's own schedule replaces the one worked out (payroll deducts from it)
    if p ? 'schedule' and jsonb_typeof(p -> 'schedule') <> 'null' then
      delete from public.employee_loan_instalments where loan_id = l.id;
      insert into public.employee_loan_instalments (tenant_id, loan_id, instalment_no, period, payment, principal, interest, balance)
      select l.tenant_id, l.id, x.n::int, x.value ->> 'period', (x.value ->> 'payment')::numeric, (x.value ->> 'principal')::numeric,
             (x.value ->> 'interest')::numeric,
             greatest(v_amount - sum((x.value ->> 'principal')::numeric) over (order by x.n), 0)
      from jsonb_array_elements(p -> 'schedule') with ordinality as x(value, n);
      update public.employee_loans
      set monthly_instalment = (select i.payment from public.employee_loan_instalments i where i.loan_id = l.id and i.instalment_no = 1),
          total_interest = (select sum(i.interest) from public.employee_loan_instalments i where i.loan_id = l.id),
          total_repayable = (select sum(i.payment) from public.employee_loan_instalments i where i.loan_id = l.id)
      where id = l.id;
    end if;
    -- approved and paid out in one: the payout too, unless the signed form still holds it
    if nullif(p ->> 'disbursed_at', '') is not null or nullif(p ->> 'disbursement_ref', '') is not null then
      if public.loan_form_pending(l.id) then
        v_pending := true;
      else
        v_paid := public.bloom_loan_disbursed(p_tenant, p_loan, p);
      end if;
    end if;
  end if;
  perform set_config('figbloom.bloom_loan', '', true);
  perform set_config('app.approval_decision', '', true);
  return public.bloom_loan_get(p_tenant, p_loan) || jsonb_build_object('payout_waits_for_signed_form', v_pending);
end $$;
revoke all on function public.bloom_loan_decide(uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.bloom_loan_decide(uuid, uuid, jsonb) to service_role;

-- Bloom Loan paid it out: payroll starts the deductions (from the first repayment month, or this month when that has
-- passed). p: {disbursed_at?, disbursement_ref}. Again for a loan already paid out answers it as it is.
create or replace function public.bloom_loan_disbursed(p_tenant uuid, p_loan uuid, p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  l public.employee_loans := public.bloom_loan_find(p_tenant, p_loan);
  v_at timestamptz;
begin
  if l.decision_source <> 'bloom_loan' then
    raise exception 'This loan is paid out by HR''s finance, not by Bloom Loan' using errcode = '55000';
  end if;
  if l.status in ('disbursed', 'repaying', 'completed') then
    return public.bloom_loan_get(p_tenant, p_loan) || jsonb_build_object('already', true);
  end if;
  if l.status <> 'approved' then
    raise exception 'The loan is %: only an approved loan is paid out', l.status using errcode = '55000';
  end if;
  if nullif(btrim(coalesce(p ->> 'disbursement_ref', '')), '') is null then
    raise exception 'disbursement_ref is needed' using errcode = '22023';
  end if;
  v_at := coalesce(nullif(p ->> 'disbursed_at', '')::timestamptz, now());
  if v_at > now() + interval '1 day' then
    raise exception 'disbursed_at is in the future' using errcode = '22023';
  end if;
  if public.loan_form_pending(l.id) then
    raise exception 'The signed loan form must be accepted by HR before the loan is paid out (loan.form_accepted tells you)' using errcode = '55000';
  end if;
  perform set_config('figbloom.bloom_loan', 'on', true);
  perform set_config('app.approval_decision', 'on', true);
  perform set_config('figbloom.bloom_disbursed_at', v_at::text, true);
  update public.employee_loans
  set status = 'disbursed', disbursement_ref = left(btrim(p ->> 'disbursement_ref'), 200)
  where id = l.id;
  perform set_config('figbloom.bloom_disbursed_at', '', true);
  perform set_config('figbloom.bloom_loan', '', true);
  perform set_config('app.approval_decision', '', true);
  return public.bloom_loan_get(p_tenant, p_loan);
end $$;
revoke all on function public.bloom_loan_disbursed(uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.bloom_loan_disbursed(uuid, uuid, jsonb) to service_role;

-- ---------------------------------------------------------------------------------------------
-- 7. sent every minute while something waits (the platform outbox's server address and secret, 20261105100000)
-- ---------------------------------------------------------------------------------------------
do $$
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_cron')
     and exists (select 1 from pg_available_extensions where name = 'pg_net') then
    create extension if not exists pg_cron;
    create extension if not exists pg_net;
    if exists (select 1 from cron.job where jobname = 'bloom-loan-outbox') then
      perform cron.unschedule('bloom-loan-outbox');
    end if;
    perform cron.schedule(
      'bloom-loan-outbox',
      '* * * * *',
      $c$
      select net.http_post(
        url := (select decrypted_secret from vault.decrypted_secrets where name = 'hr_api_url') || '/api/loans/bloom/outbox/flush',
        headers := jsonb_build_object(
          'Content-Type', 'application/json',
          'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'platform_outbox_cron_secret')),
        body := '{}'::jsonb,
        timeout_milliseconds := 30000
      ) where exists (select 1 from vault.decrypted_secrets where name = 'hr_api_url')
          and exists (select 1 from vault.decrypted_secrets where name = 'platform_outbox_cron_secret')
          and exists (select 1 from public.bloom_loan_outbox
                      where (status = 'pending' and next_attempt_at <= now())
                         or (status = 'sending' and claimed_at < now() - interval '10 minutes'));
      $c$
    );
  else
    raise notice 'pg_cron or pg_net is not available - the Bloom Loan outbox is not scheduled.';
  end if;
end $$;

notify pgrst, 'reload schema';
