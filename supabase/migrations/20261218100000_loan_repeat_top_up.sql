-- Repeat loans and top-ups: a staff member whose earlier loan was approved and paid out applies again without doing
-- the whole process again.
--
--   loan_settings.repeat_loans               on (the default): staff may apply again from their last loan
--   loan_settings.topup_min_repaid_percent   50 by default: how much of the current loan (of its total to repay) must
--                                            be repaid before a top-up. A loan fully repaid can always be repeated.
--   employee_loans.repeat_of_loan_id         the earlier loan this one repeats (set when applying, never changed)
--   employee_loans.settled_amount            what the new loan clears of the earlier one: its outstanding balance
--                                            (total to repay less what payroll has taken). Worked out again on every
--                                            change while the request waits, and fixed when it is approved. 0 when
--                                            the earlier loan is fully repaid (a plain repeat loan).
--   employee_loans.settled_by_loan_id/_at    on the earlier loan: the top-up that settled it, and when
--
-- The maths: the new loan's payout is its amount (less interest taken up front, as before) less the settled balance
-- (loan_paid_out). When the top-up is approved the earlier loan is closed: it becomes 'completed', settled by the new
-- loan, so payroll stops taking its instalments (only disbursed and repaying loans are deducted). If the approved
-- top-up is cancelled before it is paid out, the earlier loan is reopened as it was.
--
-- What a repeat loan skips (the rest is as for any loan):
--   * the form: the screen copies the applicant's details from the earlier loan; the form corrections
--     (employee_loan_form_values) are copied here, and can be changed until approval as before;
--   * the guarantor's form-filling: the same guarantor confirms in one tap (loan_guarantor_sign_again), with the
--     relationship, phone and address they gave last time. Choosing another guarantor works as before.
--   * the approval chain: one approver, the last step of the company's loan chain (Settings > Approval workflows), so
--     the per-company roles and permissions of that step still decide who it is (approval_start).
-- Not skipped: the witness (optional, as before), the signed form and its upload, the affordability flag, the
-- instalment and take-home limits, and the agreement (marked as a top-up of the earlier loan).
-- Additive: the app before this change keeps working. Safe to run again.

-- ---------------------------------------------------------------------------------------------
-- 1. settings and columns
-- ---------------------------------------------------------------------------------------------
alter table public.loan_settings
  add column if not exists repeat_loans boolean not null default true,
  add column if not exists topup_min_repaid_percent numeric not null default 50
    check (topup_min_repaid_percent >= 0 and topup_min_repaid_percent <= 100);

alter table public.employee_loans
  add column if not exists repeat_of_loan_id uuid references public.employee_loans(id) on delete set null,
  add column if not exists settled_amount numeric check (settled_amount is null or settled_amount >= 0),
  add column if not exists settled_by_loan_id uuid references public.employee_loans(id) on delete set null,
  add column if not exists settled_at timestamptz;
create index if not exists employee_loans_repeat_of on public.employee_loans (repeat_of_loan_id) where repeat_of_loan_id is not null;
-- an earlier loan is repeated once (a request turned down or withdrawn doesn't count)
create unique index if not exists employee_loans_one_repeat on public.employee_loans (repeat_of_loan_id)
  where repeat_of_loan_id is not null and status not in ('rejected', 'cancelled');

-- ---------------------------------------------------------------------------------------------
-- 2. where a loan stands: repaid so far, and what is still owed (as src/lib/loans.ts outstandingBalance)
-- ---------------------------------------------------------------------------------------------
create or replace function public.loan_repaid(p_loan uuid) returns numeric
language sql stable security definer set search_path = public as $$
  select coalesce(sum(r.amount), 0) from public.employee_loan_repayments r where r.loan_id = p_loan
$$;
revoke all on function public.loan_repaid(uuid) from public, anon, authenticated;

create or replace function public.loan_outstanding(l public.employee_loans) returns numeric
language sql stable security definer set search_path = public as $$
  select case when l.status = 'completed' then 0
              else greatest(coalesce(l.total_repayable, 0) - public.loan_repaid(l.id), 0) end
$$;
revoke all on function public.loan_outstanding(public.employee_loans) from public, anon, authenticated;

-- ---------------------------------------------------------------------------------------------
-- 3. what is paid out: the amount, less interest up front, less the earlier loan it settles
-- ---------------------------------------------------------------------------------------------
create or replace function public.loan_paid_out(l public.employee_loans) returns numeric
language sql immutable set search_path = public as $$
  select case when l.interest_method = 'upfront' then l.principal - coalesce(l.total_interest, 0) else l.principal end
         - coalesce(l.settled_amount, 0)
$$;
grant execute on function public.loan_paid_out(public.employee_loans) to authenticated;

-- (20261118100000's, saying what the top-up settles)
create or replace function public.loan_open_payment(l public.employee_loans) returns void
language plpgsql security definer set search_path = public as $$
begin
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
-- 4. the rules of a repeat loan (after employee_loans_guard and employee_loans_term_rate: the terms are final here)
-- ---------------------------------------------------------------------------------------------
create or replace function public.employee_loans_topup() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  prev public.employee_loans;
  s public.loan_settings;
  v_repaid numeric;
  v_percent numeric;
  v_min numeric;
  v_on boolean;
  v_approving boolean;
begin
  if tg_op = 'UPDATE' then
    if new.repeat_of_loan_id is distinct from old.repeat_of_loan_id then
      raise exception 'Which loan a top-up settles can''t be changed: withdraw it and apply again' using errcode = '42501';
    end if;
    -- only this trigger and the settling below write these
    if new.settled_by_loan_id is distinct from old.settled_by_loan_id or new.settled_at is distinct from old.settled_at then
      if coalesce(current_setting('figbloom.loan_settle', true), '') <> 'on' then
        new.settled_by_loan_id := old.settled_by_loan_id;
        new.settled_at := old.settled_at;
      end if;
    end if;
    if new.repeat_of_loan_id is null then
      new.settled_amount := old.settled_amount;
      return new;
    end if;
  else
    new.settled_by_loan_id := null;
    new.settled_at := null;
    if new.repeat_of_loan_id is null then
      new.settled_amount := null;
      return new;
    end if;
  end if;

  v_approving := new.status = 'approved' and (tg_op = 'INSERT' or old.status = 'requested');
  -- once approved, the settled balance is fixed
  if tg_op = 'UPDATE' and not (new.status = 'requested' or v_approving) then
    new.settled_amount := old.settled_amount;
    return new;
  end if;

  select * into prev from public.employee_loans
  where id = new.repeat_of_loan_id and tenant_id = new.tenant_id for update;
  if prev.id is null or prev.employee_number is distinct from new.employee_number then
    raise exception 'Choose one of your own earlier loans to top up' using errcode = '22023';
  end if;
  if prev.status not in ('disbursed', 'repaying', 'completed') then
    raise exception 'Only a loan already paid out can be repeated or topped up' using errcode = '22023';
  end if;
  if prev.settled_by_loan_id is not null and prev.settled_by_loan_id <> new.id then
    raise exception 'That loan was already settled by another top-up' using errcode = '22023';
  end if;
  if exists (select 1 from public.employee_loans o
             where o.repeat_of_loan_id = prev.id and o.id <> new.id and o.status not in ('rejected', 'cancelled')) then
    raise exception 'That loan already has a repeat loan or top-up' using errcode = '22023';
  end if;

  select * into s from public.loan_settings where tenant_id = new.tenant_id;
  v_on := coalesce(s.repeat_loans, true);
  v_min := coalesce(s.topup_min_repaid_percent, 50);
  if tg_op = 'INSERT' and not v_on then
    raise exception 'Repeat loans and top-ups are turned off. Apply for a new loan instead.' using errcode = '22023';
  end if;

  new.settled_amount := public.loan_outstanding(prev);
  if prev.status <> 'completed' and new.status in ('requested', 'approved') then
    v_repaid := public.loan_repaid(prev.id);
    v_percent := case when coalesce(prev.total_repayable, 0) > 0 then v_repaid * 100 / prev.total_repayable else 100 end;
    if v_percent < v_min then
      raise exception 'A top-up opens once % of the current loan is repaid: % of % is repaid so far (% to go)',
        trim(to_char(v_min, 'FM990.##')) || '%', public.kes(v_repaid), public.kes(coalesce(prev.total_repayable, 0)),
        public.kes(greatest(ceil(coalesce(prev.total_repayable, 0) * v_min / 100 - v_repaid), 0)) using errcode = '23514';
    end if;
  end if;
  if public.loan_paid_out(new) <= 0 then
    raise exception 'The new loan must be more than the % still owed on your current loan: that balance is cleared first and the rest paid out to you',
      public.kes(new.settled_amount) using errcode = '23514';
  end if;
  return new;
end $$;
revoke all on function public.employee_loans_topup() from public, anon, authenticated;
drop trigger if exists employee_loans_topup on public.employee_loans;
create trigger employee_loans_topup before insert or update on public.employee_loans
  for each row execute function public.employee_loans_topup();

-- After a repeat loan is saved: its form corrections come from the earlier loan; its approval settles the earlier
-- loan, and cancelling it before payout reopens that loan.
create or replace function public.employee_loans_topup_after() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.repeat_of_loan_id is null then
    return null;
  end if;
  if tg_op = 'INSERT' then
    insert into public.employee_loan_form_values (loan_id, tenant_id, "values", updated_by)
    select new.id, new.tenant_id, v."values", auth.uid()
    from public.employee_loan_form_values v where v.loan_id = new.repeat_of_loan_id
    on conflict (loan_id) do nothing;
  end if;
  if new.status = 'approved' and (tg_op = 'INSERT' or old.status = 'requested') and coalesce(new.settled_amount, 0) > 0 then
    perform set_config('figbloom.loan_payroll', 'on', true);
    perform set_config('figbloom.loan_settle', 'on', true);
    update public.employee_loans
    set settled_by_loan_id = new.id, settled_at = now(), status = 'completed'
    where id = new.repeat_of_loan_id and status in ('disbursed', 'repaying');
    perform set_config('figbloom.loan_settle', 'off', true);
    perform set_config('figbloom.loan_payroll', 'off', true);
  elsif tg_op = 'UPDATE' and old.status = 'approved' and new.status in ('cancelled', 'rejected') then
    perform set_config('figbloom.loan_settle', 'on', true);
    update public.employee_loans set settled_by_loan_id = null, settled_at = null
    where id = new.repeat_of_loan_id and settled_by_loan_id = new.id;
    perform set_config('figbloom.loan_settle', 'off', true);
    -- back to disbursed or repaying, from what payroll has taken
    perform public.refresh_loan_statuses(new.tenant_id);
  end if;
  return null;
end $$;
revoke all on function public.employee_loans_topup_after() from public, anon, authenticated;
drop trigger if exists employee_loans_topup_after on public.employee_loans;
create trigger employee_loans_topup_after after insert or update of status on public.employee_loans
  for each row execute function public.employee_loans_topup_after();

-- (20261016700000's) a loan a top-up settled stays settled, whatever payroll has taken
create or replace function public.refresh_loan_statuses(p_tenant uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform set_config('figbloom.loan_payroll', 'on', true);
  update public.employee_loans l
  set status = x.next_status
  from (
    select l2.id,
      case when coalesce(r.repaid, 0) >= l2.total_repayable then 'completed'
           when coalesce(r.repaid, 0) > 0 then 'repaying'
           else 'disbursed' end as next_status
    from public.employee_loans l2
    left join (select loan_id, sum(amount) as repaid from public.employee_loan_repayments group by loan_id) r on r.loan_id = l2.id
    where l2.tenant_id = p_tenant and l2.status in ('disbursed', 'repaying', 'completed') and l2.settled_by_loan_id is null
  ) x
  where l.id = x.id and l.status <> x.next_status;
  perform set_config('figbloom.loan_payroll', 'off', true);
end $$;
revoke all on function public.refresh_loan_statuses(uuid) from public, anon, authenticated;

-- ---------------------------------------------------------------------------------------------
-- 5. one approver for a repeat loan: the last step of the company's chain
-- ---------------------------------------------------------------------------------------------
-- (20261017500000's, with the repeat loan's single step)
create or replace function public.approval_start(p_tenant uuid, p_kind text, p_record uuid, p_requester text)
returns public.approval_requests
language plpgsql security definer set search_path = public as $$
declare
  w public.approval_workflows := public.approval_workflow_create(p_tenant, p_kind);
  v_steps jsonb;
  r public.approval_requests;
begin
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

-- (20261025700000's: a top-up says so, and what it clears)
create or replace function public.approval_money_text(p_kind text, p_record uuid) returns text
language plpgsql stable security definer set search_path = public as $$
declare
  v text;
begin
  if p_kind = 'loan' then
    select public.employee_display_name(l.tenant_id, l.employee_number) || '''s '
           || case when l.repeat_of_loan_id is null then '' when coalesce(l.settled_amount, 0) > 0 then 'top-up ' else 'repeat ' end
           || lower(coalesce(l.product_name, 'loan'))
           || ' request of ' || public.kes(l.principal) || ' over ' || l.months || ' months'
           || case when coalesce(l.settled_amount, 0) > 0
                then ' (clears ' || public.kes(l.settled_amount) || ' still owed on the earlier loan)' else '' end into v
    from public.employee_loans l where l.id = p_record;
  elsif p_kind = 'salary_advance' then
    select coalesce(nullif(btrim(a."Full Name"), ''), public.employee_display_name(a.tenant_id, a."Employee Number"))
           || '''s salary advance of ' || public.kes(coalesce(a.admin_adjusted_amount, a."Amount Requested")) into v
    from public.salary_advance a where a.id = p_record;
  elsif p_kind = 'expense' then
    select coalesce(nullif(btrim(x.employee_full_name), ''), public.employee_display_name(x.tenant_id, x.employee_id))
           || '''s expense claim of ' || public.kes(x.amount) || coalesce(' (' || nullif(btrim(x.title), '') || ')', '') into v
    from public.expenses x where x.id = p_record;
  elsif p_kind = 'requisition' then
    select coalesce(public.employee_display_name(q.tenant_id, q.requested_by), 'A') || '''s requisition of '
           || public.kes(q.amount) || ' to ' || q.payee_name || ' for ' || btrim(q.purpose) into v
    from public.requisitions q where q.id = p_record;
  end if;
  return coalesce(v, 'A ' || lower(public.approval_kind_noun(p_kind)));
end $$;
revoke all on function public.approval_money_text(text, uuid) from public, anon, authenticated;

-- ---------------------------------------------------------------------------------------------
-- 6. the employee's messages (20261115100000's, with the top-up and the loan it settled)
-- ---------------------------------------------------------------------------------------------
create or replace function public.employee_loans_after() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  what text;
  month_name text := to_char(to_date(new.start_period || '-01', 'YYYY-MM-DD'), 'FMMonth YYYY');
  upfront text := case when new.interest_method = 'upfront'
    then ' You receive ' || public.kes(public.loan_paid_out(new)) || ' (' || public.kes(coalesce(new.total_interest, 0))
         || ' interest is taken off up front' || case when coalesce(new.settled_amount, 0) > 0
           then ' and ' || public.kes(new.settled_amount) || ' clears your earlier loan' else '' end || ').'
    when coalesce(new.settled_amount, 0) > 0
    then ' ' || public.kes(new.settled_amount) || ' clears the balance of your earlier loan, whose deductions stop; you receive '
         || public.kes(public.loan_paid_out(new)) || '.'
    else '' end;
begin
  if tg_op = 'INSERT' or (new.principal, new.annual_rate, new.interest_method, new.months, new.start_period)
     is distinct from (old.principal, old.annual_rate, old.interest_method, old.months, old.start_period) then
    delete from public.employee_loan_instalments where loan_id = new.id;
    insert into public.employee_loan_instalments (tenant_id, loan_id, instalment_no, period, payment, principal, interest, balance)
    select new.tenant_id, new.id, s.instalment_no, s.period, s.payment, s.principal, s.interest, s.balance
    from public.loan_schedule(new.principal, new.annual_rate, new.interest_method, new.months, new.start_period) s;
  end if;

  if tg_op = 'UPDATE' and new.status is not distinct from old.status then
    return null;
  end if;
  what := coalesce(new.product_name, 'loan');
  if new.status = 'approved' then
    perform public.notify_employee_number(new.tenant_id, new.employee_number, 'loan_approved', 'Loan approved',
      'Your ' || case when new.repeat_of_loan_id is not null then 'top-up ' else '' end || lower(what) || ' of '
      || public.kes(new.principal) || ' was approved: ' || public.kes(new.monthly_instalment)
      || ' a month for ' || new.months || ' months from ' || month_name || ' pay.' || upfront
      || public.with_note('Notes', new.decision_comment));
  elsif new.status = 'rejected' then
    perform public.notify_employee_number(new.tenant_id, new.employee_number, 'loan_rejected', 'Loan not approved',
      'Your ' || lower(what) || ' request of ' || public.kes(new.principal) || ' was not approved.'
      || public.with_note('Reason', new.decision_comment));
  elsif new.status = 'disbursed' and tg_op = 'UPDATE' and old.status = 'approved' then
    perform public.notify_employee_number(new.tenant_id, new.employee_number, 'loan_disbursed', 'Loan paid out',
      case when new.interest_method = 'upfront' or coalesce(new.settled_amount, 0) > 0
        then public.kes(public.loan_paid_out(new)) || ' of your ' || lower(what) || ' of ' || public.kes(new.principal)
             || ' has been paid out (' || concat_ws(', ',
               case when new.interest_method = 'upfront' then public.kes(coalesce(new.total_interest, 0)) || ' interest taken off up front' end,
               case when coalesce(new.settled_amount, 0) > 0 then public.kes(new.settled_amount) || ' cleared your earlier loan' end) || ').'
        else 'Your ' || lower(what) || ' of ' || public.kes(new.principal) || ' has been paid out.' end
      || ' Repayments come off your pay from ' || month_name || '.');
  elsif new.status = 'completed' and new.settled_by_loan_id is not null then
    perform public.notify_employee_number(new.tenant_id, new.employee_number, 'loan_repaid', 'Loan settled by your top-up',
      'Your ' || lower(what) || ' of ' || public.kes(new.principal) || ' is settled by your new loan: its balance comes off the new loan, and its deductions stop.');
  elsif new.status = 'completed' then
    perform public.notify_employee_number(new.tenant_id, new.employee_number, 'loan_repaid', 'Loan repaid',
      'Your ' || lower(what) || ' of ' || public.kes(new.principal) || ' is fully repaid.');
  end if;
  return null;
end $$;

-- ---------------------------------------------------------------------------------------------
-- 7. the guarantor: the form shows the top-up, and the same guarantor confirms in one tap
-- ---------------------------------------------------------------------------------------------
-- (20261118700000's, with the top-up)
create or replace function public.loan_form_for_guarantor(p_loan uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  g public.employee_loan_guarantors;
  l public.employee_loans;
begin
  select * into g from public.employee_loan_guarantors where loan_id = p_loan and tenant_id = public.current_tenant_id();
  if g.loan_id is null or g.employee_number is distinct from public.current_employee_number() then
    raise exception 'Loan not found' using errcode = 'P0002';
  end if;
  select * into l from public.employee_loans where id = p_loan;
  return jsonb_build_object(
    'loan', jsonb_build_object(
      'id', l.id, 'employee_number', l.employee_number, 'product_id', l.product_id, 'product_name', l.product_name,
      'principal', l.principal, 'annual_rate', l.annual_rate, 'interest_method', l.interest_method, 'months', l.months,
      'start_period', l.start_period, 'monthly_instalment', l.monthly_instalment, 'total_interest', l.total_interest,
      'total_repayable', l.total_repayable, 'status', l.status, 'reason', l.reason, 'decided_at', l.decided_at,
      'disbursed_at', l.disbursed_at, 'created_at', l.created_at, 'disbursement_account', l.disbursement_account,
      'residential_address', l.residential_address, 'other_loan_repayments', l.other_loan_repayments,
      'repeat_of_loan_id', l.repeat_of_loan_id, 'settled_amount', l.settled_amount),
    'borrower_name', public.employee_display_name(l.tenant_id, l.employee_number),
    'schedule', coalesce((select jsonb_agg(jsonb_build_object('instalment_no', i.instalment_no, 'period', i.period, 'payment', i.payment,
                                                             'principal', i.principal, 'interest', i.interest, 'balance', i.balance) order by i.instalment_no)
                          from public.employee_loan_instalments i where i.loan_id = l.id), '[]'::jsonb),
    'guarantor', to_jsonb(g),
    'form', (select to_jsonb(f) from public.employee_loan_forms f where f.loan_id = l.id),
    'witness', (select to_jsonb(w) from public.employee_loan_witnesses w where w.loan_id = l.id),
    'employer', (select c.company_name from public.company_profile c where c.tenant_id = l.tenant_id)
  );
end $$;
revoke all on function public.loan_form_for_guarantor(uuid) from public, anon;
grant execute on function public.loan_form_for_guarantor(uuid) to authenticated;

-- For the signed-in guarantor: the repeat loans they are asked on whose earlier loan they guaranteed (and signed),
-- with what they gave then.
create or replace function public.loan_guarantor_again(p_loans uuid[])
returns table (loan_id uuid, previous_loan_id uuid, previous_principal numeric, settled_amount numeric,
               relationship text, alternative_phone text, residential_address text)
language sql stable security definer set search_path = public as $$
  select g.loan_id, l.repeat_of_loan_id, p.principal, l.settled_amount, pg.relationship, pg.alternative_phone, pg.residential_address
  from public.employee_loan_guarantors g
  join public.employee_loans l on l.id = g.loan_id
  join public.employee_loans p on p.id = l.repeat_of_loan_id
  join public.employee_loan_guarantors pg on pg.loan_id = p.id and pg.employee_number = g.employee_number and pg.status = 'signed'
  where g.tenant_id = public.current_tenant_id() and g.employee_number = public.current_employee_number()
    and g.loan_id = any(p_loans) and g.status = 'asked'
$$;
revoke all on function public.loan_guarantor_again(uuid[]) from public, anon;
grant execute on function public.loan_guarantor_again(uuid[]) to authenticated;

-- One tap: sign as guarantor again with the details given for the earlier loan (and today's saved signature). The
-- checks are loan_guarantor_sign's.
create or replace function public.loan_guarantor_sign_again(p_loan uuid, p_signature text)
returns public.employee_loan_guarantors
language plpgsql security definer set search_path = public as $$
declare
  a record;
begin
  select * into a from public.loan_guarantor_again(array[p_loan]);
  if a.loan_id is null then
    raise exception 'You didn''t guarantee this colleague''s earlier loan: read the form and sign as guarantor' using errcode = '22023';
  end if;
  return public.loan_guarantor_sign(p_loan, p_signature, a.relationship, a.alternative_phone, a.residential_address);
end $$;
revoke all on function public.loan_guarantor_sign_again(uuid, text) from public, anon;
grant execute on function public.loan_guarantor_sign_again(uuid, text) to authenticated;

notify pgrst, 'reload schema';
