import { useCallback, useEffect, useState } from 'react';
import { Navigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import { Button, Card, PageHeader, TableScroll } from '../UI';
import FigbloomLoader from '../UI/FigbloomLoader';
import {
  PRIORITY_LABELS, ROLE_LABELS, SUPPORT_ROLES, supportHome, getSla, getTeam, setSla, setTeam, supportDuration,
  type SlaRow, type SupportRole, type TeamMember,
} from '../../lib/platformSupport';
import { errorText, useSupportAccess } from './useSupport';

// The Support admin's settings: who is on Figbloom Support (Support admin, Support agent, Technical) and the SLA times
// per priority, in support-hours minutes (08:00-18:00 EAT, Monday to Saturday; a day is 10 support hours). Helpdesk
// lets only its Support admin read or change these; the console also needs an owner or admin to change them.

export default function SupportSettingsPage() {
  const access = useSupportAccess();
  const [team, setTeamRows] = useState<TeamMember[] | null>(null);
  const [sla, setSlaRows] = useState<SlaRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({ email: '', name: '', role: 'AGENT' as SupportRole });

  const load = useCallback(async () => {
    try {
      const [t, s] = await Promise.all([getTeam(), getSla()]);
      setTeamRows(t);
      setSlaRows(s);
    } catch (err) {
      setError(errorText(err));
    }
  }, []);
  useEffect(() => {
    if (access?.admin) void load();
  }, [access, load]);

  const run = async (work: () => Promise<void>, done: string) => {
    setBusy(true);
    try {
      await work();
      toast.success(done);
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  if (access === undefined) return <FigbloomLoader />;
  if (!access.admin) return <Navigate to={supportHome(access.role)} replace />;

  const editSla = (row: SlaRow) => {
    const first = window.prompt(`${PRIORITY_LABELS[row.priority]}: first reply, in support-hours minutes`, String(row.firstResponseMinutes));
    if (first === null) return;
    const resolve = window.prompt(`${PRIORITY_LABELS[row.priority]}: resolved, in support-hours minutes`, String(row.resolutionMinutes));
    if (resolve === null) return;
    const a = Number(first);
    const b = Number(resolve);
    if (!Number.isInteger(a) || !Number.isInteger(b) || a < 5 || b < a) {
      toast.error('Use whole minutes, 5 or more, with resolution no shorter than the first reply.');
      return;
    }
    void run(async () => setSlaRows(await setSla({ priority: row.priority, firstResponseMinutes: a, resolutionMinutes: b })), 'SLA saved');
  };

  return (
    <div className="space-y-4">
      <PageHeader title="Support settings" subtitle="Who is on Figbloom Support, and how fast each priority is answered." />
      {error && <Card><p role="alert" className="text-sm text-status-danger">{error}</p></Card>}

      <Card>
        <h2 className="mb-2 text-sm font-semibold">Team</h2>
        {team === null ? <FigbloomLoader /> : (
          <TableScroll>
            <table className="w-full text-sm">
              <tbody>
                {team.map((m) => (
                  <tr key={m.email ?? m.name} className="border-t border-border">
                    <td className="py-2 pr-3">{m.name}</td>
                    <td className="py-2 pr-3 text-xs">{m.email}</td>
                    <td className="py-2 pr-3">
                      <select aria-label={`${m.name}'s role`} disabled={busy || !m.email} value={m.role}
                        className="h-8 rounded-lg border border-border bg-white px-2 text-sm"
                        onChange={(e) => m.email && void run(async () => setTeamRows(await setTeam({ email: m.email!, role: e.target.value as SupportRole })), 'Role changed')}>
                        {SUPPORT_ROLES.map((r) => <option key={r} value={r}>{ROLE_LABELS[r]}</option>)}
                      </select>
                    </td>
                    <td className="py-2 text-right">
                      <Button variant="ghost" disabled={busy || !m.email}
                        onClick={() => m.email && window.confirm(`Take ${m.name} off Figbloom Support?`) &&
                          void run(async () => setTeamRows(await setTeam({ email: m.email!, role: null })), 'Taken off support')}>
                        Remove
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScroll>
        )}
        <form className="mt-3 flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              setTeamRows(await setTeam({ email: form.email, name: form.name || undefined, role: form.role }));
              setForm({ email: '', name: '', role: 'AGENT' });
            }, 'Added to support');
          }}>
          <input aria-label="Email" type="email" required placeholder="Email" value={form.email} maxLength={200}
            onChange={(e) => setForm({ ...form, email: e.target.value })} className="h-9 rounded-lg border border-border px-2 text-sm" />
          <input aria-label="Name" placeholder="Name (if new)" value={form.name} maxLength={120}
            onChange={(e) => setForm({ ...form, name: e.target.value })} className="h-9 rounded-lg border border-border px-2 text-sm" />
          <select aria-label="Role" value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value as SupportRole })}
            className="h-9 rounded-lg border border-border bg-white px-2 text-sm">
            {SUPPORT_ROLES.map((r) => <option key={r} value={r}>{ROLE_LABELS[r]}</option>)}
          </select>
          <Button type="submit" disabled={busy}>Add</Button>
        </form>
      </Card>

      <Card>
        <h2 className="mb-1 text-sm font-semibold">SLA times</h2>
        <p className="mb-2 text-xs text-muted-foreground">Support hours: 08:00-18:00 EAT, Monday to Saturday. A day is 10 support hours.</p>
        {sla === null ? <FigbloomLoader /> : (
          <TableScroll>
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-muted-foreground">
                  <th className="py-2 pr-3">Priority</th><th className="py-2 pr-3">First reply</th><th className="py-2 pr-3">Resolved</th><th />
                </tr>
              </thead>
              <tbody>
                {sla.map((r) => (
                  <tr key={r.priority} className="border-t border-border">
                    <td className="py-2 pr-3">{PRIORITY_LABELS[r.priority]}</td>
                    <td className="py-2 pr-3">{supportDuration(r.firstResponseMinutes)}</td>
                    <td className="py-2 pr-3">{supportDuration(r.resolutionMinutes)}</td>
                    <td className="py-2 text-right"><Button variant="ghost" disabled={busy} onClick={() => editSla(r)}>Change</Button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScroll>
        )}
        <div className="mt-2 flex justify-end">
          <Button variant="secondary" disabled={busy}
            onClick={() => window.confirm('Go back to the standard SLA times?') && void run(async () => setSlaRows(await setSla({ restoreStandard: true })), 'Standard times restored')}>
            Restore standard times
          </Button>
        </div>
      </Card>
    </div>
  );
}
