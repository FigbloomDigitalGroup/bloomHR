import { useCallback, useEffect, useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import { Ban, CalendarClock, Check, HandCoins, Hourglass, Plus, RefreshCw, Trash2, Wallet, X } from 'lucide-react';
import { Button, Card, EmployeePicker, EmptyState, Modal, PageHeader, StatCard, TabBar } from '../UI';
import LoanSchedule, { LoanBalance, LoanStatusPill } from './LoanSchedule';
import LoanSettingsCard from './LoanSettingsCard';
import LoanFormPanel from './LoanFormPanel';
import LoanFormSettingsCard from './LoanFormSettingsCard';
import MySignature from '../Signature/MySignature';
import { confirmAffordability, loadAffordability, type LoanAffordability } from '../../lib/loanFormApi';
import { currentUserId, deleteCancelledLoan, loadFormValues, loadGuarantors, loadLoanForms, loadWitnesses, signAsApprover } from '../../lib/loanFormApi';
import { formHoldsPayout, type FormValues, type LoanForm, type LoanGuarantor, type LoanWitness } from '../../lib/loanForm';
import ApprovalChain from '../Approvals/ApprovalChain';
import { loadApprovalChains, type ApprovalChain as Chain } from '../../lib/approvals';
import RecordPaymentLink from '../Payments/RecordPaymentLink';
import { confirmDialog } from '../../lib/confirmDialog';
import { usePermissions } from '../../hooks/usePermissions';
import {
  DEFAULT_LOAN_SETTINGS,
  INTEREST_METHODS,
  addMonths,
  currentPeriod,
  formatKsh,
  interestMethodLabel,
  loanPaidOut,
  loanSchedule,
  rateFieldLabel,
  rateText,
  maxMonthsFor,
  outstandingBalance,
  periodLabel,
  scheduleTotals,
  termRateFor,
  type InterestMethod,
  type LoanProduct,
  type LoanSettings,
} from '../../lib/loans';
import {
  approveLoan,
  cancelLoan,
  createLoan,
  declineLoan,
  loadAllLoans,
  loadFirstOpenPeriod,
  loadLoanProducts,
  loadLoanSettings,
  loadSchedules,
  type EmployeeLoan,
} from '../../lib/loansApi';
import type { LoanInstalment, LoanRepayment } from '../../lib/loans';
import { LoaderBlock } from '../UI/FigbloomLoader';
import { figureOnceLoaded, labelWithCount } from '../../lib/loadedFigures';

// HR's loans page: decide on requests, set up a loan for an employee, send it to finance to pay out, and follow
// each loan's schedule and balance. Payroll takes the instalments once a loan is marked disbursed.
//
//   * A request goes through the company's loan approvals (Settings > Approval workflows): Approve and Decline decide
//     the step it is waiting on, for whoever may decide it; the chain shows under it.
//   * An approved loan is paid out from Payments to make: finance pays it outside the app and records it there with its
//     reference, which marks it disbursed and starts the payroll deductions.
//   * Each approved loan has a loan form (LoanFormPanel): the approver's saved signature goes on it as they approve, the
//     borrower signs and uploads it, and HR accepts it. When the company requires it, finance sees the loan only then.

type Tab = 'requests' | 'approved' | 'active' | 'closed' | 'settings';

const TAB_OF: Record<EmployeeLoan['status'], Exclude<Tab, 'settings'>> = {
  requested: 'requests',
  approved: 'approved',
  disbursed: 'active',
  repaying: 'active',
  completed: 'closed',
  rejected: 'closed',
  cancelled: 'closed',
};

const inputClass =
  'w-full px-3 py-2 text-[13px] border border-border rounded-tile bg-white focus:outline-none focus:ring-2 focus:ring-brand/40 focus:border-brand';

// the database's own reason ("Someone else must decide on your own loan"), or a general one
const failure = (error: unknown) => (error instanceof Error && error.message) || 'Not saved. Please try again.';

const dateText = (value: string | null) =>
  value ? new Date(value).toLocaleDateString('en-KE', { day: 'numeric', month: 'short', year: 'numeric' }) : '';

/** Twelve months to start repaying in, from the first whose payroll isn't approved yet. */
const startChoices = (firstOpen: string) => Array.from({ length: 12 }, (_, i) => addMonths(firstOpen, i));

interface NewLoanForm {
  employeeNumber: string;
  productId: string;
  amount: string;
  months: string;
  startPeriod: string;
  rate: string;
  /** '' = the loan type's or the company's */
  method: InterestMethod | '';
  reason: string;
  /** the borrower's current net pay, when their latest payslip is out of date (checked at approval) */
  netPay: string;
  /** HR checked they can afford it (needed when over the affordability flag) */
  affordable: boolean;
}

/** The repayment against net pay: a warning when over the company's flag (or net pay unknown), and who checked it. */
function AffordabilityLine({ a }: { a: LoanAffordability }) {
  const share = a.share_percent === null ? null : `${a.share_percent.toLocaleString('en-KE', { maximumFractionDigits: 1 })}%`;
  const text =
    a.net_pay === null
      ? 'Net pay not known: check the borrower can afford it'
      : `Repayment is ${share} of net pay (${formatKsh(a.net_pay)})${a.over_flag ? `: over ${a.flag_percent}%, check they can afford it` : ''}`;
  return (
    <p className={`mt-1.5 mb-0 text-[12px] ${a.over_flag ? 'text-orange-text-alt font-semibold' : 'text-muted-foreground'}`} data-testid={`affordability-${a.loan_id}`}>
      {text}
      {a.checked_at && <span className="font-normal text-muted-foreground"> · checked by {a.checked_by_name || 'HR'}</span>}
    </p>
  );
}

/** A repeat loan or top-up: the earlier loan, the balance it clears, and what is paid out. */
function RepeatLine({ loan, previous }: { loan: EmployeeLoan; previous?: EmployeeLoan }) {
  const settled = Number(loan.settled_amount) || 0;
  const earlier = previous ? `the loan of ${formatKsh(previous.principal)} from ${dateText(previous.created_at)}` : 'an earlier loan';
  return (
    <p className="mt-1.5 mb-0 text-[12px] text-ink" data-testid={`repeat-${loan.id}`}>
      {settled > 0 ? (
        <>
          Top-up of {earlier}: {formatKsh(loan.principal)} less {formatKsh(settled)} still owed{loan.status === 'requested' ? ' today' : ''} (settled) ={' '}
          <strong>{formatKsh(loanPaidOut(loan))} paid out</strong>
          {loan.interest_method === 'upfront' ? ', after the interest taken up front' : ''}.
        </>
      ) : (
        <>Repeat of {earlier}, which is fully repaid: nothing to settle.</>
      )}
    </p>
  );
}

/** A loan Bloom Loan decides and pays out: where it stands with Bloom Loan, and its references. */
function BloomLine({ loan }: { loan: EmployeeLoan }) {
  const where =
    loan.status === 'requested'
      ? 'Bloom Loan decides it once the borrower and guarantor have signed. There is nothing to approve here.'
      : loan.status === 'approved'
        ? 'Approved by Bloom Loan, which pays it out (after you accept the signed form, if it is required). Payroll deducts from the first repayment month once it is paid out.'
        : loan.status === 'rejected'
          ? 'Turned down by Bloom Loan.'
          : ['disbursed', 'repaying', 'completed'].includes(loan.status)
            ? 'Paid out by Bloom Loan. Payroll deducts the repayments and tells Bloom Loan of each.'
            : 'Withdrawn: Bloom Loan was told.';
  return (
    <p className="mt-1.5 mb-0 text-[12px] text-muted-foreground" data-testid={`bloom-${loan.id}`}>
      {where}
      {loan.external_ref ? ` Bloom Loan reference ${loan.external_ref}.` : ''}
      {loan.disbursement_ref ? ` Payout reference ${loan.disbursement_ref}.` : ''}
    </p>
  );
}

export default function LoansAdmin() {
  const { hasAnyPermission, loading: permissionsLoading } = usePermissions();
  // Staff loans or Payroll (administrators hold every module)
  const canManage = !permissionsLoading && hasAnyPermission(['loans', 'payroll']);

  const [loans, setLoans] = useState<EmployeeLoan[]>([]);
  const [schedules, setSchedules] = useState<Record<string, LoanInstalment[]>>({});
  const [repayments, setRepayments] = useState<Record<string, LoanRepayment[]>>({});
  const [chains, setChains] = useState<Record<string, Chain>>({});
  const [forms, setForms] = useState<Record<string, LoanForm>>({});
  const [guarantors, setGuarantors] = useState<Record<string, LoanGuarantor>>({});
  const [witnesses, setWitnesses] = useState<Record<string, LoanWitness>>({});
  const [corrections, setCorrections] = useState<Record<string, FormValues>>({});
  const [affordability, setAffordability] = useState<Record<string, LoanAffordability>>({});
  const [affordabilityChecked, setAffordabilityChecked] = useState(false);
  // repayments can't start in a month whose payroll is already approved
  const [firstOpen, setFirstOpen] = useState(currentPeriod());
  const [myUserId, setMyUserId] = useState<string | null>(null);
  const [approverSignature, setApproverSignature] = useState<string | null>(null);
  const [settings, setSettings] = useState<LoanSettings>(DEFAULT_LOAN_SETTINGS);
  const [products, setProducts] = useState<LoanProduct[]>([]);
  const [loading, setLoading] = useState(true);
  // the figures are known once a load has worked; a refresh keeps the old ones
  const [loaded, setLoaded] = useState(false);
  const [tab, setTab] = useState<Tab>('requests');
  const [busyId, setBusyId] = useState<string | null>(null);

  const [approving, setApproving] = useState<EmployeeLoan | null>(null);
  const [approveStart, setApproveStart] = useState('');
  const [comment, setComment] = useState('');
  const [declining, setDeclining] = useState<EmployeeLoan | null>(null);
  const [declineTried, setDeclineTried] = useState(false);
  const [viewing, setViewing] = useState<EmployeeLoan | null>(null);
  const [creating, setCreating] = useState<NewLoanForm | null>(null);
  const [createTried, setCreateTried] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [all, s, p, open] = await Promise.all([loadAllLoans(), loadLoanSettings(), loadLoanProducts(), loadFirstOpenPeriod()]);
      setFirstOpen(open);
      setLoans(all);
      setSettings(s);
      setProducts(p);
      setChains(await loadApprovalChains('loan', all.filter((l) => l.status === 'requested').map((l) => l.id)).catch(() => ({})));
      const plans = await loadSchedules(all.filter((l) => ['approved', 'disbursed', 'repaying', 'completed'].includes(l.status)).map((l) => l.id));
      setSchedules(plans.schedules);
      setRepayments(plans.repayments);
      setLoaded(true);
      // every loan's form, requests included: the borrower, witness and guarantor sign from the request on (20261118600000)
      setForms(await loadLoanForms(all.filter((l) => !['rejected', 'cancelled'].includes(l.status)).map((l) => l.id)).catch(() => ({})));
      const liveIds = all.filter((l) => !['rejected', 'cancelled'].includes(l.status)).map((l) => l.id);
      const [g, w, c] = await Promise.all([
        loadGuarantors(liveIds).catch(() => ({})),
        loadWitnesses(liveIds).catch(() => ({})),
        loadFormValues(liveIds).catch(() => ({})),
      ]);
      setGuarantors(g);
      setWitnesses(w);
      setCorrections(c);
      // the repayment against net pay, for loans still to be decided or paid out
      setAffordability(
        await loadAffordability(all.filter((l) => ['requested', 'approved'].includes(l.status)).map((l) => l.id)).catch(() => ({}))
      );
      setMyUserId(await currentUserId().catch(() => null));
    } catch (error) {
      console.error('Error loading loans:', error);
      toast.error('Could not load loans');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const byTab = useMemo(() => {
    const out: Record<Exclude<Tab, 'settings'>, EmployeeLoan[]> = { requests: [], approved: [], active: [], closed: [] };
    for (const l of loans) out[TAB_OF[l.status]].push(l);
    return out;
  }, [loans]);

  const outstanding = byTab.active.reduce((s, l) => s + outstandingBalance(schedules[l.id] ?? [], repayments[l.id] ?? []), 0);
  const thisMonth = byTab.active.reduce((s, l) => s + ((schedules[l.id] ?? []).find((i) => i.period === currentPeriod())?.payment ?? 0), 0);

  const act = async (loan: EmployeeLoan, action: () => Promise<void>, done: string) => {
    setBusyId(loan.id);
    try {
      await action();
      toast.success(done);
      await load();
      return true;
    } catch (error) {
      console.error('Error saving loan:', error);
      toast.error(failure(error));
      return false;
    } finally {
      setBusyId(null);
    }
  };

  const openApprove = (loan: EmployeeLoan) => {
    setApproving(loan);
    setApproveStart(loan.start_period < firstOpen ? firstOpen : loan.start_period);
    setComment('');
    setAffordabilityChecked(false);
  };

  const confirmApprove = async () => {
    if (!approving) return;
    const loan = approving;
    const chain = chains[loan.id];
    if (!chain) return;
    let status = 'approved';
    const ok = await act(
      loan,
      async () => {
        // a flagged loan: the approver's confirmation that they checked affordability goes first
        if (affordability[loan.id]?.over_flag && !affordability[loan.id]?.checked_at) await confirmAffordability(loan.id);
        status = await approveLoan(loan.id, chain.request_id, { comment, startPeriod: approveStart });
      },
      `Approved ${loan.employee_name}'s loan`
    );
    if (ok) {
      setApproving(null);
      if (status === 'pending') toast('Your step is approved. It now goes to the next approver.');
      // the final approval: the approver's saved signature goes on the form's lender approval
      if (status === 'approved' && approverSignature) {
        try {
          await signAsApprover(loan.id, approverSignature);
          await load();
        } catch (error) {
          toast.error(`Approved, but your signature was not added to the form: ${failure(error)}`);
        }
      }
    }
  };

  const confirmDecline = async () => {
    setDeclineTried(true);
    if (!declining || !comment.trim()) return;
    const loan = declining;
    const chain = chains[loan.id];
    if (!chain) return;
    if (await act(loan, () => declineLoan(chain.request_id, comment), `Declined ${loan.employee_name}'s loan`)) setDeclining(null);
  };

  const cancel = async (loan: EmployeeLoan) => {
    const ok = await confirmDialog({
      title: 'Cancel this loan?',
      message: `${loan.employee_name}'s loan of ${formatKsh(loan.principal)} will be cancelled. It can't be undone.`,
      confirmLabel: 'Cancel loan',
      cancelLabel: 'Keep it',
      tone: 'danger',
    });
    if (ok) await act(loan, () => cancelLoan(loan.id), 'Loan cancelled');
  };

  const remove = async (loan: EmployeeLoan) => {
    const ok = await confirmDialog({
      title: 'Delete this cancelled loan?',
      message: `${loan.employee_name}'s cancelled loan of ${formatKsh(loan.principal)} is deleted with its form and approval. It can't be undone.`,
      confirmLabel: 'Delete',
      cancelLabel: 'Keep it',
      tone: 'danger',
    });
    if (ok) await act(loan, () => deleteCancelledLoan(loan.id), 'Loan deleted');
  };

  // ---- a new loan for an employee
  const newProduct = creating ? products.find((p) => p.id === creating.productId) ?? null : null;
  const fixedTerms = settings.term_rates.length > 0;
  const newTermRate = creating ? termRateFor(settings, Number(creating.months)) : null;
  const newRate = creating
    ? (newTermRate ?? (creating.rate.trim() === '' ? (newProduct?.annual_rate ?? settings.annual_rate) : Number(creating.rate)))
    : 0;
  const newMethod: InterestMethod = creating?.method || newProduct?.interest_method || settings.interest_method;
  const newPreview = creating ? scheduleTotals(loanSchedule(Number(creating.amount) || 0, newRate, Number(creating.months) || 0, newMethod, creating.startPeriod)) : null;
  const createProblem = !creating
    ? null
    : !creating.employeeNumber
      ? 'Choose the employee'
      : !(Number(creating.amount) > 0)
        ? 'Enter the amount'
        : !Number.isInteger(Number(creating.months)) || Number(creating.months) < 1 || Number(creating.months) > 120
          ? 'Repay over 1 to 120 months'
          : fixedTerms && newTermRate === null
            ? `Loans are for ${settings.term_rates.map((t) => t.months).join(' or ')} months`
          : creating.rate.trim() !== '' && !(Number(creating.rate) >= 0 && Number(creating.rate) <= 100)
            ? 'The rate must be between 0% and 100%'
            : null;
  const createWarning =
    creating && !createProblem && Number(creating.months) > maxMonthsFor(settings, newProduct)
      ? `Longer than the ${maxMonthsFor(settings, newProduct)} months staff may ask for.`
      : null;

  const confirmCreate = async () => {
    setCreateTried(true);
    if (!creating || createProblem) return;
    setBusyId('new');
    try {
      const status = await createLoan({
        employeeNumber: creating.employeeNumber,
        productId: creating.productId || null,
        amount: Number(creating.amount),
        months: Number(creating.months),
        startPeriod: creating.startPeriod,
        annualRate: creating.rate.trim() === '' ? null : Number(creating.rate),
        interestMethod: creating.method || null,
        reason: creating.reason,
        statedNetPay: creating.netPay.trim() === '' ? null : Number(creating.netPay),
        affordabilityCheckedBy: settings.affordability_flag_percent && creating.affordable ? myUserId : null,
      });
      toast.success(
        status === 'approved'
          ? 'Loan set up and approved. Finance is told to pay it.'
          : 'Loan set up. It goes through the loan approvals before it can be paid.'
      );
      setCreating(null);
      await load();
    } catch (error) {
      toast.error(failure(error));
    } finally {
      setBusyId(null);
    }
  };

  const list = tab === 'settings' ? [] : byTab[tab];
  const viewingSchedule = viewing ? schedules[viewing.id] : undefined;

  return (
    <div className="p-4 sm:p-6 space-y-4">
      <PageHeader
        title="Loans"
        subtitle="Staff loans with interest: approve requests, record payouts and follow repayments through payroll."
        actions={
          canManage ? (
            <Button
              icon={<Plus className="w-4 h-4" />}
              onClick={() => {
                setCreateTried(false);
                setCreating({
                  employeeNumber: '',
                  productId: '',
                  amount: '',
                  months: String(fixedTerms ? settings.term_rates[settings.term_rates.length - 1].months : Math.min(12, settings.max_months)),
                  startPeriod: addMonths(currentPeriod(), 1) < firstOpen ? firstOpen : addMonths(currentPeriod(), 1),
                  rate: '',
                  method: '',
                  reason: '',
                  netPay: '',
                  affordable: false,
                });
              }}
            >
              New loan
            </Button>
          ) : undefined
        }
      />

      <div className="grid gap-3 sm:grid-cols-3">
        <StatCard label="Waiting for approval" value={figureOnceLoaded(loaded, String(byTab.requests.length))} icon={<Hourglass className="w-4 h-4" />} tint="orange" />
        <StatCard label="Owed on active loans" value={figureOnceLoaded(loaded, formatKsh(outstanding))} icon={<Wallet className="w-4 h-4" />} />
        <StatCard label={`Due in ${periodLabel(currentPeriod())}`} value={figureOnceLoaded(loaded, formatKsh(thisMonth))} icon={<CalendarClock className="w-4 h-4" />} tint="info" />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <TabBar
          variant="pill"
          items={[
            { id: 'requests', label: labelWithCount(loaded, 'Requests', byTab.requests.length) },
            { id: 'approved', label: labelWithCount(loaded, 'To pay out', byTab.approved.length) },
            { id: 'active', label: labelWithCount(loaded, 'Repaying', byTab.active.length) },
            { id: 'closed', label: labelWithCount(loaded, 'Closed', byTab.closed.length) },
            { id: 'settings', label: 'Settings' },
          ]}
          activeId={tab}
          onChange={(id) => setTab(id as Tab)}
        />
        <div className="flex items-center gap-2">
          <Button variant="secondary" onClick={() => void load()} disabled={loading} icon={<RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />}>
            Refresh
          </Button>
        </div>
      </div>

      {tab === 'settings' ? (
        <>
          <LoanSettingsCard canEdit={canManage} className="mb-4" />
          <LoanFormSettingsCard canEdit={canManage} />
        </>
      ) : loading && loans.length === 0 ? (
        <Card>
          <LoaderBlock label="Loading loans" compact />
        </Card>
      ) : list.length === 0 ? (
        <Card>
          <EmptyState
            icon={<HandCoins className="w-5 h-5" />}
            title={tab === 'requests' ? 'Nothing waiting for approval' : tab === 'approved' ? 'Nothing to pay out' : tab === 'active' ? 'No loans being repaid' : 'No closed loans'}
            description={tab === 'requests' ? 'Loan requests from staff show here.' : undefined}
          />
        </Card>
      ) : (
        <ul className="grid gap-3 xl:grid-cols-2">
          {list.map((loan) => {
            const busy = busyId === loan.id;
            return (
              <li key={loan.id} data-testid={`loan-${loan.id}`}>
                <Card className="h-full flex flex-col">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-[13.5px] font-bold text-ink break-words">{loan.employee_name}</div>
                      <div className="text-[11.5px] text-muted-foreground">
                        {loan.employee_number} · {loan.product_name || 'Staff loan'} · asked {dateText(loan.created_at)}
                      </div>
                      {loan.repeat_of_loan_id && (
                        <span className="inline-block mt-1 px-2 py-0.5 rounded-full bg-brand/10 text-[11px] font-semibold text-ink" data-testid={`repeat-badge-${loan.id}`}>
                          {Number(loan.settled_amount) > 0 ? 'Top-up' : 'Repeat loan'}
                        </span>
                      )}
                      {loan.decision_source === 'bloom_loan' && (
                        <span className="inline-block mt-1 ml-1 px-2 py-0.5 rounded-full bg-secondary text-[11px] font-semibold text-ink" data-testid={`bloom-badge-${loan.id}`}>
                          Bloom Loan
                        </span>
                      )}
                    </div>
                    <div className="text-right">
                      <div className="text-[15px] font-bold text-ink">{formatKsh(loan.principal)}</div>
                      <div className="text-[11px] text-muted-foreground">
                        {loan.months} months · {loan.annual_rate}% {interestMethodLabel(loan.interest_method).toLowerCase()}
                      </div>
                    </div>
                  </div>

                  {loan.reason && <p className="mt-2 text-[12px] text-ink break-words">“{loan.reason}”</p>}
                  {affordability[loan.id] && <AffordabilityLine a={affordability[loan.id]} />}

                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <LoanStatusPill status={loan.status} />
                    {loan.monthly_instalment !== null && !['rejected', 'cancelled'].includes(loan.status) && (
                      <span className="text-[11.5px] text-muted-foreground">
                        {formatKsh(loan.monthly_instalment)} a month from {periodLabel(loan.start_period)} · {formatKsh(loan.total_interest ?? 0)} interest
                        {loan.interest_method === 'upfront' || Number(loan.settled_amount) > 0 ? ` · pays out ${formatKsh(loanPaidOut(loan))}` : ''}
                      </span>
                    )}
                  </div>
                  {loan.repeat_of_loan_id && <RepeatLine loan={loan} previous={loans.find((o) => o.id === loan.repeat_of_loan_id)} />}

                  {loan.status === 'requested' && chains[loan.id] && (
                    <div className="mt-2">
                      <ApprovalChain chain={chains[loan.id]} compact />
                    </div>
                  )}
                  {loan.decision_source === 'bloom_loan' && <BloomLine loan={loan} />}

                  {loan.decided_by_email && tab !== 'requests' && (
                    <p className="mt-1 text-[11px] text-muted-foreground">
                      {loan.status === 'rejected' ? 'Declined' : 'Approved'} by {loan.decided_by_email} {dateText(loan.decided_at)}
                      {loan.decision_comment ? `: ${loan.decision_comment}` : ''}
                    </p>
                  )}
                  {loan.disbursed_at && (
                    <p className="mt-1 text-[11px] text-muted-foreground">
                      Paid out {dateText(loan.disbursed_at)}
                      {loan.disbursed_by_email ? ` · marked by ${loan.disbursed_by_email}` : ''}
                    </p>
                  )}

                  {loan.settled_by_loan_id ? (
                    <p className="mt-2 mb-0 text-[12px] text-muted-foreground" data-testid={`settled-${loan.id}`}>
                      Settled {dateText(loan.settled_at ?? null)} by a top-up: its balance came off the new loan's payout, and payroll stopped its deductions.
                    </p>
                  ) : (
                    ['disbursed', 'repaying', 'completed'].includes(loan.status) && (
                      <div className="mt-3">
                        <LoanBalance schedule={schedules[loan.id] ?? []} repayments={repayments[loan.id] ?? []} />
                      </div>
                    )
                  )}

                  <div className="mt-auto pt-3 flex flex-wrap gap-2">
                    {!['rejected', 'cancelled'].includes(loan.status) && (
                      <Button variant="ghost" onClick={() => setViewing(loan)}>
                        Schedule
                      </Button>
                    )}
                    {loan.status === 'requested' && (chains[loan.id]?.can_approve || chains[loan.id]?.can_reject) && (
                      <>
                        {chains[loan.id]?.can_approve && (
                          <Button onClick={() => openApprove(loan)} disabled={busy} icon={<Check className="w-3.5 h-3.5" />}>
                            Approve
                          </Button>
                        )}
                        <Button
                          variant="secondary"
                          onClick={() => {
                            setDeclining(loan);
                            setComment('');
                            setDeclineTried(false);
                          }}
                          disabled={busy}
                          icon={<X className="w-3.5 h-3.5" />}
                        >
                          Decline
                        </Button>
                      </>
                    )}
                    {canManage && loan.status === 'approved' && loan.decision_source !== 'bloom_loan' && !formHoldsPayout(forms[loan.id]) && <RecordPaymentLink />}
                    {canManage && ['requested', 'approved'].includes(loan.status) && (
                      <Button variant="ghost" onClick={() => void cancel(loan)} disabled={busy} icon={<Ban className="w-3.5 h-3.5" />}>
                        Cancel
                      </Button>
                    )}
                    {canManage && loan.status === 'cancelled' && (
                      <Button variant="ghost" onClick={() => void remove(loan)} disabled={busy} icon={<Trash2 className="w-3.5 h-3.5" />}>
                        Delete
                      </Button>
                    )}
                  </div>
                  <LoanFormPanel
                    loan={loan}
                    form={forms[loan.id]}
                    mode="hr"
                    schedule={schedules[loan.id]}
                    renewal={
                      !!loan.repeat_of_loan_id ||
                      loans.some(
                        (o) => o.id !== loan.id && o.employee_number === loan.employee_number && o.created_at < loan.created_at && ['disbursed', 'repaying', 'completed'].includes(o.status)
                      )
                    }
                    myUserId={myUserId}
                    guarantor={guarantors[loan.id]}
                    witness={witnesses[loan.id]}
                    corrections={corrections[loan.id]}
                    onChanged={load}
                  />
                </Card>
              </li>
            );
          })}
        </ul>
      )}

      <Modal open={!!approving} onClose={() => setApproving(null)} title="Approve loan" size="md">
        {approving && (
          <>
            <p className="text-[12.5px] text-ink mb-3">
              Approve {approving.employee_name}'s loan of {formatKsh(approving.principal)} over {approving.months} months? It is charged the current rate for
              {approving.product_name ? ` ${approving.product_name}` : ' staff loans'} (
              {(() => {
                const p = products.find((x) => x.id === approving.product_id);
                return rateText(termRateFor(settings, approving.months) ?? p?.annual_rate ?? settings.annual_rate, p?.interest_method ?? settings.interest_method);
              })()}
              ).
            </p>
            {approving.repeat_of_loan_id && (
              <div className="mb-3 p-2 rounded-tile bg-secondary">
                <RepeatLine loan={approving} previous={loans.find((o) => o.id === approving.repeat_of_loan_id)} />
                <p className="mt-1 mb-0 text-[11.5px] text-muted-foreground">
                  A repeat loan needs one approval (the last step of your loan approvals). The balance still owed is worked out again as you approve, and the earlier
                  loan is closed: payroll stops its deductions.
                </p>
              </div>
            )}
            {affordability[approving.id] && (
              <div className="mb-3">
                <AffordabilityLine a={affordability[approving.id]} />
                {affordability[approving.id].over_flag && !affordability[approving.id].checked_at && (
                  <label className="mt-2 flex items-start gap-2 text-[12.5px] text-ink">
                    <input type="checkbox" className="mt-0.5 accent-brand" checked={affordabilityChecked} onChange={(e) => setAffordabilityChecked(e.target.checked)} />
                    I’ve checked this employee can afford the repayment
                  </label>
                )}
              </div>
            )}
            <label htmlFor="approve-start" className="block text-[12px] font-semibold text-ink mb-1">
              First repayment from
            </label>
            <select id="approve-start" value={approveStart} onChange={(e) => setApproveStart(e.target.value)} className={inputClass}>
              {[...new Set([approveStart, ...startChoices(firstOpen)])].map((p) => (
                <option key={p} value={p}>
                  {periodLabel(p)} pay
                </option>
              ))}
            </select>
            <label htmlFor="approve-comment" className="block text-[12px] font-semibold text-ink mt-3 mb-1">
              Note to the employee (optional)
            </label>
            <textarea id="approve-comment" rows={2} value={comment} onChange={(e) => setComment(e.target.value)} className={inputClass} />
            <div className="mt-3">
              <div className="text-[12px] font-semibold text-ink mb-1">Your signature on the loan form</div>
              <p className="mt-0 mb-2 text-[11.5px] text-muted-foreground">
                When yours is the final approval, your saved signature, name and job title go on the form's lender approval.
              </p>
              <MySignature bare onChange={setApproverSignature} />
            </div>
            <div className="mt-4 flex flex-wrap justify-end gap-2">
              <Button variant="secondary" onClick={() => setApproving(null)}>
                Cancel
              </Button>
              <Button
                onClick={() => void confirmApprove()}
                disabled={busyId === approving.id || (!!affordability[approving.id]?.over_flag && !affordability[approving.id]?.checked_at && !affordabilityChecked)}
              >
                Approve
              </Button>
            </div>
          </>
        )}
      </Modal>

      <Modal open={!!declining} onClose={() => setDeclining(null)} title="Decline loan" size="md">
        {declining && (
          <>
            <p className="text-[12.5px] text-ink mb-3">
              Decline {declining.employee_name}'s request for {formatKsh(declining.principal)}? They will see the reason.
            </p>
            <label htmlFor="decline-reason" className="block text-[12px] font-semibold text-ink mb-1">
              Reason
            </label>
            <textarea
              id="decline-reason"
              rows={3}
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              className={inputClass}
              placeholder="For example: a loan is still being repaid"
            />
            {declineTried && !comment.trim() && (
              <p className="mt-1 text-[11.5px] text-status-danger" role="alert">
                Give a reason so they know why.
              </p>
            )}
            <div className="mt-4 flex flex-wrap justify-end gap-2">
              <Button variant="secondary" onClick={() => setDeclining(null)}>
                Cancel
              </Button>
              <Button onClick={() => void confirmDecline()} disabled={busyId === declining.id}>
                Decline
              </Button>
            </div>
          </>
        )}
      </Modal>

      <Modal open={!!viewing} onClose={() => setViewing(null)} title={viewing ? `${viewing.employee_name}: ${formatKsh(viewing.principal)} loan` : 'Loan'} size="3xl">
        {viewing && (
          <>
            <p className="text-[12px] text-muted-foreground mb-3">
              {viewing.months} months at {rateText(viewing.annual_rate, viewing.interest_method)}, {interestMethodLabel(viewing.interest_method).toLowerCase()}, from {periodLabel(viewing.start_period)}.
              {viewing.interest_method === 'upfront' && viewing.total_interest !== null
                ? ` ${formatKsh(loanPaidOut(viewing))} is paid out and ${formatKsh(viewing.principal)} repaid.`
                : ''}
              {['requested', 'approved'].includes(viewing.status) ? ' The schedule may still change until the loan is paid out.' : ''}
            </p>
            <LoanSchedule
              schedule={viewingSchedule ?? loanSchedule(viewing.principal, viewing.annual_rate, viewing.months, viewing.interest_method, viewing.start_period)}
              repayments={repayments[viewing.id] ?? []}
            />
          </>
        )}
      </Modal>

      <Modal open={!!creating} onClose={() => setCreating(null)} title="New loan" size="lg">
        {creating && (
          <>
            <p className="text-[12px] text-muted-foreground mb-3">Set up a loan for an employee. It is approved straight away when you are its only approver; otherwise it goes through the loan approvals first.</p>
            <div className="space-y-3">
              <div>
                <label className="block text-[12px] font-semibold text-ink mb-1">Employee</label>
                <EmployeePicker includeFormer value={creating.employeeNumber} onChange={(emp) => setCreating({ ...creating, employeeNumber: emp?.employeeNumber ?? '' })} />
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="block">
                  <span className="block text-[12px] font-semibold text-ink mb-1">Type of loan</span>
                  <select className={inputClass} value={creating.productId} onChange={(e) => setCreating({ ...creating, productId: e.target.value })}>
                    <option value="">Staff loan</option>
                    {products
                      .filter((p) => p.active || p.id === creating.productId)
                      .map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                  </select>
                </label>
                <label className="block">
                  <span className="block text-[12px] font-semibold text-ink mb-1">Amount (KSh)</span>
                  <input className={inputClass} type="number" min={1} value={creating.amount} onChange={(e) => setCreating({ ...creating, amount: e.target.value })} />
                </label>
                <label className="block">
                  <span className="block text-[12px] font-semibold text-ink mb-1">Repay over (months)</span>
                  {fixedTerms ? (
                    <select className={inputClass} value={creating.months} onChange={(e) => setCreating({ ...creating, months: e.target.value })}>
                      {settings.term_rates.map((t) => (
                        <option key={t.months} value={t.months}>
                          {t.months} months at {rateText(t.rate, settings.interest_method)}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input className={inputClass} type="number" min={1} max={120} value={creating.months} onChange={(e) => setCreating({ ...creating, months: e.target.value })} />
                  )}
                </label>
                <label className="block">
                  <span className="block text-[12px] font-semibold text-ink mb-1">First repayment from</span>
                  <select className={inputClass} value={creating.startPeriod} onChange={(e) => setCreating({ ...creating, startPeriod: e.target.value })}>
                    {startChoices(firstOpen).map((p) => (
                      <option key={p} value={p}>
                        {periodLabel(p)} pay
                      </option>
                    ))}
                  </select>
                </label>
                <label className="block">
                  <span className="block text-[12px] font-semibold text-ink mb-1">{rateFieldLabel(newMethod)}</span>
                  <input
                    className={inputClass}
                    type="number"
                    min={0}
                    max={100}
                    step="0.1"
                    value={fixedTerms ? String(newTermRate ?? '') : creating.rate}
                    disabled={fixedTerms}
                    title={fixedTerms ? 'Set by the term (Loans > Settings > Fixed terms)' : undefined}
                    placeholder={`${newProduct?.annual_rate ?? settings.annual_rate} (the usual rate)`}
                    onChange={(e) => setCreating({ ...creating, rate: e.target.value })}
                  />
                </label>
                <label className="block">
                  <span className="block text-[12px] font-semibold text-ink mb-1">How interest is charged</span>
                  <select className={inputClass} value={newMethod} onChange={(e) => setCreating({ ...creating, method: e.target.value as InterestMethod })}>
                    {INTEREST_METHODS.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.label}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <label className="block">
                <span className="block text-[12px] font-semibold text-ink mb-1">What it is for (optional)</span>
                <input className={inputClass} value={creating.reason} onChange={(e) => setCreating({ ...creating, reason: e.target.value })} />
              </label>
              {settings.affordability_flag_percent ? (
                <label className="flex items-start gap-2 text-[12.5px] text-ink">
                  <input
                    type="checkbox"
                    className="mt-0.5 accent-brand"
                    checked={creating.affordable}
                    onChange={(e) => setCreating({ ...creating, affordable: e.target.checked })}
                  />
                  I’ve checked they can afford it (needed when the repayment is over {settings.affordability_flag_percent}% of their net pay, or their net
                  pay isn’t known)
                </label>
              ) : null}
              {settings.min_take_home_divisor || settings.affordability_flag_percent ? (
                <label className="block">
                  <span className="block text-[12px] font-semibold text-ink mb-1">Their current net monthly pay (KSh), if their latest payslip is out of date</span>
                  <input
                    className={inputClass}
                    type="number"
                    min={0}
                    value={creating.netPay}
                    onChange={(e) => setCreating({ ...creating, netPay: e.target.value })}
                  />
                  <span className="block mt-1 text-[11px] text-muted-foreground">
                    The repayment must leave them at least their basic salary ÷ {settings.min_take_home_divisor} take-home: checked on approval.
                  </span>
                </label>
              ) : null}
              {newPreview && newPreview.totalRepayable > 0 && (
                <p className="m-0 p-3 rounded-tile bg-secondary text-[12.5px] text-ink" data-testid="new-loan-preview">
                  {formatKsh(newPreview.instalment)} a month · {formatKsh(newPreview.totalInterest)} interest · {formatKsh(newPreview.totalRepayable)} in all
                  {newMethod === 'upfront' ? ` · ${formatKsh(newPreview.paidOut)} paid out` : ''}
                </p>
              )}
              {createWarning && <p className="m-0 text-[11.5px] text-orange-text-alt">{createWarning}</p>}
              {createTried && createProblem && (
                <p className="m-0 text-[11.5px] text-status-danger" role="alert">
                  {createProblem}
                </p>
              )}
            </div>
            <div className="mt-4 flex flex-wrap justify-end gap-2">
              <Button variant="secondary" onClick={() => setCreating(null)}>
                Cancel
              </Button>
              <Button onClick={() => void confirmCreate()} disabled={busyId === 'new'}>
                Set up loan
              </Button>
            </div>
          </>
        )}
      </Modal>
    </div>
  );
}
