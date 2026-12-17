# Platform events: Figbloom Schools + HR (phase 1)

What bloomHR does in ERP/SCHOOLS_HR_PHASE1_CONTRACT.md section 2, and how to switch it on.

## What it does

| Event | Where | What HR does |
|---|---|---|
| `platform.module.enabled` (module `hr`) | `POST /api/platform/events` | Creates the school's HR company (`platform_enable_hr()`: active, `tenants.platform_tenant_id` set), queues an ADMIN invitation for each admin listed (sent by the `send-invites` job), then `PUT /tenants/{id}/links/hr` on the platform. A repeat creates and invites nothing and links again. |
| `schools.staff.created` / `.updated` | same | The person's **draft** employee (`platform_upsert_school_staff()`): the company's next Employee Number, name, phone (if valid), work email (only if real and not another employee's), job title, `onboarding_status = 'draft'`, mapped in `external_people (tenant_id, employee_number, 'schools', person_id)`. Never matched by email. |
| `schools.staff.left` | same | Starts HR's exit for the mapped employee (termination, `requested`, last working day = `left_on`). Nothing is deleted. |
| `hr.employee.left` (sent) | `platform_event_outbox`, sent by `POST /api/platform/outbox/flush` | Queued when an exit ends a mapped employee's employment (`complete_exit()`, or the daily job after their last day). Sent as `POST /events` with the HR company as `tenant_local_id`, retried with backoff. |
| anything else | | 200, ignored |

**Draft employees:** HR's onboarding status is the draft flag. Payroll refuses a payslip for anyone whose onboarding
is not `approved` (`salary_history_approved_employee()`), so draft employees are never paid until HR completes and
approves their record.

Every delivery is verified (`x-figbloom-signature` = `sha256=` HMAC of `"<x-figbloom-timestamp>.<raw body>"`, within
5 minutes, constant time) and applied once (`platform_event_receipts`, keyed by `x-figbloom-delivery`). Answers: 200
applied (or already applied, or ignored); 401 bad signature; 400 not a valid event; 425 a staff event for a school
with no HR company yet (the platform retries); 502 the platform couldn't be told (the link; retried); 500 retried;
503 switched off.

In the console, the Schools and School groups pages show **HR & Payroll: Off / Enabling / On** per school, with
**Enable** for Owners and Admins (`approve_companies`). Enable sends `PUT /tenants/{id}/modules/hr` with the school's
admin (Schools' `admin_email`, when real) and the caller's email.

## Settings (Vercel, server only: never `VITE_`)

| Name | Value |
|---|---|
| `PLATFORM_API_URL`, `PLATFORM_TOKEN_URL` | already set for the console |
| `PLATFORM_CLIENT_ID`, `PLATFORM_CLIENT_SECRET` | the `hr` service client (scope `platform/tenants.write`) |
| `PLATFORM_WEBHOOK_SECRET` | `figbloom/platform/webhook/hr` |
| `PLATFORM_OUTBOX_CRON_SECRET` | a random value of 32+ characters, the same as Vault `platform_outbox_cron_secret` |
| `PLATFORM_EVENTS_ENABLED` | `true` to switch on (anything else: 503) |

## Switching on (per environment)

1. Apply the migration (`docs/DATABASE_CHANGES.md`).
2. In the database: `select public.set_platform_outbox_settings('https://<hr site>', '<PLATFORM_OUTBOX_CRON_SECRET>');`
3. Set the Vercel settings above and redeploy.
4. Register HR's event URL once: `ENV_FILE=<file with the settings> node scripts/register-platform-event-webhook.mjs`
   (`PUT /products/hr/event-webhook` with `<SITE_URL>/api/platform/events`).
5. Set `PLATFORM_EVENTS_ENABLED=true`.

## One-click sign-in from Figbloom Schools ("handoff")

What bloomHR does in ERP/SCHOOLS_HR_HANDOFF_CONTRACT.md section 2 (`platform_handoff_routes.js`, migration
`20261106200000_platform_handoff.sql`).

A school admin clicks **HR & Payroll** in Schools; the platform opens `GET /api/platform/handoff?code=...` in their
browser. HR redeems the code (`POST /handoffs/redeem`, the `hr` service client; single use, 60 seconds), finds the HR
company by `tenant_local_id` (it must be the company of that `platform_tenant_id`), then the HR login for this person
in `external_logins (tenant_id, source, external_id, user_id, linked_at)`:

| Case | What happens |
|---|---|
| Linked, and still an active member of that active company | Switched into that company, then signed in as exactly that login: a one-time token from Supabase's admin `generateLink` (magiclink, for that login's own address), sent to the app's `/handoff#token_hash=...&next=...` page, which verifies it (`verifyOtp`) and opens `next`: `return_to` when it is a path on this site, else `/dashboard`. Two-step sign-in still applies when the company asks for it. |
| Linked, but no access (left, suspended, company not active, login blocked) | "You don't have access to HR for this school. Ask your HR administrator." Nobody is signed in. |
| Not linked yet | **Never matched by email.** A pending record (random id, only its SHA-256 kept, 10 minutes, used once, holding the redeemed claims) bound to this browser by an HttpOnly cookie (`fb_hr_handoff`, path `/api/platform/handoff`), then HR's normal sign-in with "Sign in to HR once to connect your Figbloom Schools account". After any normal sign-in (a password, or accepting an invitation and choosing a password) the app shows who would be connected and asks; **Connect** calls `POST /api/platform/handoff/link`, which links the login only if it is an active member of that same company, uses the record up and opens the company (then `return_to`). Another company's login is told so and nothing is linked. |
| Unknown or used code, unknown company, switched off | A page saying so (`/handoff?status=invalid / not_set_up / off / error`). The code is not redeemed when switched off. |

People see and remove their own connection under **Appearance, Connected accounts** (`DELETE
/api/platform/handoff/link`). Every outcome is written to `platform_handoff_log` (never the code, the pending id, the
cookie or the token); links and removals are also in `audit_log`. `external_logins` is readable by its own person only
(row-level security) and written by the backend only.

### Settings (server only: never `VITE_`)

| Name | Value |
|---|---|
| `PLATFORM_HANDOFF_ENABLED` | `true` to switch on; anything else shows "not available yet" |
| `PLATFORM_API_URL`, `PLATFORM_TOKEN_URL`, `PLATFORM_CLIENT_ID`, `PLATFORM_CLIENT_SECRET` | as for the events above (the `hr` service client) |
| `SITE_URL` | the HR website people are sent back to (already set for invitations); without it, the same address |
| `CORS_ORIGIN` | only when the app calls the API from another address (`VITE_API_URL`): the link endpoints then accept the cookie from these origins only |
| `PLATFORM_HANDOFF_URL` | only for the registration script (default `SITE_URL` + `/api/platform/handoff`) |

### Switching on (per environment)

1. Apply the migration (`docs/DATABASE_CHANGES.md`).
2. Deploy the backend and the app with this change.
3. Register HR's handoff URL once: `ENV_FILE=<file with the settings> node scripts/register-platform-handoff-url.mjs`
   (`PUT /products/hr/handoff-url` with `<SITE_URL>/api/platform/handoff`).
4. Set `PLATFORM_HANDOFF_ENABLED=true` on the backend.

## "My HR" for Figbloom Schools staff (phase 2, step 1: view only)

What bloomHR does in ERP/SCHOOLS_HR_PHASE2_CONTRACT.md section 2 (`my_hr_routes.js`, migration
`20261107100000_my_hr_api.sql`). Schools' `my-hr` function calls, server to server, for one of its staff:
`GET /api/integrations/my-hr/<route>` with `Authorization: Bearer <Schools' platform access token>`,
`x-figbloom-school: <Schools tenants.id>` and `x-figbloom-person: <Schools profiles.id>`.

Each call: the switch (off: 503 `my_hr_off`); the token, checked against the platform pool's JWKS (RS256, issuer,
`token_use` access, `client_id` = Schools' client, not expired: else 401 `invalid_token`); the school through the
platform's `GET /links/resolve?module=schools&local_id=<school>` (the `hr` service client, kept 10 minutes; unknown: 403
`school_not_linked`), whose `caller_local_id` must be an active HR company with that `platform_tenant_id` (else 403);
the person only through `external_people (company, 'schools', person)` (else 404 `not_linked`; never by email, never an
employee number from the caller); 120 calls per person per 10 minutes (429); a draft employee (onboarding not approved)
gets `200 {"status": "pending_hr"}` and nothing else. Every call is written to `my_hr_api_log` once its company is
known (company, employee number, route, status; no payload, no token; a per-company table with the usual
`tenant_isolation` policy); calls refused before that (switch, token, school) are only in the server's log.

| Route | Answer (`status: "active"` plus) |
|---|---|
| `GET summary` | `employee` (number, name, job, department, branch, start date, status), `company.name`, `latest_payslip`, `leave_pending` |
| `GET payslips` | `payslips[]`: id, pay_period, country, currency, basic, gross, deductions, net, run_status, approved_at, paid_at. Only months whose country is approved or paid (the staff portal's rule). |
| `GET payslips/:id` | `payslip`: every saved figure of that payslip (as the staff portal reads it), the bank account as `account_number_last4` |
| `GET payslips/:id/pdf` | 501 `pdf_not_available`: HR makes payslip PDFs in the browser (html2pdf); there is no server-side PDF, so Schools renders `payslips/:id` |
| `GET leave` | `leave_types[]`, `balances[]` (per type: available_days free to book today less pending_days, accrued, carried over, used), `applications[]` (status, days, reason, `approval` with each step's label, status, who it waits on, who decided) |
| `GET attendance?from&to` | `days[]` (status present/late/absent/leave/holiday/off, clock in/out, hours, late_minutes), `possible_absence_notices[]`, `missed_scan_requests[]`, `absences_recorded[]`; YYYY-MM-DD, up to 93 days, default the last 30 |
| `GET kpis` | `period` (open now, else the latest out of draft), `items[]` (target, weight, self, final, calculated, `actual`, `achievement`), `overall` (the staff portal's weighted score), `attendance` over the period |

### Settings (server only)

| Name | Value |
|---|---|
| `MY_HR_API_ENABLED` | `true` to answer |
| `PLATFORM_JWKS_URL` | `https://cognito-idp.<region>.amazonaws.com/<pool id>/.well-known/jwks.json` (the platform's customers pool) |
| `PLATFORM_ISSUER` | `https://cognito-idp.<region>.amazonaws.com/<pool id>` |
| `PLATFORM_SCHOOLS_CLIENT_ID` | the Schools service client's app client id |
| `PLATFORM_FLEET_CLIENT_ID` | the Fleet service client's app client id (ERP/FLEET_HR_CONTRACT.md) |
| `PLATFORM_PROPERTY_CLIENT_ID` | the Property service client's app client id (ERP/PROPERTY_HR_CONTRACT.md). The token's `client_id` must be one of these product clients; it decides the product (`schools`, `fleet`, `property`), never a header |
| `PLATFORM_API_URL`, `PLATFORM_TOKEN_URL`, `PLATFORM_CLIENT_ID`, `PLATFORM_CLIENT_SECRET` | as above (the `hr` service client, for `/links/resolve`) |

### Switching on (per environment)

1. Apply the migration (`docs/DATABASE_CHANGES.md`), then merge.
2. Deploy the backend with this change and the settings above.
3. Set `MY_HR_API_ENABLED=true`; give Schools the URL `<HR API>/api/integrations/my-hr`.

## Leave from Figbloom Schools (phase 2, step 2a)

What bloomHR does in ERP/SCHOOLS_HR_LEAVE_CONTRACT.md section 2 (`my_hr_routes.js`, migration
`20261108300000_my_hr_leave.sql`). Same switch, token, school link, rate limit and audit as "My HR" above. HR's own leave
rules are used unchanged: types, balances, notice, most days, service months, once a month, documents, the approval
workflow and its notifications.

**Overlapping leave** (new, for every path: the staff portal, HR entering leave, the server and My HR): `leave_application_overlap()` refuses a new application, or a change to an application's dates or type, whose dates meet another application of the same employee that is pending (any step) or approved: "This overlaps your Annual Leave from 3 to 5 Dec (pending). Cancel or change that one first." ("Mary Teacher's" when HR enters it). Rejected and cancelled ones don't count, nor the application itself. HR doesn't record which half of the day a half day is, so two half days on the same day overlap. Overlaps already in the data are left alone: only inserts and date/type changes are checked.

| Route | What it does |
|---|---|
| `GET leave/form` | `leave_types[]` (rules: `half_days`, `count_days`, `max_days_per_request`, `min_notice_days`, `earliest_start`, `one_per_month`, `available_from`, `document`, `balance`), `balances[]`, `approval_chain[]` (label, who it waits on, skipped) |
| `POST leave/applications` | `{type_id, start_date, end_date, half_day?, reason (10+ characters), document?: {name, content_type, base64}}`. The document (PDF, Word, JPG, PNG, WebP, HEIC; up to 5 MB, else 413) goes to the private `leave-documents` bucket under `<company>/my-hr/`. Inserted as the staff portal does, checked by HR's applicant checks (`leave_application_check()`); a refusal is `422 leave_rules` with HR's message and `problems[]` (the document is removed again). `201 {application}` as in `GET leave` (plus `half_day`, `document_name`, `cancellable`). |
| `POST leave/applications/:id/cancel` | The employee's own: while pending (its chain ends), or approved before it starts (days back to the balance). `404` not theirs, `409 not_cancellable` otherwise. |
| `GET approvals` | The person as an approver: an HR login only through `external_logins` (`409 approver_not_linked`: "Open HR & Payroll once to connect your HR account"; `403 approver_no_access` when that login is no longer an active member). HR's "waiting on me" (`my_leave_approvals()`) as that login: employee, type, dates, days, half day, reason, step, chain so far, `document` / `followup_document` as `{name, url, expires_at}` links valid for 5 minutes. |
| `POST approvals/:application_id/decide` | `{decision: "approve"\|"decline", comment?}`: HR's `decide_approval()` as that login (who may decide, alternates, admins, the reason a decline needs, the audit and the notifications are HR's). `403 not_your_approval`, `404`, `409 already_decided`, `422` (a decline without a reason; a balance that no longer covers it). |
| `POST import/leave-history` | No person header. `{records: [{external_id, leave_type_name, start_date, end_date, days, status, source_id}], dry_run?}` (up to 5000). Approved records become approved applications (no chain, no notifications, no events), counted in balances by HR's balance trigger (HR counts the days with its work week and holidays; `schools_days` shows Schools' count). Idempotent on `(company, 'schools', source_id)`; unknown types go to "Imported from Schools" (not deducted); not approved: `skipped`; a person not linked: `not_linked`; refused by HR's balance or because it overlaps the employee's pending or approved leave in HR: `refused` with `reason` `balance` / `overlap` / `rules` (so nothing is counted twice). A dry run tries each record and rolls it back. |

**Acting as the approver.** `my_hr_leave_approvals()` / `my_hr_leave_decide()` call `my_hr_act_begin()`, which (in
that one database transaction only) sets `request.jwt.claim.sub` / `request.jwt.claims` to the login, as PostgREST does
for a signed-in user, so `auth.uid()`, `current_tenant_id()`, `current_employee_number()` and the role are that login's
inside HR's own functions. When the login is currently working in another of its companies, it is switched into this one
the way the one-click sign-in does (`platform_handoff_enter()`) and switched back before the transaction ends (an error
rolls everything back). The login comes only from `external_logins`; the acting functions can't be called by anyone,
the service role included, except through these two.

**Events sent** (`platform_event_outbox`, sent like `hr.employee.left`): `hr.leave.approved` when an application of a
Schools-mapped employee is finally approved; `hr.leave.cancelled` when an approved one stops being approved (cancelled,
reopened, deleted); a change while approved (dates, half day, days, type) is `hr.leave.cancelled` (as it was) then
`hr.leave.approved` (as it is), same `application_id`. Data: `application_id, external_id, employee_number, leave_type,
start_date, end_date, half_day, days, status`. `leave_platform_events` keeps what the platform was last told, so each
change is queued once and other edits send nothing.

### Switching on

1. Apply the migration (`docs/DATABASE_CHANGES.md`), then merge.
2. Deploy the backend. Nothing new to set: `MY_HR_API_ENABLED` and the outbox settings above cover it.
3. The platform subscribes `schools` to `hr.leave.approved` and `hr.leave.cancelled` (contract section 1).

On Vercel a request body is limited to about 4.5 MB, so there a document can be about 3 MB (base64 adds a third).

## Figbloom Fleet (ERP/FLEET_HR_CONTRACT.md section 2)

Fleet takes Schools' place everywhere above, with product id `fleet` (migration `20261112100000_platform_fleet_hr.sql`):

- **Companies:** `tenants.platform_source` (`schools` / `fleet`) is the product a company was switched on from.
  `platform.module.enabled` takes it from `data.source`/`data.product` when the platform names one, else `fleet` when
  an admin's role is `fleet_*` (the console sends Fleet's owner as `fleet_owner`), else `schools`. A company with nobody
  mapped from another product takes the product of its first staff event. Leave chain: 1. the Leave Approver,
  2. role ADMIN, labelled *Company admin* for Fleet (*School admin* for Schools) (`platform_leave_chain()`).
- **Staff:** `fleet.staff.created|updated|left` (`{person_id, full_name, phone, email, role, job_title}`, Fleet's cuid
  ids) do what `schools.staff.*` do (`platform_upsert_staff()`, `platform_staff_left()`), mapped in
  `external_people (tenant_id, employee_number, 'fleet', person_id)`. A role in capitals (`DRIVER`) becomes *Driver*.
- **Sent back:** `hr.employee.left` (one per product the employee is mapped from) and `hr.leave.*` carry
  `data.source` (`fleet`); the platform delivers them to the product subscribed and linked for that customer.
- **One-click:** handoffs whose `source` is `fleet` are looked up in `external_logins` with source `fleet`; a source HR
  maps nobody from is refused. Status pages for Fleet people get `&from=fleet`.
- **My HR:** a token of `PLATFORM_FLEET_CLIENT_ID` is Fleet's: the company in `x-figbloom-company` (or
  `x-figbloom-tenant`), the person in `x-figbloom-person` (cuids), resolved with `/links/resolve?module=fleet`; a
  company not linked is `403 company_not_linked`. Everything else as for Schools.
- **Console:** Figbloom Fleet > Companies shows **HR & Payroll: Off / Enabling / On** per company with **Enable**
  (Owner, Admin): `POST /api/platform/fleet/hr/:tenantId/enable`, the company's owner from Fleet's summary invited.

Switching on: apply the migration first, then merge; set `PLATFORM_FLEET_CLIENT_ID` (HR's Vercel production and the HR
staging settings). The platform seeds the `fleet` subscriptions (figbloom-platform migration `0009_fleet_hr_events`).

## Figbloom Property (ERP/PROPERTY_HR_CONTRACT.md section 2)

Property takes Fleet's place, with product id `property` (migration `20261124100000_platform_property_hr.sql`, which
adds `property` to `platform_sources()` and gives it its own words; everything else is Fleet's generic code):

- **Workspaces:** one Property workspace is one HR company. `platform.module.enabled` is Property's when the platform
  names it in `data.source`/`data.product`, or when an admin's role is `property_*` (the console sends the workspace's
  creator as `property_owner`). Leave chain: 1. the Leave Approver, 2. role ADMIN, labelled *Property manager*.
- **Staff:** `property.staff.created|updated|left` (`{person_id, full_name, phone, email, role, job_title}`; the
  person is Property's `User.id`, a uuid) for every `property_manager` and `caretaker`, mapped in
  `external_people (tenant_id, employee_number, 'property', person_id)`. Property's `job_title` is kept ("Caretaker,
  Riverside Court"); without one, `property_manager` becomes *Property manager*. The workspace's creator is HR's admin
  only and never sent; tenants, landlords and vendors are never employees. An exit reads "Left the workspace in
  Figbloom Property on ...".
- **Sent back:** `hr.employee.left` and `hr.leave.*` with `data.source` `property`, as for Fleet.
- **One-click:** handoffs whose `source` is `property` are looked up in `external_logins` with source `property`.
  Status pages for Property people get `&from=property` ("this workspace").
- **My HR:** a token of `PLATFORM_PROPERTY_CLIENT_ID` is Property's: the workspace (`Workspace.id`, a uuid) in
  `x-figbloom-tenant` (Property sends no `x-figbloom-school` or `x-figbloom-company`), the person in
  `x-figbloom-person` (a uuid), resolved with `/links/resolve?module=property`; a workspace not linked is
  `403 workspace_not_linked`.
- **Console:** Figbloom Property > Workspaces shows **HR & Payroll: Off / Enabling / On** per workspace with **Enable**
  (Owner, Admin: HR is a paid add-on, switched on once the customer has bought it):
  `POST /api/platform/property/hr/:tenantId/enable` for the workspace's platform tenant (`platform.tenantId` in
  Property's summary), the workspace's creator from Property's summary invited as `property_owner`.

Switching on: apply the migration first, then merge; set `PLATFORM_PROPERTY_CLIENT_ID` (HR's Vercel production and the
HR staging settings). The platform needs the `property` subscriptions (ERP/PROPERTY_HR_CONTRACT.md section 1).

## Figbloom Ministry (ERP/MINISTRY_HR_CONTRACT.md, decided 2026-12-16)

Product id `ministry` (migration `20261216110000_platform_ministry_hr.sql`, which adds `ministry` to
`platform_sources()`):

- **Staff:** `ministry.staff.created|updated` (`{schema_version, person_id (uuid), kind missionary|farm_worker, version,
  full_name, job_title, country_iso2, start_date, sign_in_subject, email null, phone null, ministry_url}`) for
  missionaries and dairy farm workers that a Ministry programme manager or director ticked "Managed in Figbloom HR".
  They become **draft** employees (payroll ignores drafts until HR approves them), mapped in `external_people` with
  source `ministry`. One event is the whole record; `version` is Ministry's row version and an event whose version is
  not higher than `external_people.source_version` is `stale` (nothing changes). Without `job_title`: *Missionary* /
  *Farm worker*. `country_iso2` null (a sensitive country) leaves the country blank (`country_shared` false): HR
  enters it by hand. The start date is set only on create. `sign_in_subject` links the person's HR login when that
  Figbloom sub already has one (never by email). Email and phone are never taken from Ministry.
- **No `ministry.staff.left`:** leaving is recorded in HR (HR's exit), which sends `hr.employee.left` back.
- **Sent back:** `hr.employee.linked {external_id, employee_number, source}` once a person has an employee (new),
  `hr.employee.left` and `hr.leave.*` with `data.source` `ministry` (Ministry keeps only the leave dates).
- **Backfill hint:** a backfilled person with `existing_employee_number` waits in `external_link_requests` until an
  HR administrator confirms (`ministry_link_decide(external_id, true)`: linked to that employee) or refuses (`false`:
  a new draft). Never matched automatically.
- **Read-only in HR:** name, job title and (when shared) country of someone from Ministry are refused for signed-in
  users (`employees_ministry_fields_guard`); the employee form shows "From Ministry" and greys those fields.
- **Leave chain:** the default (Leave Approver, then Company admin).

Switching on: apply the migration (staging, then production) first, then merge. No new HR setting. The platform needs
migration 0026 (the `ministry` subscriptions); Ministry needs `MIN_HR_EVENTS_ENABLED`.

## The ERP portal, stage 1 (ERP/PORTAL_CONTRACT.md 4.2, 5 and 11.3)

Three parts, each off until its setting is on, so merging changes nothing. Every switch is read the same way
(`switches.js`, and `src/lib/figbloomBar.ts` for the web app): `on`, `true`, `yes` or `1`, any case.

- **Members** (`PLATFORM_MEMBERS_ENABLED`, server; `platform_members.js`): HR tells the platform who is in each HR
  company linked to a platform tenant, with `PUT /products/hr/tenants/{HR company id}/members { sub, status, is_admin }`.
  A member is a login in the company (a `memberships` row) with a Figbloom account (`identity_links`, customers pool):
  `active` while the login is ACTIVE there and the company itself is active, `removed` when the login is suspended,
  deactivated or deleted, or the company is pending, rejected or suspended; `is_admin` for an active ADMIN. Employees without a login, and logins without a Figbloom account, are not sent (HR never reports by email).
  Sent, without waiting and without ever failing the HR action, after: adding someone, changing their role or status,
  removing them (Settings > People, `admin_routes.js`); accepting an invitation as a new login; every Figbloom sign-in
  (all the person's linked companies); HR switched on for a company (started after the link and not waited for, so
  the event is answered at once). A failure is logged as `[platform/members] not reported: company <id>, login <id> ...`
  with the command that sends it again.
  Removals: deleting a membership of a linked company keeps the Figbloom account removed from it in
  `platform_member_removals` (a database trigger, so nothing is looked up before the delete and nothing is lost when
  the login and its `identity_links` row go too). The removal is sent right after the delete; one that fails stays,
  with its error, and the backfill sends it again. One whose account is back in the company is dropped unsent.
  Only the platform's documented "nothing to send" answers are skipped (`matched: false`, 404 `user_not_found`); any
  other 4xx is a failure, kept and sent again (the backfill exits 1). A 404 `tenant_not_found` (HR has the platform
  tenant but the platform has no link yet, e.g. a `--link` waiting for the console) keeps the removal until the link
  exists.
  Changes made only in the database (accepting an invitation with an existing login, an exit that ends access) are
  sent at the person's next Figbloom sign-in, or by the backfill.
- **Backfill:** `ENV_FILE=<settings> node scripts/report-platform-members.mjs` prints what it would send (dry run);
  `--apply` sends it, with the kept removals; `--tenant <HR company id>` for one company. Safe to run again.
- **HR's own companies** (`scripts/register-hr-companies-on-platform.mjs`): companies made in HR itself have no platform
  tenant. The script lists them (dry run by default). One that looks like a company the platform already has (the same
  KRA PIN, or the same name ignoring case and spacing, as a company HR is linked to or as another one in the list) is
  `NEEDS DECISION` and never registered; `--link <HR company id>=<platform tenant id>` links it instead. With `--apply`
  the clean ones are registered (`PUT /products/hr/organizations/{id}`, its HR status copied once, then
  `PUT /products/hr/tenants/{id}`), keep their platform tenant, and have their people reported. A product can't search
  the platform's other companies, so a company another product registered without HR can't be matched. HR's internal
  companies (plan `internal`, such as the default company) are never listed.
- **Set-up from the profile** (`PLATFORM_SETUP_FROM_PROFILE`, server; migration
  `20261205100000_platform_hr_setup_from_profile.sql`): `platform.module.enabled` goes through `platform_setup_hr()`,
  which is `platform_enable_hr()` plus the profile: registration number, contact email and phone, address and KRA PIN
  where the company has none; country, currency and financial year for a company made now; the platform's active
  branches as HR branches (the head office replaces HR's own "Head office" in a new company). Nothing a company already
  set is overwritten. A company that already exists with no source yet (one HR made itself and registered) takes the
  event's standalone source too, never `schools`. A Schools company is made only when the event says Schools; any other source (`portal`,
  `signup`, `console`, `payment`, or none, taken as `console`) is a standalone HR company, remembered as that source,
  with the plain "Company admin" leave chain. The logo is not copied yet.
- **Company Admins** (`PLATFORM_COMPANY_ADMINS`, server; migration `20261208100000_platform_company_admins.sql`):
  `platform.member.changed` with `is_admin: true` and `status: "active"` (an Owner or company Admin, an admin in every
  product the company has) makes the person's active login in the HR company (found by their Figbloom account, never by
  email) ADMIN, marked `memberships.admin_from_platform` with the role it had before. With no login there yet, an ADMIN
  invitation is queued once for the event's email (upgrading any queued non-ADMIN invitation in place); the login made
  from a sent/sending company-admin invitation (or switch-on `owner`/`admin` invitation) is marked too. `is_admin: false`
  (or any non-`active` status, such as `suspended` or `removed`) takes back only a marked ADMIN, to the role before
  (STAFF for an invited one), revokes pending company-admin invitations and drops queued ones; an ADMIN given in HR
  (a Product admin) stays, and the company's last active ADMIN is never taken back. Changing a marked login's role or
  company role in HR makes it HR's own (the mark is cleared). `role` and unknown fields are ignored. Promotions,
  demotions and invitations are recorded in `audit_log`.
  The members report sends a marked ADMIN as `is_admin: false`, so the platform doesn't take it for a Product admin.
  The platform must also deliver `platform.member.changed` to HR (subscribed on the platform side).
- **The Figbloom bar** (`VITE_FIGBLOOM_BAR` in the web build and `FIGBLOOM_BAR` on the API;
  `src/components/Layout/FigbloomBar.tsx`): the portal's bar across the top of the company app, above HR's own sidebar
  and header, below HR's dialogs and drawers (z-index 40, the backdrops' layer) and above its pages; toasts start below
  it. Its Sign out ends HR's session, then the portal's (and so the Figbloom session). While it is on the app
  sets the cookie `figbloom_bar=on`, and Vercel then sends `Supports-Loading-Mode: credentialed-prerender` (vercel.json),
  so switching from another product can be prerendered. HR sends no Content Security Policy, so nothing else is needed;
  `barCspSources()` lists what a future policy must allow.

Switching on: apply the migration (staging, then production) before merging; then, per environment, the settings in
both the AWS secret (the API) and Vercel. Run the backfill once members are on.

## Company assets for Figbloom Operations

What bloomHR does in ERP/HR_OPERATIONS_ASSETS_CONTRACT.md sections 2 and 3 (migration
`20261214100000_asset_events_operations.sql`, `operationsEnabled()` in `platform_events_routes.js`). HR owns its
assets; Operations shows them read-only, marked "Managed in HR".

| Event | Where | What HR does |
|---|---|---|
| `hr.asset.upserted` (sent) | trigger `assets_platform_event` on `assets` → `platform_event_outbox`, sent by `POST /api/platform/outbox/flush` | On every insert and update, in the same transaction: the whole current asset (`asset_event_payload()`): `asset_id`, `version`, tag, name, category, brand, model, serial, status, condition, location, dates as `YYYY-MM-DD`, `purchase_cost` as a decimal string, `currency` (the company profile's base currency, KES by default; null when there is no cost), `holder` (null, or `employee_id`, `employee_number`, `full_name`, `email`, `assigned_at`), `hr_url` (`<hr site>/asset?asset=<id>`, which opens the asset). Queued once per (asset, version). |
| `hr.asset.deleted` (sent) | same trigger | `{asset_id, version}` (the next version). |
| `platform.product.switched_on` (product `operations`) | `POST /api/platform/events` | Relayed to HR, with HR's own `tenant_local_id`, when Operations is switched on for the company (`{product, platform_tenant_id, switched_on_at}`; HR does not get Operations' `platform.module.enabled`). `platform_operations_enabled()`: `hr.asset.upserted` for every asset of the platform tenant's HR company, once per event id (a repeat queues nothing more). No HR company: 200, ignored. |

Nothing is queued for a company without `tenants.platform_tenant_id`, or while the switch is off. A failure to queue
never blocks saving the asset (as `hr.employee.left`); the next change or a backfill sends the whole asset again.

**Columns:** `assets.assigned_employee_id` (an employee of the same company, else refused), `assigned_at` (set when
the holder changes, cleared when nobody holds it), `version` (1 on insert, +1 on every update, whatever the client
sends). `assigned_to` stays: the asset form's employee picker fills it with "First Last (Employee Number)", as before
(notifications and the exit checklist read it); old free-text rows still display. For an old row, the holder sent is
the employee whose number is in the text's "(...)" when the company has one, else the text alone (`employee_id` null).

### The switch: `ASSET_EVENTS_ENABLED` (default off)

The trigger runs in the database, so the switch lives there, in `platform_settings` (with the HR site address used
for `hr_url`):

```sql
select public.set_asset_events_settings(true, 'https://hr.figbloom.org');   -- on (staging: https://hr-staging.figbloom.org)
select public.set_asset_events_settings(false);                              -- off (the address is kept)
```

Service role only. Sending still needs `PLATFORM_EVENTS_ENABLED=true` on the backend (the outbox flush).

### Switching on (per environment, staging first)

1. The platform's subscriptions (contract section 1): `operations` ← `hr.asset.upserted`, `hr.asset.deleted`; `hr` ←
   `platform.product.switched_on` (the platform's new relayed event).
2. Apply the migration (`docs/DATABASE_CHANGES.md`), then deploy the backend and the app.
3. Turn the switch on (above).
4. Go-live backfill, once, for companies that already have both HR and Operations:
   `select * from public.platform_backfill_assets();` (every linked company) or
   `select * from public.platform_backfill_assets('<hr tenant id>');`. Safe to run again: a second run queues nothing.
   Companies that get Operations later are covered by `platform.product.switched_on`.

## Reports for the ERP portal (ERP/REPORTS_PLATFORM_CONTRACT.md, phase 1b)

HR sends two monthly totals per company linked to the platform (`tenants.platform_tenant_id`) to
`POST /reports/observations` (metric observation contract v2), so they show on erp.figbloom.org/reports:

| Figure | What counts |
|---|---|
| `hr.people.headcount` (People, operational, cross_product) | Employees (`worker_kind = 'employee'`: not contractors, not casuals) who had started on the day (`Start Date`, else the day they were added) and not left: a `Termination Date` after the day, or none and a Status that doesn't say they left (as `employee_is_current()`). The month's last day; today for the current month. |
| `hr.payroll.cost` (Pay and payroll cost, personal, tenant only) | Gross pay plus the employer's costs on the payslips of the month's run whose country is **approved or paid** (drafts never count): Kenya NSSF and housing levy (employer shares at the month's rates) and NITA; Tanzania employer NSSF, SDL, WCF; Uganda employer NSSF. Contractors on the run count; casual pay runs don't. In the company's base currency (company profile, KES by default); USD payslips at their saved rate; pay in any other currency is left out and the figure is marked partial. Fewer than 5 people paid: sent as `insufficient_data` with no value; no approved payroll: `missing`. |

Code: `hr_reports.js` (figures to observations, revisions, sending), `hr_report_month()` and
`hr_report_observations` (migration `20261217100000_hr_reports_publisher.sql`), `scripts/backfill-hr-reports.mjs`.
Every night at 02:00 Nairobi time pg_cron calls `POST /api/platform/reports/publish` (Vault `hr_api_url` and
`platform_outbox_cron_secret`, as the outbox): the current month (provisional) and the previous month (closed from
the `HR_REPORTS_CLOSE_DAY`th). An unchanged figure is not sent again; a changed one is the next revision. Only totals
are sent; the logs show company ids and counts, never figures.

### Settings (server only)

| Name | Value |
|---|---|
| `HR_REPORTS_PUBLISH_ENABLED` | `on` to publish when pg_cron asks (anything else: 503, nothing sent) |
| `HR_REPORTS_CLOSE_DAY` | optional, 1-28, default 10: from this day of the month the previous month is sent closed |
| `PLATFORM_OUTBOX_CRON_SECRET`, `PLATFORM_API_URL`, `PLATFORM_TOKEN_URL`, `PLATFORM_CLIENT_ID`, `PLATFORM_CLIENT_SECRET` | as above (the `hr` service client, scope `platform/tenants.write`) |

### Switching on (per environment, staging first)

1. Apply the migration (`docs/DATABASE_CHANGES.md`). It schedules the nightly job; `set_platform_outbox_settings()`
   must have been run once (above), or the job does nothing.
2. Deploy the backend, then set `HR_REPORTS_PUBLISH_ENABLED=on`.
3. Backfill once: `ENV_FILE=<file with the settings> node scripts/backfill-hr-reports.mjs` (dry run: counts only),
   then the same with `--apply` (24 past months, closed, plus the current month; safe to run again).
4. Check: `select status, count(*) from hr_report_observations group by 1;` (`refused` rows have `last_error`).
