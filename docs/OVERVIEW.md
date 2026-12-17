# bloomHR: developer overview

Start here if you are new to this repo. It tells you what bloomHR is, where it runs, how to work on it and how it
fits into the Figbloom ERP. Details live in the files it links to.

## 1. What it is

bloomHR (Figbloom HR) is Figbloom's HR and payroll system for companies in East Africa. A company's HR team, managers
and finance use it to run their people, time off, pay and approvals. Every employee also gets a staff portal for their
own payslips, leave, requests and tasks. Figbloom staff use the same app as the **Figbloom console** to manage
customer companies.

- **People:** employee records, onboarding (HR and the employee each fill in their part), recruitment, contracts,
  exits, staff ID cards. See [ONBOARDING.md](ONBOARDING.md).
- **Time:** leave, holidays, attendance from door scanners, disciplinary cases.
- **Pay:** payroll for Kenya, Uganda and Tanzania with statutory deductions and returns (P10, SHA, NSSF), salary
  advances, loans, expenses, M-Pesa and bank payouts.
- **Performance and workspace:** KPIs, tasks and projects, chat and video calls, SMS and email to staff.
- **Overview:** dashboard, reports, an AI assistant over the data the person may see.
- **Approval chains** for leave, advances, loans, expenses, requisitions and exits.
- **Roles:** every screen is a module a company switches on or off per role (`src/lib/modules.ts`,
  [ROLE_PERMISSIONS_GUIDE.md](ROLE_PERMISSIONS_GUIDE.md)).

## 2. Where it runs

| Part | Production | Hosting |
|---|---|---|
| Web app (and the console) | https://hr.figbloom.org, console at `console.figbloom.org` | Vercel (`vercel.json`) |
| API | `hr-api.figbloom.org` | AWS: one EC2 server running the Docker image, stack `HrBackend-prod` in the figbloomHR-platform repo |
| Attendance, careers and door-scanner routes | served by the Vercel function `api/index.js` | Vercel. They decide by the caller's IP, so they are not on AWS yet (see the rewrites in `vercel.json`) |
| Database, storage, edge functions | `hr-db.figbloom.org` | Self-hosted Supabase on AWS, stack `HrDatabase-prod` in figbloomHR-platform |
| Account security, scanner relay, developer access | | AWS CDK app in [`infra/`](../infra/README.md) |

Staging: `hr-staging.figbloom.org` (web app on AWS CloudFront, stack `HrFrontend-staging`), `hr-api-staging` and
`hr-db-staging.figbloom.org`. Staging is off by default to save cost; it is started by hand (see the platform repo's
README, "Staging on and off").

The web app on Vercel sends `/api/*` to `https://hr-api.figbloom.org/api/*`, except the attendance, careers and
`/iclock` routes listed above.

## 3. Tech stack

- **Web app:** React 18, TypeScript, Vite, Tailwind, Radix UI (`src/`).
- **API:** Node.js 20 and Express, plain JavaScript ES modules (`app.js` and the `*_routes.js` files at the root).
- **Database:** Postgres through Supabase (auth, REST, storage, realtime, edge functions in Deno). Most business rules
  (who sees what, approval steps, limits) are enforced in the database with row-level security and triggers.
- **Tests:** Vitest, with jsdom for the web app and PGlite (in-process Postgres) for database tests.
- **Infra:** AWS CDK in TypeScript (`infra/`, its own npm package).
- **Integrations:** Amazon Cognito (Figbloom sign-in), M-Pesa (Daraja), Resend and SMTP for email, Anthropic for the
  AI assistant, Jitsi for video calls, ClamAV for upload scanning.

## 4. Repo layout

| Path | What it holds |
|---|---|
| `src/` | The web app. `pages/` (sign-in and public pages), `components/` (screens, including `Console/` for the console and `Layout/FigbloomBar.tsx`), `lib/` (business logic: payroll in `lib/payroll/countries/`, statutory calculations, modules), `contexts/`, `hooks/`, `services/` |
| `app.js` | Builds the Express app and mounts every router |
| `*_routes.js`, `hr_reports.js`, `platform_*.js` | API routes. `platform_*` talk to the Figbloom platform and other products |
| `api_server.js` | The API as an always-on server (AWS). Health check at `/healthz` |
| `api/index.js` | The same API as a Vercel function (no M-Pesa) |
| `safaricom.js` | The full backend for local use, with M-Pesa and the payroll payment workers (`npm start`) |
| `supabase/migrations/` | Database schema, one timestamped SQL file per change. `supabase/archive/` is old SQL: never run it |
| `supabase/functions/` | Edge functions: notification emails, invites, birthday SMS |
| `supabase/tests/`, `tests/` | Database tests and API tests. Web app tests sit next to their files in `src/` |
| `scripts/` | Database apply script, type-check ratchet, one-off platform and data scripts |
| `infra/` | AWS CDK for account security, threat detection, scanner relay and developer access |
| `docs/` | Guides and runbooks (see Further reading) |
| `bank_providers/`, `proto/` | Bank payout providers; gRPC definitions for Operations asset lookups |

## 5. Running it locally

You need Node.js 20. For a local database you also need Docker and the Supabase CLI.

```bash
npm ci
cp .env.tenant.template .env.tenant   # fill in what you need; the file's comments explain each one
supabase start                        # local database built from supabase/migrations
npm run dev:tenant                    # web app on http://localhost:3003, plus the API
```

`npm run dev` runs Vite and the API with `.env` instead of `.env.tenant`.

**Settings** (names only; see `.env.tenant.template` and `.env.mpesa.template`):

- Web app build (`VITE_`): `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `VITE_SUPABASE_FUNCTION_URL`,
  `VITE_API_URL`, `VITE_FIGBLOOM_BAR`, `VITE_FIGBLOOM_PORTAL_URL`, `VITE_JITSI_DOMAIN`, `VITE_VPAAS_MAGIC_COOKIE`.
- API core: `SUPABASE_SERVICE_ROLE_KEY`, `PORT`, `CORS_ORIGIN`, `SITE_URL`, `RESEND_API_KEY`, `SMTP_*`,
  `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL`, `ANTHROPIC_ASSISTANT_MODEL`.
- M-Pesa and payouts: `MPESA_*`, `BANK_PAYOUT_PROVIDER`, `PAYROLL_*`.
- Figbloom platform: `PLATFORM_API_URL`, `PLATFORM_TOKEN_URL`, `PLATFORM_CLIENT_ID`, `PLATFORM_CLIENT_SECRET`,
  `PLATFORM_WEBHOOK_SECRET`, `PLATFORM_OUTBOX_CRON_SECRET`, `PLATFORM_EVENTS_*`, `PLATFORM_HANDOFF_*`, and the
  switches `PLATFORM_MEMBERS_ENABLED`, `PLATFORM_SETUP_FROM_PROFILE`, `FIGBLOOM_BAR`.
- Server-only settings named in code headers, not in the template: `COGNITO_SIGN_IN` and the `COGNITO_*` /
  `HR_SIGNIN_*` / `HR_CONSOLE_*` names (`cognito_routes.js`), `HR_REPORTS_PUBLISH_ENABLED` and
  `HR_REPORTS_CLOSE_DAY` (`hr_reports.js`), `CLAMD_HOST` and `CLAMD_PORT` (`api_server.js`).

Switches read "on", "true", "yes" or "1" as on; anything else is off (`switches.js`). Most platform features are off
unless switched on, so the app works locally without the platform.

To open the console locally, add `?console=1` to any page (`npm run dev` only; `?console=0` turns it off).

## 6. Tests and checks

| Command | What it does |
|---|---|
| `npm test` | All tests (Vitest): web app, API, and database tests that run every migration in PGlite |
| `npm run lint` | ESLint |
| `npm run typecheck` | TypeScript against `scripts/types-baseline.json`: fails only if a change adds type errors |
| `npm run build` | Production build of the web app |
| `cd infra && npm ci && npm test && npm run synth` | The infra package's checks |

CI ([`.github/workflows/ci.yml`](../.github/workflows/ci.yml)) runs on pull requests into `main`: lint, typecheck,
build, the tests in 6 shards, and the infra build, tests and synth. A final job called `build` passes only when all of
them pass; branch protection requires it.

## 7. Branches and deploying

- **`main` is production.** Everything lands through a pull request. No force pushes, no direct pushes. The general
  branch flow (feature branch, your dev branch, then a PR to `main` that Mike approves) is in
  [CONTRIBUTING.md](../CONTRIBUTING.md).
- **Web app:** Vercel publishes `main` within a minute of a merge.
- **API:** every push to `main` builds the image `figbloom/hr-backend:<short sha>` and pushes it to ECR
  ([`.github/workflows/image.yml`](../.github/workflows/image.yml)). Deploying is separate: run the **Image** workflow
  by hand on `main` (Actions > Image > Run workflow), with a tag or empty for that commit. It waits for the
  `aws-production` GitHub environment, then runs `/opt/figbloom/app/deploy.sh <tag>` on the API server through AWS SSM.
  Rolling back is deploying an older tag.
- **Database:** developers don't apply migrations to staging or production. Mike (or whoever has AWS access) runs
  `scripts/apply-db-changes.ps1` from the PR's branch **before** the PR merges; production takes a backup first. Every
  migration must also work with the app as it is before the PR, because the app deploys within a minute of merging.
  Say "Database change" at the top of the PR description. See [DATABASE_CHANGES.md](DATABASE_CHANGES.md).
- **Infra (`infra/`):** deployed by hand with `npx cdk deploy`, after `npm run diff` (see `infra/README.md`).

## 8. How it fits the Figbloom ERP

The ERP is several Figbloom products that share one sign-in and one bar across the top. The ERP portal
(erp.figbloom.org, repo figbloom-erp-portal) is where a customer sees their companies and products. The shared AWS
setup and the Figbloom platform API live in the **figbloomHR-platform** repo. The contracts between products are in
the ERP repo (`ERP/*.md`); the code names the contract it implements at the top of each file.

| Piece | What bloomHR does | Where | Contract |
|---|---|---|---|
| Sign-in | "Sign in with Figbloom" through Cognito. bloomHR keeps its own Supabase sessions; Cognito only proves who someone is. Customers pool for the app, staff pool for the console. Behind `COGNITO_SIGN_IN` | `cognito_routes.js`, `src/pages/FigbloomCallback.tsx` | `HR_COGNITO_CONTRACT.md` |
| Figbloom bar | Draws the portal's bar above HR's header. Behind `FIGBLOOM_BAR` (API) and `VITE_FIGBLOOM_BAR` (web app) | `figbloom_bar_routes.js`, `src/lib/figbloomBar.ts` | `PORTAL_CONTRACT.md` 5 |
| Platform events | Receives signed events at `/api/platform/events` (for example `platform.module.enabled`, `schools.staff.*`, `fleet.staff.*`). Sends its own (`hr.employee.left`, `hr.leave.*`) from an outbox flushed by pg_cron | `platform_events_routes.js`, [PLATFORM_EVENTS.md](PLATFORM_EVENTS.md) | `SCHOOLS_HR_PHASE1_CONTRACT.md`, `FLEET_HR_CONTRACT.md`, `PROPERTY_HR_CONTRACT.md`, `MINISTRY_HR_CONTRACT.md` |
| One-click sign-in from other products | Redeems a platform handoff code at `/api/platform/handoff` | `platform_handoff_routes.js` | `SCHOOLS_HR_HANDOFF_CONTRACT.md` |
| Own HR details inside other products | `/api/integrations/my-hr`, called by the Schools, Fleet and Property backends | `my_hr_routes.js` | `SCHOOLS_HR_PHASE2_CONTRACT.md`, `FLEET_HR_CONTRACT.md` |
| Reports | Sends two monthly figures per linked company to the platform (`POST /reports/observations`): `hr.people.headcount` and `hr.payroll.cost`. Totals only, no names. pg_cron job `platform-reports-publish` calls `/api/platform/reports/publish` nightly at 02:00 Nairobi time. Off unless `HR_REPORTS_PUBLISH_ENABLED` is on. Past months: `scripts/backfill-hr-reports.mjs` | `hr_reports.js`, migration `20261217100000_hr_reports_publisher.sql` | `REPORTS_PLATFORM_CONTRACT.md` |
| Company members | Reports people to the platform, behind `PLATFORM_MEMBERS_ENABLED` | `platform_members.js` | `PORTAL_CONTRACT.md` |
| Operations assets | Reads company assets from Operations over gRPC for the exit checklist | `operations_assets_routes.js`, `proto/` | `HR_OPERATIONS_ASSETS_CONTRACT.md` |
| Console | Figbloom staff manage HR companies, organisations and other products' companies | `src/components/Console/`, `platform_*_routes.js` | `SCHOOLS_CONSOLE_CONTRACT.md` and others |

## 9. Settings and secrets

- **API on AWS:** one JSON secret in AWS Secrets Manager, `figbloom/hr-backend/settings` (output `SettingsSecret` of
  `HrBackend-<env>`). After changing it, redeploy the current tag to restart the container.
- **Database server:** `figbloom/hr-database/keys` (Supabase URL and keys, written by the server) and
  `figbloom/hr-database/function-settings` (edge function settings such as `RESEND_API_KEY`, `EMAIL_FROM`, `APP_URL`).
- **Platform webhook signing secret:** `figbloom/platform/webhook/hr`, copied into HR's `PLATFORM_WEBHOOK_SECRET`.
- **Vercel:** the web app's `VITE_` settings and the Vercel function's settings are environment variables in the
  Vercel project.
- **pg_cron jobs** read their URL and secret from Supabase Vault (for example `hr_api_url`,
  `platform_outbox_cron_secret`).
- **GitHub:** repository variables `AWS_BUILD_ROLE_ARN` and `AWS_DEPLOY_ROLE_ARN` (role ARNs, not secrets).

Never commit a `.env` file; `.gitignore` excludes them. Only the `*.template` files belong in git.

## 10. Gotchas

- **The database goes first.** Vercel publishes `main` within a minute, so a migration must be applied before its PR
  merges, and must not break the app as it was before the PR. Never edit a migration already applied anywhere; add a
  new one.
- **No Supabase Cloud.** The database moved to self-hosted Supabase on AWS on 31 October 2026. Don't run
  `supabase db push` or `supabase functions deploy` against the old Cloud project.
- **`apply-db-changes.ps1 -Ref figbloom/<branch>`** expects a git remote named `figbloom`. If your remote is
  `origin`, pass `origin/<branch>`.
- **Three backend entry points.** `api_server.js` (AWS), `api/index.js` (Vercel) and `safaricom.js` (local, with M-Pesa
  and the payment workers). A route added in `app.js` reaches all three. M-Pesa is mounted only where `safaricom.js`
  passes it in.
- **Upload scanning only runs where `CLAMD_HOST` is set.** Without it, uploaded files stay hidden from everyone but
  their uploader.
- **Typecheck uses a baseline.** Existing errors are recorded in `scripts/types-baseline.json`; only new ones fail.
- **Most rules are in the database.** Changing a screen is rarely enough to change who may do what; look for the RLS
  policy or trigger in `supabase/migrations/`.
- **Platform features are behind switches** that default to off. If something "does nothing" locally, check its
  switch.
- **Stay safe.** If you see a config file with a long run of spaces ending in code like `global['!']=...`, an
  unexpected `.vscode/tasks.json`, or `.env` missing from `.gitignore`, stop and tell Mike
  ([CONTRIBUTING.md](../CONTRIBUTING.md#staying-safe)).
- **Stale files.** `fly.toml` and the comments at the top of the `Dockerfile` date from hosting on Fly.io. The
  Dockerfile is still the image CI builds; on AWS the server overrides its start command with `node api_server.js`.

## 11. Further reading

- [README.md](../README.md): what the product does, in short.
- [CONTRIBUTING.md](../CONTRIBUTING.md): branches, pull requests and staying safe.
- [DATABASE_CHANGES.md](DATABASE_CHANGES.md): how migrations reach staging and production.
- [PLATFORM_EVENTS.md](PLATFORM_EVENTS.md): events with the other Figbloom products.
- [ONBOARDING.md](ONBOARDING.md): employee onboarding and the statutory returns.
- [ROLE_PERMISSIONS_GUIDE.md](ROLE_PERMISSIONS_GUIDE.md): roles and modules.
- [MULTI_TENANCY_RFC.md](MULTI_TENANCY_RFC.md), [MULTI_TENANCY_IMPLEMENTATION.md](MULTI_TENANCY_IMPLEMENTATION.md),
  [TENANT_SETUP_GUIDE.md](TENANT_SETUP_GUIDE.md): how companies are kept apart.
- [FINANCE_BILL_RUNBOOK.md](FINANCE_BILL_RUNBOOK.md): changing statutory rates.
- M-Pesa: [MPESA_USER_GUIDE.md](MPESA_USER_GUIDE.md), [MPESA_DEBUGGING_GUIDE.md](MPESA_DEBUGGING_GUIDE.md) and the
  other `MPESA_*` and `TRANSACTION_STATUS_*` guides.
- [LANDING_PAGE.md](LANDING_PAGE.md): the public landing page.
- [infra/README.md](../infra/README.md): AWS account security and developer access.
- The figbloomHR-platform repo's README: the AWS stacks for the API, the database and the Figbloom platform.
