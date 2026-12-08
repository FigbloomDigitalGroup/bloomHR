import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import toast from 'react-hot-toast';
import { Button, Card, PageHeader, StatusPill } from '../UI';
import FigbloomLoader from '../UI/FigbloomLoader';
import {
  FEEDBACK_LABELS, FEEDBACK_STATUSES, PRIORITIES, PRIORITY_LABELS, ROLE_LABELS, STATUSES, STATUS_LABELS,
  addMessage, changeTicket, getTicket, ticketActions, viewsFor,
  type FeedbackStatus, type TicketDetail, type TicketPriority, type TicketStatus,
} from '../../lib/platformSupport';
import { errorText, useSupportAccess } from './useSupport';

// One Figbloom Support ticket (/support/tickets/:number, Helpdesk's STAFF_TICKET_URL): the conversation with internal
// notes, a public reply (emailed to the customer) or a note, and status, priority, who works it (handing a problem to
// a Technical member escalates it) and, for feedback, its feedback status. Helpdesk decides who may do what; it refuses
// with a message shown here.

const when = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString('en-KE', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';

export default function SupportTicketPage() {
  const { number: raw } = useParams();
  const number = /^[1-9][0-9]{0,9}$/.test(raw ?? '') ? Number(raw) : null;
  const [detail, setDetail] = useState<TicketDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const access = useSupportAccess();

  const load = useCallback(async () => {
    if (number === null) return;
    try {
      setDetail(await getTicket(number));
      setError(null);
    } catch (err) {
      setError(errorText(err));
    }
  }, [number]);
  useEffect(() => void load(), [load]);

  const act = async (work: () => Promise<TicketDetail>, done: string) => {
    setBusy(true);
    try {
      setDetail(await work());
      toast.success(done);
      return true;
    } catch (err) {
      toast.error(errorText(err));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const send = async (kind: 'REPLY' | 'NOTE') => {
    if (number === null || !text.trim()) return;
    if (await act(() => addMessage(number, kind, text), kind === 'REPLY' ? 'Reply sent' : 'Note added')) setText('');
  };
  const change = (c: Parameters<typeof changeTicket>[1], done: string) => number !== null && void act(() => changeTicket(number, c), done);

  if (number === null) return <Card><p className="text-sm">That is not a ticket number.</p></Card>;
  if (error && !detail) {
    return (
      <div className="space-y-4">
        <PageHeader title="Figbloom Support" />
        <Card><p role="alert" className="text-sm text-muted-foreground">{error}</p></Card>
      </div>
    );
  }
  if (!detail || access === undefined) return <FigbloomLoader />;

  const t = detail.ticket;
  const feedback = t.kind === 'FEEDBACK';
  const can = ticketActions(access.role);
  const view = viewsFor(access.role).find((v) => v.kind === t.kind);
  // who it can go to: agents and admins; Technical members only for problems (that escalates it); nobody for feedback
  const assignable = detail.team.filter((m) => m.email && (t.kind === 'PROBLEM' || m.role !== 'TECHNICAL'));
  const select = 'h-9 w-full rounded-lg border border-border bg-white px-2 text-sm';

  return (
    <div className="space-y-4">
      <PageHeader
        title={`${t.ref} ${t.subject}`}
        subtitle={view ? <Link to={view.path} className="text-brand underline">{view.label}</Link> : undefined}
      />
      <div className="grid gap-4 lg:grid-cols-[1fr_280px]">
        <div className="space-y-4">
          <Card>
            <p className="mb-1 text-xs text-muted-foreground">{t.requester.name}{t.requester.email ? ` (${t.requester.email})` : ''}, {when(t.createdAt)}</p>
            <p className="whitespace-pre-wrap text-sm">{t.description}</p>
          </Card>
          {t.messages.map((m, i) => (
            <Card key={i} className={m.kind === 'NOTE' ? 'bg-orange-tint-alt' : ''}>
              <p className="mb-1 text-xs text-muted-foreground">
                {m.kind === 'NOTE' ? 'Internal note' : m.fromCustomer ? 'Customer' : 'Reply'} by {m.author ?? 'someone'}, {when(m.createdAt)}
              </p>
              <p className="whitespace-pre-wrap text-sm">{m.body}</p>
            </Card>
          ))}
          {can.reply && <Card>
            <label htmlFor="support-message" className="mb-1 block text-sm font-medium">Reply or note</label>
            <textarea id="support-message" value={text} onChange={(e) => setText(e.target.value)} maxLength={10000} rows={5}
              className="w-full rounded-lg border border-border p-2 text-sm" />
            <div className="mt-2 flex flex-wrap justify-end gap-2">
              <Button variant="secondary" disabled={busy || !text.trim()} onClick={() => void send('NOTE')}>Add internal note</Button>
              {!feedback && <Button disabled={busy || !text.trim()} onClick={() => void send('REPLY')}>Send reply to customer</Button>}
            </div>
          </Card>}
        </div>

        <div className="space-y-4">
          <Card>
            <div className="space-y-3 text-sm">
              {t.overdue && <StatusPill label="Overdue" tone="danger" />}
              {feedback ? (
                <label className="block">
                  <span className="mb-1 block text-xs text-muted-foreground">Feedback status</span>
                  <select className={select} disabled={busy || !can.feedback} value={t.feedbackStatus ?? 'NEW'}
                    onChange={(e) => change({ feedbackStatus: e.target.value as FeedbackStatus }, 'Feedback status changed')}>
                    {FEEDBACK_STATUSES.map((s) => <option key={s} value={s}>{FEEDBACK_LABELS[s]}</option>)}
                  </select>
                </label>
              ) : (
                <>
                  <label className="block">
                    <span className="mb-1 block text-xs text-muted-foreground">Status</span>
                    <select className={select} disabled={busy || !can.status} value={t.status}
                      onChange={(e) => change({ status: e.target.value as TicketStatus }, 'Status changed')}>
                      {STATUSES.map((s) => <option key={s} value={s}>{STATUS_LABELS[s]}</option>)}
                    </select>
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-xs text-muted-foreground">Priority</span>
                    <select className={select} disabled={busy || !can.priority} value={t.priority}
                      onChange={(e) => change({ priority: e.target.value as TicketPriority }, 'Priority changed')}>
                      {PRIORITIES.map((p) => <option key={p} value={p}>{PRIORITY_LABELS[p]}</option>)}
                    </select>
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-xs text-muted-foreground">
                      Assigned to{t.kind === 'PROBLEM' ? ' (a Technical member escalates it)' : ''}
                    </span>
                    {can.assign && assignable.length ? (
                      <select className={select} disabled={busy} value=""
                        onChange={(e) => change({ assigneeEmail: e.target.value === '-' ? null : e.target.value }, 'Assignment changed')}>
                        <option value="">{t.assignee?.name ?? 'Nobody'}</option>
                        <option value="-">Nobody</option>
                        {assignable.map((m) => <option key={m.email} value={m.email}>{m.name} ({ROLE_LABELS[m.role]})</option>)}
                      </select>
                    ) : (
                      <span className="flex items-center justify-between gap-2">
                        <span>{t.assignee?.name ?? 'Nobody'}</span>
                        {can.handBack && t.assignee && (
                          <Button variant="secondary" disabled={busy} onClick={() => change({ assigneeEmail: null }, 'Handed back to support')}>Hand back</Button>
                        )}
                      </span>
                    )}
                  </label>
                </>
              )}
            </div>
          </Card>
          <Card>
            <dl className="space-y-1 text-xs">
              {!feedback && <div><dt className="inline text-muted-foreground">First reply due: </dt><dd className="inline">{when(t.firstResponseDueAt)}</dd></div>}
              {!feedback && <div><dt className="inline text-muted-foreground">Resolution due: </dt><dd className="inline">{when(t.resolutionDueAt)}</dd></div>}
              {t.escalatedAt && <div><dt className="inline text-muted-foreground">Escalated: </dt><dd className="inline">{when(t.escalatedAt)}</dd></div>}
              {t.sourceProduct && <div><dt className="inline text-muted-foreground">From: </dt><dd className="inline">{t.sourceProduct}</dd></div>}
              {t.customerTenantId && (
                <div><dt className="inline text-muted-foreground">Company: </dt><dd className="inline font-mono">{t.customerTenantId}</dd></div>
              )}
              {t.sourcePage && <div className="break-all"><dt className="inline text-muted-foreground">Page: </dt><dd className="inline">{t.sourcePage}</dd></div>}
            </dl>
          </Card>
          {t.history.length > 0 && (
            <Card>
              <p className="mb-1 text-xs font-medium">History</p>
              <ul className="space-y-1 text-xs text-muted-foreground">
                {t.history.map((h, i) => (
                  <li key={i}>{h.by ?? 'Someone'} changed {h.field} from {h.from ?? '—'} to {h.to ?? '—'}, {when(h.at)}</li>
                ))}
              </ul>
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}
