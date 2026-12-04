import { useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { FileText, Upload } from 'lucide-react';
import {
  DocumentKind,
  LeaveDocumentRule,
  LeaveWithDocuments,
  attachLeaveDocument,
  leaveDocuments,
  openLeaveDocument,
} from '../../lib/leaveDocuments';
import { ACCEPTED_FILES } from '../../lib/employeeDocuments';

const today = () => new Date().toISOString().slice(0, 10);

/**
 * A leave application's documents (FIG-876): each one its leave type asks for, or that was added, with a link to open
 * it, or (for the employee whose leave it is, and HR) a button to add it. Missing past its last day shows as overdue.
 * A document can be added to any open application, also one whose leave type asks for none (a doctor's letter).
 */
export default function LeaveDocuments({
  app,
  rule,
  canAdd,
  onChanged,
}: {
  app: LeaveWithDocuments;
  rule: LeaveDocumentRule | undefined;
  canAdd: boolean;
  onChanged?: () => void;
}) {
  const docs = leaveDocuments(app, rule, today());
  const input = useRef<HTMLInputElement>(null);
  const [adding, setAdding] = useState<DocumentKind | null>(null);
  const [busy, setBusy] = useState(false);

  const closed = /^(rejected|cancelled)$/i.test(app.status || '');
  const canAddOther = canAdd && !closed && !docs.some((d) => d.kind === 'main');

  if (!docs.length && !canAddOther) return <span className="text-xs text-gray-400">-</span>;

  const open = async (path: string) => {
    try {
      await openLeaveDocument(path);
    } catch (e) {
      toast.error((e as Error).message);
    }
  };

  const add = async (file: File | undefined) => {
    if (!file || !adding) return;
    setBusy(true);
    try {
      await attachLeaveDocument(app.id, adding, file);
      toast.success('Document added');
      onChanged?.();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
      setAdding(null);
      if (input.current) input.current.value = '';
    }
  };

  return (
    <div className="flex flex-col gap-1">
      {docs.map((d) => (
        <div key={d.kind} className="flex flex-wrap items-center gap-1.5 text-xs">
          {d.path ? (
            <button type="button" onClick={() => void open(d.path as string)} className="inline-flex items-center gap-1 text-brand hover:underline" title={d.fileName || undefined}>
              <FileText className="w-3 h-3" aria-hidden />
              {d.label}
            </button>
          ) : (
            <>
              <span className={d.overdue ? 'text-red-600 font-medium' : 'text-gray-600'}>
                {d.label}: {d.overdue ? 'missing' : d.due ? `due by ${new Date(`${d.due}T00:00:00`).toLocaleDateString()}` : 'not added'}
              </span>
              {canAdd && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setAdding(d.kind);
                    input.current?.click();
                  }}
                  className="inline-flex items-center gap-1 rounded-md bg-primary/10 px-2 py-0.5 text-primary hover:bg-primary/20 disabled:opacity-50"
                >
                  <Upload className="w-3 h-3" aria-hidden />
                  {busy && adding === d.kind ? 'Adding...' : 'Add'}
                </button>
              )}
            </>
          )}
        </div>
      ))}
      {canAddOther && (
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            setAdding('main');
            input.current?.click();
          }}
          className="inline-flex w-fit items-center gap-1 rounded-md bg-primary/10 px-2 py-0.5 text-xs text-primary hover:bg-primary/20 disabled:opacity-50"
        >
          <Upload className="w-3 h-3" aria-hidden />
          {busy && adding === 'main' ? 'Adding...' : 'Add a document'}
        </button>
      )}
      <input
        ref={input}
        type="file"
        accept={ACCEPTED_FILES}
        className="hidden"
        aria-label="Choose the document"
        onChange={(e) => void add(e.target.files?.[0])}
      />
    </div>
  );
}
