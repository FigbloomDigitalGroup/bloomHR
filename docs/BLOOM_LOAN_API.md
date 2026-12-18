# Bloom Loan ⇄ Figbloom HR: staff loan contract

Version 1 (December 2026). The same contract is in the ERP repository as `BLOOM_LOAN_CONTRACT.md`.

Bloom Loan is the lending system that **decides and pays out** the staff loans of companies that choose it. Figbloom HR
keeps everything else: the application and loan form, guarantor, witness, attachments, online signing, the deduction
schedule, the **payroll deductions** and repayment tracking.

| | Figbloom HR | Bloom Loan |
|---|---|---|
| Application, loan form, guarantor, witness, attachments, signatures | ✔ | reads them |
| Affordability and legal take-home rules (company settings) | ✔ checks again on approval | assesses |
| Approve / reject, amount, rate, months (or its own schedule) | — | ✔ |
| Pay the loan out (disbursement) | — | ✔ |
| Deduction schedule from Bloom Loan's figures | ✔ | — |
| Deduct repayments in payroll, track the balance | ✔ | told of each one |

Per company, in HR: **Settings → Loans → Loan decisions: HR | Bloom Loan** (default HR). Only an administrator can
change it. Each loan keeps who decides it from the moment it is asked for, so switching never moves a loan already on
its way. For a Bloom Loan company HR starts no approval chain (also no one-approver step for repeat loans and top-ups),
nobody in HR can approve, reject or mark a loan paid out, and finance's Payments to make is not used.

## 1. Lifecycle

```
                    staff applies (HR)
                           │
                           ▼
                     ┌───────────┐   borrower signs (+ guarantor when the form is required,
                     │ requested │   or a signed copy is uploaded) ──► loan.requested ──► Bloom Loan
                     └───────────┘
       staff/HR withdraws │      │ POST /decision approved          │ POST /decision rejected
   (loan.cancelled) ◄─────┘      ▼                                  ▼
                           ┌──────────┐                       ┌──────────┐
                           │ approved │                       │ rejected │
                           └──────────┘                       └──────────┘
   HR accepts the signed form ─► loan.form_accepted
                                 │ POST /disbursement (or disbursed_at + disbursement_ref with the approval)
                                 ▼
                           ┌───────────┐  payroll month approved  ┌──────────┐  last deduction / top-up  ┌───────────┐
                           │ disbursed │ ───────────────────────► │ repaying │ ────────────────────────► │ completed │
                           └───────────┘  loan.repayment_recorded └──────────┘        loan.settled        └───────────┘
```

* A repayment is deducted when a payroll month is **approved** in HR; each one is a `loan.repayment_recorded`. A
  payroll month that is reopened takes its deductions back: `loan.repayment_reversed`.
* A top-up approved by Bloom Loan clears the earlier loan: that loan becomes `completed` with
  `loan.settled` (`how: "settled_by_top_up"`), and its deductions stop.
* If the signed form is required, the payout waits until HR accepts it (`loan.form_accepted`). A disbursement before
  that is refused with `409 conflict`.

## 2. Events HR sends (webhook)

HR POSTs each event to Bloom Loan's webhook URL as JSON:

```json
{
  "id": "6f1c1c1e-8f0e-4c55-9a43-0b8a4b9a7f01",
  "type": "loan.requested",
  "occurred_at": "2026-12-18T08:00:00.000Z",
  "company_id": "00000000-0000-0000-0000-000000000001",
  "attempt": 1,
  "data": { }
}
```

Headers:

| Header | |
|---|---|
| `X-Bloom-Event-Id` | the event id (same as `id`) |
| `X-Bloom-Event-Type` | the event type |
| `X-Bloom-Timestamp` | Unix seconds when signed |
| `X-Bloom-Signature` | `sha256=<hex HMAC-SHA256 of "<X-Bloom-Timestamp>.<raw body>">` |
| `Idempotency-Key` | the event id |

**Answers.** Any `2xx` (or `409`: already have it) is delivered. `408`, `425`, `429`, `5xx`, a timeout (10 s) or no
answer are tried again with backoff (1, 2, 4, 8 … minutes, at most 6 hours apart, up to 20 attempts). Any other
`4xx` fails the event for good; HR's administrators see it under Settings → Loans → Bloom Loan and can send it again.
**The same event can arrive more than once** (and, after retries, out of order): apply each `id` once, and use
`occurred_at` and the loan's `status` to order.

### Verifying the signature (Node)

```js
import crypto from "node:crypto";

function genuine(rawBody, headers, secret, toleranceSeconds = 300) {
  const ts = headers["x-bloom-timestamp"];
  const sig = headers["x-bloom-signature"];
  if (!/^\d{1,12}$/.test(ts || "") || typeof sig !== "string") return false;
  if (Math.abs(Date.now() / 1000 - Number(ts)) > toleranceSeconds) return false; // no replays
  const expected = Buffer.from(`sha256=${crypto.createHmac("sha256", secret).update(`${ts}.${rawBody}`).digest("hex")}`);
  const given = Buffer.from(sig);
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}
```

Verify against the **raw** body bytes, before parsing the JSON.

### `loan.requested`

Sent once per loan, when the application is complete: the borrower has signed and, when the company requires the
signed form, the guarantor has signed too (or a signed paper copy was uploaded). A witness is optional, as in HR.

```json
{
  "loan_id": "11111111-2222-4333-8444-555555555555",
  "reference": "LN-11111111",
  "bloom_loan_id": null,
  "status": "requested",
  "created_at": "2026-12-18T07:55:00Z",
  "company": { "id": "00000000-0000-0000-0000-000000000001", "name": "Kijani Ltd" },
  "staff": {
    "employee_id": "a3b0…", "employee_number": "E1", "name": "Esther Wanjiru",
    "national_id": "12345678", "kra_pin": "A012345678Z", "phone": "+254711000000", "email": "esther@kijani.co.ke",
    "employment_ended": false
  },
  "request": {
    "amount": 20000, "months": 6, "annual_rate": 12, "interest_method": "reducing_balance",
    "start_period": "2027-01", "monthly_instalment": 3451, "total_interest": 706, "total_repayable": 20706,
    "payout_amount": 15000, "purpose": "School fees", "loan_type": null,
    "disbursement_account": "M-Pesa 0711000000", "residential_address": "Kileleshwa"
  },
  "pay": {
    "basic_salary": 60000, "net_pay": 45000, "other_loan_repayments": 0,
    "repayment_share_of_net_percent": 7.7,
    "company_rules": {
      "max_instalment_divisor": 3, "min_take_home_divisor": 3, "affordability_flag_percent": 30,
      "max_amount": null, "max_salary_multiple": 3
    }
  },
  "kind": "top_up",
  "previous_loan": {
    "loan_id": "99999999-…", "reference": "LN-99999999", "bloom_loan_id": "BL-41",
    "amount": 12000, "status": "repaying",
    "balances": { "total_repayable": 12000, "repaid": 7000, "outstanding": 5000, "settled_by_loan_id": null, "settled_at": null },
    "settled_amount": 5000
  },
  "guarantor": {
    "employee_number": "E2", "name": "Eric Otieno", "status": "signed", "signed_at": "2026-12-18T07:58:00Z",
    "relationship": "Colleague", "national_id": "23456789", "phone": "+254722000000"
  },
  "witness": null,
  "form": {
    "required": true, "status": "none", "borrower_signed_at": "2026-12-18T07:59:00Z",
    "signed_in_app": true, "has_signed_copy": false, "accepted_at": null
  },
  "decision": null,
  "balances": { "total_repayable": 20706, "repaid": 0, "outstanding": 20706, "settled_by_loan_id": null, "settled_at": null },
  "signed_form_url": null,
  "signed_form_url_expires_in": null
}
```

* `kind`: `new`, `repeat` (the earlier loan is fully repaid; nothing to settle) or `top_up` (the new loan first clears
  `previous_loan.settled_amount` still owed, as it stands today; it is fixed at approval). `payout_amount` is the
  amount less what it settles (and less interest taken up front, for `interest_method: "upfront"`).
* `signed_form_url`: a link to the uploaded signed copy, valid for `signed_form_url_expires_in` seconds (3600). Forms
  signed in the app have no stored PDF: the signatures are in HR and the PDF is made in the browser, so the link is
  `null` then; fetch `GET /loans/v1/{loan_id}` later for a fresh link once a copy is uploaded.
* Amounts are in the company's currency (KES), as numbers.

### `loan.form_accepted`

HR accepted the signed form; the payout may go ahead. `data`: `{ "loan": <the loan as in loan.requested>,
"signed_form_url": "…", "signed_form_url_expires_in": 3600 }`.

### `loan.cancelled`

The staff member (or HR) withdrew the application before Bloom Loan's decision (or, rarely, HR cancelled an approved
loan before payout). Sent only if `loan.requested` was sent.

```json
{ "loan": { "loan_id": "…", "reference": "LN-…", "bloom_loan_id": null, "company_id": "…", "employee_number": "E1",
            "status": "cancelled", "amount": 20000, "months": 6, "monthly_instalment": 3451,
            "balances": { "total_repayable": 20706, "repaid": 0, "outstanding": 20706, "settled_by_loan_id": null, "settled_at": null } },
  "cancelled_at": "2026-12-18T09:00:00Z", "previous_status": "requested" }
```

### `loan.repayment_recorded` / `loan.repayment_reversed`

One per payroll deduction (and per change of one, with `replaces_amount`), with the balance after it.

```json
{ "loan": { "loan_id": "…", "reference": "LN-…", "bloom_loan_id": "BL-77", "status": "repaying", "…": "…",
            "balances": { "total_repayable": 20706, "repaid": 3451, "outstanding": 17255, "settled_by_loan_id": null, "settled_at": null } },
  "repayment": { "id": "…", "pay_period": "2027-01", "amount": 3451, "payroll_run_id": "…", "replaces_amount": null } }
```

### `loan.settled`

The loan is closed: `how` is `repaid` (the last deduction) or `settled_by_top_up` (with `settled_by_loan_id`,
`settled_by_reference` and `settled_amount`, the balance the top-up cleared).

```json
{ "loan": { "loan_id": "…", "status": "completed", "…": "…" }, "completed_at": "2027-06-30T10:00:00Z",
  "how": "settled_by_top_up", "settled_by_loan_id": "…", "settled_by_reference": "LN-…", "settled_amount": 5000 }
```

## 3. HR's API for Bloom Loan

Base URL: `https://hr-api.figbloom.org/api/loans/v1` (staging: the staging HR API host).

### Authentication

`Authorization: Bearer blk_<12 hex>_<64 hex>`: a company API key made by an HR administrator under Settings → Loans →
Bloom Loan, shown once. HR stores only its SHA-256 hash. A key reaches only its own company and has scopes:

| Scope | Allows |
|---|---|
| `loans:read` | `GET` endpoints |
| `loans:decide` | `POST /decision`, `POST /disbursement` |

Rotate by making a new key, switching Bloom Loan to it, then revoking the old one (revoking is immediate).

### Idempotency

Every `POST` needs an idempotency key: the `Idempotency-Key` header or `idempotency_key` in the body (8–200 printable
characters; both must match if both are sent). Once a write has been **applied**, the same key with the same request
answers the same again (with `Idempotent-Replayed: true`); the same key with a different request is `409
idempotency_conflict`. A refused write is not kept against its key, so it may be sent again with the same key once
what refused it has changed. Besides, deciding is idempotent in itself: the same decision on a loan already decided
that way answers the loan with `"already": true`.

### `GET /staff/{employee}/loans`

`{employee}`: HR's employee id or employee number. The person's loans (newest first) with balances, and whether a repeat
or top-up is open now under the company's rules:

```json
{
  "employee": { "employee_id": "…", "employee_number": "E1", "name": "Esther Wanjiru", "employment_ended": false },
  "loans": [ { "loan_id": "…", "reference": "LN-…", "status": "repaying", "amount": 12000, "months": 3,
               "monthly_instalment": 4000, "decision_source": "bloom_loan", "repeat_of_loan_id": null,
               "settled_amount": null, "balances": { "…": "…" }, "created_at": "…", "disbursed_at": "…" } ],
  "repeat": { "loan_id": "…", "repeat_loans_on": true, "min_repaid_percent": 50, "repaid_percent": 58.3,
              "outstanding": 5000, "eligible": true }
}
```

### `GET /{loan_id}`

The loan as in `loan.requested`, plus `decision_source`, `schedule` (instalments), `repayments`, and a fresh
`signed_form_url`.

### `POST /{loan_id}/decision`

```json
{
  "decision": "approved",
  "approved_amount": 20000,
  "rate": 12,
  "months": 6,
  "interest_method": "reducing_balance",
  "start_period": "2027-01",
  "schedule": null,
  "reason": "Within policy",
  "bloom_loan_id": "BL-77",
  "disbursed_at": null,
  "disbursement_ref": null,
  "idempotency_key": "decide-BL-77-1"
}
```

| Field | |
|---|---|
| `decision` | `approved` or `rejected` (required) |
| `reason` | required to reject (shown to the staff member); optional note on approval. ≤ 1000 characters |
| `approved_amount` | approval: the amount lent, > 0, at most 2 decimals |
| `rate` | approval: the rate in percent (a year; of the loan for `upfront`), 0–100 |
| `months` | approval: 1–120 |
| `interest_method` | optional: `reducing_balance`, `flat` or `upfront` (default: the request's) |
| `start_period` | optional `YYYY-MM`: first deduction month (default: the request's) |
| `schedule` | optional: Bloom Loan's own instalments, one per month from `start_period`: `[{ "period": "2027-01", "payment": 3451, "principal": 3251, "interest": 200 }, …]`; payment = principal + interest; principals add up to `approved_amount` (±1). Without it HR works the schedule out from amount, rate, method and months exactly as for its own loans. |
| `bloom_loan_id` | optional: Bloom Loan's reference, ≤ 200 characters; sent back in every event |
| `disbursed_at`, `disbursement_ref` | optional: approved and paid out in one call (see below) |

On approval HR stores Bloom Loan's figures, builds the deduction schedule, tells the staff member and, for a top-up,
closes the earlier loan (its deductions stop). HR's legal limits still apply: if the repayment would leave the borrower
less than the company's minimum take-home pay, the approval is refused with `422 hr_rule` (approve less or longer). If a
payout is included but the signed form is still waiting for HR, the loan is approved and the answer says
`"payout_waits_for_signed_form": true`: send `POST /disbursement` after `loan.form_accepted`.

Rejection: `{ "decision": "rejected", "reason": "Existing exposure too high", "idempotency_key": "…" }`.

The answer is the loan (as `GET /{loan_id}`).

### `POST /{loan_id}/disbursement`

```json
{ "disbursement_ref": "MPESA-QX12AB34", "disbursed_at": "2026-12-20T09:30:00+03:00", "idempotency_key": "pay-BL-77-1" }
```

`disbursement_ref` required (≤ 200); `disbursed_at` ISO 8601 with a zone (default: now; not in the future). The loan
becomes `disbursed` and payroll deducts from its first repayment month (if that month's payroll is already past, from
the current month). Only an `approved` loan can be paid out; again on a paid-out loan answers it with `"already": true`.

### Errors

```json
{ "error": { "code": "invalid_request", "message": "months must be a whole number, 1 to 120", "details": { "field": "months" } } }
```

| Status | `code` | |
|---|---|---|
| 401 | `unauthorized` | no key, wrong key, revoked key |
| 403 | `insufficient_scope` | the key lacks the scope |
| 404 | `not_found` | no such loan or employee **in this company** (other companies' loans are never visible) |
| 409 | `conflict` | not possible in the loan's state (e.g. approving a rejected loan, a loan HR decides, a payout before the form is accepted) |
| 409 | `idempotency_conflict` | the key was used for a different request |
| 413 | `too_large` | body over 256 KB |
| 422 | `invalid_request` | the request itself is wrong (field in `details.field`; unknown fields are refused) |
| 422 | `hr_rule` | HR's rules refuse it (minimum take-home pay; a top-up that would pay out nothing) |
| 503 | `not_enabled` | the integration is switched off on HR's side; try later |
| 500 | `server_error` | try again with the same idempotency key |

Every call is logged in HR (who, route, loan, status) and visible to the company's HR administrators.

## 4. Settings (HR side, never in the repository)

| Setting | |
|---|---|
| `BLOOM_LOAN_ENABLED` | `true` to accept Bloom Loan's calls and send events (otherwise both answer 503; events wait in the outbox) |
| `BLOOM_LOAN_WEBHOOK_URL` | Bloom Loan's webhook (https) |
| `BLOOM_LOAN_WEBHOOK_SECRET` | the shared signing secret, exchanged out of band |
| `BLOOM_LOAN_COMPANY_WEBHOOKS` | optional JSON `{"<company id>": {"url": "…", "secret": "…"}}`: a company's own webhook and secret |
| `PLATFORM_OUTBOX_CRON_SECRET` | already set: the scheduled sender (pg_cron, every minute) uses it |
