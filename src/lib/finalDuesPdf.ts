import jsPDF from 'jspdf';
// the table plugin is called directly: since jspdf-autotable 5 importing it no longer adds doc.autoTable
import { autoTable } from 'jspdf-autotable';
import { DAILY_RATE_DIVISOR, STATEMENT_HEADERS, statementFileName, statementRows, type FinalDuesLine, type StatementHeading } from './finalDues';

// The final dues statement (finalDues.ts) as a PDF, apart from the figures: payroll works them out without loading the
// PDF library.

/** The statement as a PDF (jsPDF document), for downloading or keeping in the archive. */
function statementDoc(heading: StatementHeading, lines: FinalDuesLine[]) {
  const doc = new jsPDF({ unit: 'pt', format: 'a4' });
  doc.setFontSize(14);
  doc.text('Final dues statement', 40, 40);
  doc.setFontSize(9);
  doc.text(`Employee: ${heading.employeeName || '-'}    Number: ${heading.employeeNumber || '-'}`, 40, 60);
  doc.text(
    `Exit: ${heading.kind}    Last working day: ${heading.lastWorkingDay}` + (heading.payrollPeriod ? `    Included in payroll: ${heading.payrollPeriod}` : ''),
    40,
    74
  );
  autoTable(doc, {
    startY: 88,
    head: [STATEMENT_HEADERS as unknown as string[]],
    body: statementRows(lines),
    styles: { fontSize: 8, cellPadding: 4 },
    headStyles: { fillColor: [14, 79, 39] },
    columnStyles: { 2: { halign: 'right' }, 3: { halign: 'right' } },
  });
  doc.setFontSize(7);
  doc.text(
    `Daily rate = basic / ${DAILY_RATE_DIVISOR}. Tax and statutory deductions are worked out by the payroll run the statement is included in.`,
    40,
    doc.internal.pageSize.getHeight() - 30
  );
  return doc;
}

export function downloadStatementPdf(heading: StatementHeading, lines: FinalDuesLine[]) {
  statementDoc(heading, lines).save(statementFileName(heading, 'pdf'));
}

/** The statement PDF as a file, for the document archive (FIG-1232). */
export const statementPdfBlob = (heading: StatementHeading, lines: FinalDuesLine[]): Blob => statementDoc(heading, lines).output('blob');
