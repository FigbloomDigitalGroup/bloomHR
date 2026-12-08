import { useCallback, useEffect, useState } from 'react';
import { Link, Navigate, useParams, useSearchParams } from 'react-router-dom';
import { Card, PageHeader, SearchInput, StatusPill, TableScroll } from '../UI';
import type { StatusTone } from '../UI';
import FigbloomLoader from '../UI/FigbloomLoader';
import {
  FEEDBACK_LABELS, FEEDBACK_STATUSES, PRIORITY_LABELS, STATUS_LABELS, SUPPORT_VIEWS, listTickets, supportHome, viewsFor, ticketPath,
  type FeedbackStatus, type TicketPriority, type TicketRow,
} from '../../lib/platformSupport';
import { errorText, useSupportAccess } from './useSupport';

// One Figbloom Support queue, by concern (SUPPORT_VIEWS): Technical problems, General enquiries, Account and billing,
// and the Support admin's Feedback inbox. Helpdesk decides what each person sees in it (Technical: only the problems
// assigned to them). ?tenantId= narrows it to one customer company (the company page's Support card links here).

const PRIORITY_TONES: Record<TicketPriority, StatusTone> = { URGENT: 'danger', HIGH: 'warning', NORMAL: 'info', LOW: 'neutral' };
const ASSIGNEE = [
  { id: '', label: 'Anyone' },
  { id: 'me', label: 'Assigned to me' },
  { id: 'none', label: 'Unassigned' },
];

const day = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString('en-KE', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—';

export default function SupportQueuePage() {
  const { view: viewId } = useParams();
  const view = SUPPORT_VIEWS.find((v) => v.id === viewId);
  const access = useSupportAccess();
  const [params, setParams] = useSearchParams();
  const tenantId = params.get('tenantId') ?? '';
  const [assignee, setAssignee] = useState('');
  const [overdue, setOverdue] = useState(false);
  const [showDone, setShowDone] = useState(false);
  const [feedbackStatus, setFeedbackStatus] = useState<FeedbackStatus | ''>('NEW');
  const [search, setSearch] = useState('');
  const [rows, setRows] = useState<TicketRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const feedback = view?.kind === 'FEEDBACK';
  const load = useCallback(async () => {
    if (!view) return;
    setRows(null);
    setError(null);
    try {
      setRows(
        await listTickets({
          kind: view.kind,
          status: feedback || showDone ? undefined : 'ACTIVE',
          assignee: view.mine ? 'me' : feedback ? undefined : assignee || undefined,
          overdue: !feedback && overdue,
          feedbackStatus: feedback ? feedbackStatus || undefined : undefined,
          q: search,
          tenantId: tenantId || undefined,
        })
      );
    } catch (err) {
      setRows([]);
      setError(errorText(err));
    }
  }, [view, feedback, showDone, assignee, overdue, feedbackStatus, search, tenantId]);

  useEffect(() => {
    if (access && !access.error) {
      const t = setTimeout(() => void load(), search ? 300 : 0);
      return () => clearTimeout(t);
    }
  }, [access, load, search]);

  if (access === undefined) return <FigbloomLoader />;
  if (!view) return <Navigate to={supportHome(access.role)} replace />;
  if (access.error) {
    return (
      <div className="space-y-4">
        <PageHeader title="Figbloom Support" />
        <Card><p className="text-sm text-muted-foreground">{access.error}</p></Card>
      </div>
    );
  }
  if (!viewsFor(access.role).includes(view)) return <Navigate to={supportHome(access.role)} replace />;

  const select = 'h-9 rounded-lg border border-border bg-white px-2 text-sm';
  return (
    <div className="space-y-4">
      <PageHeader
        title={view.label}
        subtitle={feedback ? 'Ideas and suggestions from customers. Read each one; no reply is promised.' : 'Figbloom Support'}
      />
      {tenantId && (
        <p className="text-sm text-muted-foreground">
          One company only (<span className="font-mono text-xs">{tenantId}</span>).{' '}
          <button type="button" className="text-brand underline" onClick={() => setParams({})}>Show every company</button>
        </p>
      )}
      <Card>
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <div className="min-w-[200px] flex-1">
            <SearchInput value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search subject, customer or HD-12" aria-label="Search" />
          </div>
          {feedback ? (
            <select aria-label="Feedback status" className={select} value={feedbackStatus} onChange={(e) => setFeedbackStatus(e.target.value as FeedbackStatus | '')}>
              <option value="">Any status</option>
              {FEEDBACK_STATUSES.map((s) => <option key={s} value={s}>{FEEDBACK_LABELS[s]}</option>)}
            </select>
          ) : (
            <>
              {!view.mine && <select aria-label="Assigned to" className={select} value={assignee} onChange={(e) => setAssignee(e.target.value)}>
                {ASSIGNEE.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}
              </select>}
              <label className="flex items-center gap-1.5 text-sm">
                <input type="checkbox" checked={overdue} onChange={(e) => setOverdue(e.target.checked)} /> Overdue
              </label>
              <label className="flex items-center gap-1.5 text-sm">
                <input type="checkbox" checked={showDone} onChange={(e) => setShowDone(e.target.checked)} /> Include resolved
              </label>
            </>
          )}
        </div>
        {error && <p role="alert" className="mb-2 text-sm text-status-danger">{error}</p>}
        {rows === null ? (
          <FigbloomLoader />
        ) : rows.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">Nothing here.</p>
        ) : (
          <TableScroll>
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-muted-foreground">
                  <th className="py-2 pr-3">Ticket</th>
                  <th className="py-2 pr-3">Subject</th>
                  <th className="py-2 pr-3">Customer</th>
                  <th className="py-2 pr-3">Status</th>
                  {!feedback && <th className="py-2 pr-3">Priority</th>}
                  {!feedback && <th className="py-2 pr-3">Assigned to</th>}
                  <th className="py-2 pr-3">{feedback ? 'Sent' : 'Due'}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((t) => (
                  <tr key={t.number} className="border-t border-border">
                    <td className="py-2 pr-3 font-mono text-xs"><Link className="text-brand underline" to={ticketPath(t.number)}>{t.ref}</Link></td>
                    <td className="py-2 pr-3">
                      <Link to={ticketPath(t.number)} className="hover:underline">{t.subject}</Link>
                      {t.escalated && <span className="ml-2"><StatusPill label="Escalated" tone="purple" /></span>}
                    </td>
                    <td className="py-2 pr-3">{t.requester}</td>
                    <td className="py-2 pr-3">
                      {feedback ? FEEDBACK_LABELS[t.feedbackStatus ?? 'NEW'] : STATUS_LABELS[t.status]}
                      {t.overdue && <span className="ml-2"><StatusPill label="Overdue" tone="danger" /></span>}
                    </td>
                    {!feedback && <td className="py-2 pr-3"><StatusPill label={PRIORITY_LABELS[t.priority]} tone={PRIORITY_TONES[t.priority]} /></td>}
                    {!feedback && <td className="py-2 pr-3">{t.assignee ?? 'Nobody'}</td>}
                    <td className="py-2 pr-3 text-xs">{day(feedback ? t.createdAt : t.resolutionDueAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScroll>
        )}
      </Card>
    </div>
  );
}
