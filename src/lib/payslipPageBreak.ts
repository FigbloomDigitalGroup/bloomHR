/** Where a payslip PDF (html2pdf) may start a new page: never inside a section (PayslipDocument marks each one
 *  payslip-keep), so a box such as net pay moves whole to the next page instead of being cut in two. Every payslip
 *  download uses it: payroll's, the staff portal's and the emailed copy (payslipPdf.tsx). */
export const PAYSLIP_PAGEBREAK = { mode: ['css', 'legacy'], avoid: ['.payslip-keep', 'tr'] };
