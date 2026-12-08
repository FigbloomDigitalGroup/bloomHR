// admin_routes.js - user administration that needs the Supabase service-role key.
// The key lives only here (server side); the browser calls these endpoints with its
// own session token and the caller's role is verified before anything runs.
import express from "express";
import dotenv from "dotenv";
import { createClient } from "@supabase/supabase-js";
import { switchOn } from "./switches.js";

dotenv.config({ path: process.env.ENV_FILE || ".env" });

const router = express.Router();

const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

const admin =
  supabaseUrl && serviceKey
    ? createClient(supabaseUrl, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } })
    : null;

// The seven system roles: user_profiles.role is always one of them. A company's own roles (company_roles, FIG-827) are
// each based on one of these, and picking one sets both the company role and this base role.
const ROLES = ["ADMIN", "HR", "CHECKER", "MANAGER", "REGIONAL", "OPERATIONS", "STAFF"];
// modules only a role based on ADMIN may hold (admin_only_modules() in migration 20261019700000)
const ADMIN_ONLY_MODULES = ["settings", "role-permissions"];
// ...and those a role based on STAFF may not hold (staff_restricted_modules(), as widened by the roles-by-modules
// migration); task modules are allowed
const STAFF_RESTRICTED_MODULES = [
  "payroll",
  "salaryadmin",
  "mpesa-zap",
  "adminconfirm",
  "assign-managers",
  "hr-lifecycle",
  "loans",
  "approve-exits",
  "sign-in-security",
  "hr-admin",
];
const moduleAllowedForBase = (base, m) =>
  base === "ADMIN" || (!ADMIN_ONLY_MODULES.includes(m) && (base !== "STAFF" || !STAFF_RESTRICTED_MODULES.includes(m)));
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATUSES = ["ACTIVE", "SUSPENDED", "DEACTIVATED"];
const LOCATION_ROLES = ["REGIONAL", "MANAGER", "OPERATIONS", "STAFF"];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_PASSWORD_LENGTH = 6;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Supabase Auth ban durations for each account status.
const banDuration = (status) => (status === "ACTIVE" ? "none" : status === "SUSPENDED" ? "876000h" : "permanent");

// Tells the Figbloom platform who is in the company (platform_members.js, ERP/PORTAL_CONTRACT.md 4.2), when
// PLATFORM_MEMBERS_ENABLED is on. Never waited for, and it never fails the action: a failure is logged there.
const reportingMembers = () => switchOn(process.env.PLATFORM_MEMBERS_ENABLED);
function reportToPlatform(args) {
  if (!reportingMembers()) return;
  import("./platform_members.js")
    .then((m) => m.reportMember(args))
    .catch((err) => console.error("[platform/members]", err?.message || err));
}

// Verifies the bearer token and loads the caller's role and tenant from user_profiles.
// user_metadata is user-editable, so it is never trusted for authorization. Every query below
// runs with the service-role key (no RLS), so tenant isolation is enforced here, in code: each
// handler is scoped to caller.tenantId (docs/MULTI_TENANCY_RFC.md, section 4).
// A company Figbloom has not approved (pending, rejected) or has suspended can't act through the API either
// (migration 20261029100000_platform_organisations.sql); `anyCompanyStatus` is for signing in itself (two-step codes).
async function authenticate(req, { anyCompanyStatus = false } = {}) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!token) throw new HttpError(401, "Missing bearer token");

  const { data, error } = await admin.auth.getUser(token);
  if (error || !data?.user) throw new HttpError(401, "Invalid or expired session");

  const { data: profile, error: profileError } = await admin
    .from("user_profiles")
    .select("role, account_status, tenant_id, company_role_id, tenants(status)")
    .eq("user_id", data.user.id)
    .maybeSingle();
  if (profileError) throw new HttpError(500, "Could not verify caller role");
  if (!profile || !profile.tenant_id || (profile.account_status && profile.account_status !== "ACTIVE")) {
    throw new HttpError(403, "Forbidden");
  }
  const companyStatus = profile.tenants?.status;
  if (!anyCompanyStatus && companyStatus && companyStatus !== "active") {
    throw new HttpError(403, companyStatus === "pending" ? "Your company is waiting for approval" : "Your company is not active");
  }
  return {
    id: data.user.id,
    email: data.user.email,
    role: profile.role,
    tenantId: profile.tenant_id,
    companyRoleId: profile.company_role_id || null,
  };
}

// One of the caller's company's roles, or null. Only ever the caller's own company.
async function loadCompanyRole(tenantId, companyRoleId) {
  if (!companyRoleId || !UUID_RE.test(String(companyRoleId))) return null;
  const { data, error } = await admin
    .from("company_roles")
    .select("id, tenant_id, role_key, name, base_role, is_system, active")
    .eq("id", companyRoleId)
    .eq("tenant_id", tenantId)
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

// The modules a role gives in a company (role_modules() in the database): a custom role's own, never more than its
// base role may hold; otherwise the role's.
async function roleModules(tenantId, role, companyRoleId) {
  const custom = companyRoleId ? await loadCompanyRole(tenantId, companyRoleId) : null;
  const useCustom = custom && !custom.is_system && custom.base_role === role;
  const { data, error } = await admin
    .from("role_permissions")
    .select("permissions")
    .eq("tenant_id", tenantId)
    .eq("role_name", useCustom ? custom.role_key : role)
    .maybeSingle();
  if (error) throw new HttpError(500, "Could not verify permissions");
  const granted = Array.isArray(data?.permissions) ? data.permissions : [];
  return useCustom ? granted.filter((m) => moduleAllowedForBase(custom.base_role, m)) : granted;
}

// The caller's modules from their role (an administrator has every module: check caller.role === "ADMIN" first).
const callerModules = (caller) => roleModules(caller.tenantId, caller.role, caller.companyRoleId);

/**
 * Does the caller's role include one of these modules (the same permissions the app uses to show or hide screens,
 * edited under Role & Permissions)? The administrator (base role ADMIN) always does. A company's own role (FIG-827)
 * gives its own modules. Scoped to the caller's own tenant. Shared through authz.js.
 */
async function callerHasModule(caller, modules) {
  if (caller.role === "ADMIN") return true;
  const granted = await callerModules(caller);
  return modules.some((m) => granted.includes(m));
}

// Wraps a handler with auth, a module check (the caller's role must include one of `modules`) and uniform error
// handling. Access follows the company's Role & Permissions settings, never the role's name.
const guard = (modules, handler) => async (req, res) => {
  try {
    if (!admin) throw new HttpError(500, "Admin API is not configured (SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY)");
    const caller = await authenticate(req);
    if (!(await callerHasModule(caller, modules))) throw new HttpError(403, "Forbidden");
    await handler(req, res, caller);
  } catch (err) {
    const status = err instanceof HttpError ? err.status : err.status && err.status < 500 ? err.status : 500;
    if (status >= 500) console.error("[admin]", err);
    res.status(status).json({ error: err.message || "Request failed" });
  }
};

const normalizeEmail = (value) => String(value || "").trim().toLowerCase();

async function listAllAuthUsers() {
  const users = [];
  const perPage = 1000;
  for (let page = 1; ; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage });
    if (error) throw error;
    users.push(...data.users);
    if (data.users.length < perPage) break;
  }
  return users;
}

const toUserView = (user, profile) => ({
  id: user.id,
  email: user.email,
  role: profile?.role || user.user_metadata?.role || "STAFF",
  company_role_id: profile?.company_role_id || null,
  role_name: profile?.role_name || null,
  account_status:
    profile?.account_status ||
    user.user_metadata?.account_status ||
    (!user.banned_until && user.email_confirmed_at ? "ACTIVE" : "DEACTIVATED"),
  last_sign_in_at: user.last_sign_in_at,
  created_at: user.created_at,
  location: user.user_metadata?.location || null,
  branch: user.user_metadata?.branch || null,
  user_metadata: user.user_metadata,
});

// Records the person's role and status in ONE company. memberships is the source of truth (a login can belong to
// several companies); a database trigger mirrors it into user_profiles, the row the access rules read, when this
// is the company the person is currently working in (or their first). Never writes another company's membership.
// `companyRoleId` (undefined = leave it as it is) is the company role, whose base role `role` must be.
async function syncProfile(userId, role, accountStatus, tenantId, companyRoleId) {
  const row = { user_id: userId, tenant_id: tenantId, role, account_status: accountStatus };
  if (companyRoleId !== undefined) row.company_role_id = companyRoleId;
  const write = () => admin.from("memberships").upsert(row, { onConflict: "user_id,tenant_id" });
  await withAdminLockRetry(write);
}

// A membership write that met the platform's company Admin change at the same moment can end in a deadlock
// (40P01): tried once more; still failing, or refused as the last administrator, it is a 409 the person can act on.
async function withAdminLockRetry(write) {
  let { error } = await write();
  if (error?.code === "40P01") ({ error } = await write());
  if (!error) return;
  if (error.code === "40P01") throw new HttpError(409, "Someone else changed this company's administrators at the same moment. Try again.");
  throw lastAdminRefusal(error) || error;
}

// The database never lets a platform-linked company lose its last active administrator (migration 20261208200000,
// serialised with the platform's company Admin changes): that refusal is a 409 the person can act on.
function lastAdminRefusal(error) {
  return error?.hint === "last_admin" ? new HttpError(409, error.message) : null;
}

// True when the person is an active member of some company other than `tenantId`: suspending them in one
// company must not ban the login they still use for another.
async function hasOtherActiveMembership(userId, tenantId) {
  const { data, error } = await admin
    .from("memberships")
    .select("tenant_id")
    .eq("user_id", userId)
    .eq("account_status", "ACTIVE");
  if (error) throw error;
  return data.some((m) => m.tenant_id !== tenantId);
}

// True when the login also belongs to a company other than `tenantId` (any status). Its email and password belong
// to the whole login, so one company's admin must not change them.
async function belongsToOtherCompany(userId, tenantId) {
  const { data, error } = await admin.from("memberships").select("tenant_id").eq("user_id", userId);
  if (error) throw error;
  return data.some((m) => m.tenant_id !== tenantId);
}

// Reactivating a login does not bring back someone whose employee record says they have left: the sign-in check
// signs them straight out again ("Your employment account has been deactivated"), and an open exit keeps refusing
// their payslips. Refuse, and say what does bring them back: Bring back on their exit, or clearing the termination
// on their employee record when no exit is open.
async function assertHasNotLeft(tenantId, email) {
  if (!email) return;
  const { data: employees, error } = await admin
    .from("employees")
    .select('"Employee Number", "First Name", "Last Name", "Status", "Termination Date"')
    .eq("tenant_id", tenantId)
    .ilike('"Work Email"', String(email).replace(/[\\%_]/g, "\\$&"));
  if (error) throw error;
  const today = new Date().toISOString().slice(0, 10);
  const left = (employees || []).find((e) => {
    const ended = String(e["Termination Date"] || "").slice(0, 10);
    return ["terminated", "inactive"].includes(String(e.Status || "").toLowerCase()) || (ended && ended < today);
  });
  if (!left) return;
  const name = [left["First Name"], left["Last Name"]].filter(Boolean).join(" ") || left["Employee Number"];
  const { data: exits, error: exitError } = await admin
    .from("employee_exits")
    .select("id")
    .eq("tenant_id", tenantId)
    .eq("employee_number", left["Employee Number"])
    .in("status", ["approved", "clearance"])
    .limit(1);
  if (exitError) throw exitError;
  throw new HttpError(
    409,
    exits?.length
      ? `${name} has left through an exit, so reactivating their login won't let them sign in. Open HR Lifecycle > Exits, find their exit and choose Bring back: that restores their employee record and their login together.`
      : `${name}'s employee record says they have left, so reactivating their login won't let them sign in. Open Employees > Manage > Edit Employee, clear their Termination Date and save, then reactivate their login.`
  );
}

// The target of a by-id operation must belong to the caller's tenant. A user in another tenant
// is reported as "not found" so the endpoint does not reveal that they exist.
async function loadTenantProfile(userId, caller) {
  const { data, error } = await admin
    .from("memberships")
    .select("role, account_status, tenant_id, company_role_id")
    .eq("user_id", userId)
    .eq("tenant_id", caller.tenantId)
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new HttpError(404, "User not found");
  return data;
}

// Ids of every login in the caller's tenant, with their profile.
async function tenantProfiles(caller) {
  const { data, error } = await admin
    .from("memberships")
    .select("user_id, role, account_status, company_role_id")
    .eq("tenant_id", caller.tenantId);
  if (error) throw error;
  // the company's own role names, looked up only when someone holds one
  if (data.some((p) => p.company_role_id)) {
    const { data: roles, error: rolesError } = await admin.from("company_roles").select("id, name").eq("tenant_id", caller.tenantId);
    if (rolesError) throw rolesError;
    const names = new Map((roles || []).map((r) => [r.id, r.name]));
    for (const p of data) if (p.company_role_id) p.role_name = names.get(p.company_role_id) || null;
  }
  return new Map(data.map((p) => [p.user_id, p]));
}

/**
 * The role a request asks for: { role, companyRoleId, custom } where companyRoleId is null for a system role. A
 * company role (company_role_id) must be one of the caller's company's, switched on; its base role is the role.
 */
async function resolveRequestedRole(caller, body) {
  if (body?.company_role_id === undefined || body.company_role_id === null || body.company_role_id === "") {
    return body?.role === undefined ? null : { role: body.role, companyRoleId: null, custom: null };
  }
  const custom = await loadCompanyRole(caller.tenantId, body.company_role_id);
  if (!custom || !custom.active) throw new HttpError(400, "Unknown role");
  return { role: custom.base_role, companyRoleId: custom.is_system ? null : custom.id, custom: custom.is_system ? null : custom };
}

/**
 * May the caller give (or manage someone holding) this role? Exactly user_may_grant() in the database: the
 * administrator (base role ADMIN) may give any role; anyone else needs "Invite people", may give only roles based on
 * STAFF, and a company's own role only when they hold every one of its modules themselves.
 * `role` is the base role; `custom` the company's own role (a company_roles row, not a system one) or null.
 */
async function assertMayGrant(caller, { role, custom }) {
  if (caller.role === "ADMIN") return;
  const mine = await callerModules(caller);
  if (!mine.includes("invite-people")) throw new HttpError(403, "Forbidden");
  if (role !== "STAFF") throw new HttpError(403, "Only an administrator can give this role");
  if (custom) {
    const theirs = await roleModules(caller.tenantId, role, custom.id);
    if (!theirs.every((m) => mine.includes(m))) throw new HttpError(403, "You cannot give a role access you do not have yourself");
  }
}

// The company's own role a person holds (null for a system role or none).
async function heldCustomRole(caller, profile) {
  if (!profile?.company_role_id) return null;
  const held = await loadCompanyRole(caller.tenantId, profile.company_role_id);
  return held && !held.is_system ? held : null;
}

function validateFields({ email, role, account_status, password }, { requireAll }) {
  if (email !== undefined && !EMAIL_RE.test(email)) throw new HttpError(400, "A valid email is required");
  if (role !== undefined && !ROLES.includes(role)) throw new HttpError(400, `role must be one of ${ROLES.join(", ")}`);
  if (account_status !== undefined && !STATUSES.includes(account_status)) {
    throw new HttpError(400, `account_status must be one of ${STATUSES.join(", ")}`);
  }
  if (password !== undefined && String(password).length < MIN_PASSWORD_LENGTH) {
    throw new HttpError(400, `Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }
  if (requireAll && (!email || !password || !role)) throw new HttpError(400, "email, password and role are required");
}

// GET /api/admin/users - every auth user with role/status ("Role permissions", which only roles based on ADMIN hold)
router.get(
  "/users",
  guard(["role-permissions"], async (_req, res, caller) => {
    const [users, byId] = await Promise.all([listAllAuthUsers(), tenantProfiles(caller)]);
    res.json({ users: users.filter((u) => byId.has(u.id)).map((u) => toUserView(u, byId.get(u.id))) });
  })
);

// GET /api/admin/auth-users - slim id/email/metadata list for sign-up matching ("Invite people")
router.get(
  "/auth-users",
  guard(["invite-people"], async (_req, res, caller) => {
    const [users, byId] = await Promise.all([listAllAuthUsers(), tenantProfiles(caller)]);
    res.json({
      users: users.filter((u) => byId.has(u.id)).map((u) => ({ id: u.id, email: u.email, user_metadata: u.user_metadata })),
    });
  })
);

// POST /api/admin/users - create a login ("Invite people"; the role given follows assertMayGrant)
router.post(
  "/users",
  guard(["invite-people"], async (req, res, caller) => {
    const { account_status = "ACTIVE", location, branch } = req.body || {};
    // With Figbloom sign-in (ERP/HR_COGNITO_CONTRACT.md section 2) an admin never chooses someone's password: the person
    // gets "Set your password" by email and chooses it themselves (figbloom_accounts.js)
    const accounts = await import("./figbloom_accounts.js");
    const figbloom = accounts.cognitoSignInEnabled();
    const password = figbloom ? undefined : req.body?.password;
    const requested = await resolveRequestedRole(caller, req.body);
    const role = requested?.role;
    const email = normalizeEmail(req.body?.email);
    validateFields({ email, role, account_status, password }, { requireAll: !figbloom });
    if (figbloom && (!email || !role)) throw new HttpError(400, "email and role are required");
    await assertMayGrant(caller, requested);

    const user_metadata = {
      role,
      account_status,
      ...(LOCATION_ROLES.includes(role) && location ? { location } : {}),
      ...(branch ? { branch } : {}),
    };
    const { data, error } = await admin.auth.admin.createUser({
      email,
      password: figbloom ? accounts.randomPassword() : password,
      email_confirm: true,
      user_metadata,
      ...(account_status !== "ACTIVE" ? { ban_duration: banDuration(account_status) } : {}),
    });
    if (error) {
      const exists = error.status === 422 || /already (been )?registered/i.test(error.message);
      throw new HttpError(exists ? 409 : 400, error.message);
    }
    try {
      await syncProfile(data.user.id, role, account_status, caller.tenantId, requested.companyRoleId);
    } catch (profileErr) {
      // Don't leave a login that can never pass the role check.
      await admin.auth.admin.deleteUser(data.user.id);
      throw profileErr;
    }
    let figbloomAccount = null;
    if (figbloom) {
      try {
        // their Figbloom account: a new one is ready for "Forgot password" from the start (the platform gives it an
        // unknown password and a verified email); an existing one (another company, another product, or added here
        // before) keeps its password, and they simply sign in with it
        const account = await accounts.figbloomAccounts.ensure({ email, name: req.body?.full_name || req.body?.name });
        const linked = await accounts.figbloomAccounts.link(data.user.id, account.sub, { madeHere: account.created });
        if (linked === "taken") throw new HttpError(409, "This person's Figbloom account is already connected to another login. Ask Figbloom support.");
        const site = String(process.env.SITE_URL || "").trim().replace(/\/+$/, "");
        // the company's name in the email: best effort, the email goes either way
        let company = null;
        try {
          const { data: tenant } = await admin.from("tenants").select("name").eq("id", caller.tenantId).maybeSingle();
          company = tenant?.name || null;
        } catch {
          company = null;
        }
        const send = process.env.RESEND_API_KEY
          ? async ({ to, subject, html, text }) => {
              const { Resend } = await import("resend");
              const { error: sendError } = await new Resend(process.env.RESEND_API_KEY).emails.send({
                from: process.env.SMTP_FROM || "Figbloom HR <onboarding@resend.dev>",
                to,
                subject,
                html,
                text,
              });
              if (sendError) throw new Error(sendError.message || "Resend refused the message");
            }
          : undefined;
        // Everyone added hears about it. A new account: "Set your password" (a one-time link to /update-password,
        // whose page sets the Figbloom password, cognito_routes.js). An existing one: "You've been added", pointing to
        // sign-in and "Forgot password". Adding someone again simply sends it again.
        if (account.created) await accounts.sendSetPasswordEmail({ db: admin, email, company, site, send });
        else await accounts.sendAddedEmail({ email, company, site, send });
        figbloomAccount = { created: account.created };
      } catch (accountErr) {
        // why an add failed, for support: the admin sees the message, and nothing else would record it
        console.error("[admin] adding a person failed:", accountErr?.status || "", accountErr?.message || accountErr);
        // don't leave a login that can never sign in
        await admin.auth.admin.deleteUser(data.user.id);
        if (accountErr instanceof accounts.FigbloomAccountError) throw new HttpError(accountErr.status, accountErr.message);
        throw accountErr;
      }
    }
    reportToPlatform({ tenantId: caller.tenantId, userId: data.user.id });
    res.status(201).json({
      ...(figbloomAccount ? { figbloom: figbloomAccount } : {}),
      user: toUserView(data.user, { role, account_status, company_role_id: requested.companyRoleId, role_name: requested.custom?.name }),
    });
  })
);

// PATCH /api/admin/users/:id - change email/role/status/location/branch/password ("Invite people", for people
// holding a role the caller could give, and only to such a role)
router.patch(
  "/users/:id",
  guard(["invite-people"], async (req, res, caller) => {
    const { id } = req.params;
    const { password, account_status, location, branch } = req.body || {};
    const requested = await resolveRequestedRole(caller, req.body);
    const role = requested?.role;
    const email = req.body?.email === undefined ? undefined : normalizeEmail(req.body.email);
    validateFields({ email, role, account_status, password }, { requireAll: false });
    const { cognitoSignInEnabled } = await import("./figbloom_accounts.js");
    if (cognitoSignInEnabled()) {
      // the password and the email belong to the person's Figbloom account now (ERP/HR_COGNITO_CONTRACT.md)
      if (password !== undefined) {
        throw new HttpError(409, 'People set their own password now. Send them a password reset email, or they use "Forgot password" on the Figbloom sign-in page.');
      }
      if (email !== undefined) throw new HttpError(409, "Email addresses can't be changed here while Figbloom sign-in is being introduced. Ask Figbloom support.");
    }

    const currentProfile = await loadTenantProfile(id, caller);
    const { data: existing, error: getError } = await admin.auth.admin.getUserById(id);
    if (getError || !existing?.user) throw new HttpError(404, "User not found");
    const current = existing.user;

    const currentRole = currentProfile?.role || current.user_metadata?.role || "STAFF";
    // the role they hold now and the one they are given must both be roles the caller may give (as
    // assign_company_role() in the database): nobody manages someone with access they could not hand out themselves
    if (caller.role !== "ADMIN") await assertMayGrant(caller, { role: currentRole, custom: await heldCustomRole(caller, currentProfile) });
    const nextRole = role ?? currentRole;
    if (requested) await assertMayGrant(caller, requested);
    const roleChanges =
      !!requested && (role !== currentRole || (requested.companyRoleId || null) !== (currentProfile?.company_role_id || null));

    if (id === caller.id && (roleChanges || (account_status && account_status !== "ACTIVE"))) {
      throw new HttpError(400, "You cannot change your own role or deactivate your own account");
    }

    const nextStatus = account_status ?? currentProfile?.account_status ?? current.user_metadata?.account_status ?? "ACTIVE";
    const user_metadata = {
      ...current.user_metadata,
      role: nextRole,
      account_status: nextStatus,
      updated_at: new Date().toISOString(),
    };
    if (role !== undefined || location !== undefined) {
      if (LOCATION_ROLES.includes(nextRole)) {
        if (location !== undefined) user_metadata.location = location || null;
      } else {
        user_metadata.location = null;
      }
    }
    if (branch !== undefined) user_metadata.branch = branch || null;

    if ((email !== undefined || password !== undefined) && (await belongsToOtherCompany(id, caller.tenantId))) {
      throw new HttpError(409, "This person also belongs to another company, so their email and password can only be changed by themselves (use Forgot password).");
    }

    if (account_status === "ACTIVE" && currentProfile?.account_status !== "ACTIVE") {
      await assertHasNotLeft(caller.tenantId, current.email);
    }

    const update = { user_metadata };
    if (email !== undefined) update.email = email;
    if (password !== undefined) update.password = password;
    // A ban applies to the whole login, so only ban when this was their last active company.
    if (account_status !== undefined) {
      const keepsLoginElsewhere = account_status !== "ACTIVE" && (await hasOtherActiveMembership(id, caller.tenantId));
      update.ban_duration = keepsLoginElsewhere ? "none" : banDuration(account_status);
    }

    // the membership first: the database may refuse it (the company's last administrator), and then the login must be
    // left as it was; if the login can't be updated after it, the membership goes back to what it was
    await syncProfile(id, nextRole, nextStatus, caller.tenantId, requested ? requested.companyRoleId : undefined);
    const { data, error } = await admin.auth.admin.updateUserById(id, update);
    if (error) {
      await syncProfile(id, currentRole, currentProfile?.account_status ?? "ACTIVE", caller.tenantId,
        requested ? currentProfile?.company_role_id ?? null : undefined).catch((undoErr) =>
        console.error("[admin] could not put the membership back after the login update failed:", undoErr?.message || undoErr));
      throw new HttpError(error.status === 422 ? 409 : 400, error.message);
    }
    reportToPlatform({ tenantId: caller.tenantId, userId: id });
    res.json({
      user: toUserView(data.user, {
        role: nextRole,
        account_status: nextStatus,
        company_role_id: requested ? requested.companyRoleId : currentProfile?.company_role_id || null,
        role_name: requested ? requested.custom?.name : null,
      }),
    });
  })
);

// DELETE /api/admin/users/:id ("Role permissions")
router.delete(
  "/users/:id",
  guard(["role-permissions"], async (req, res, caller) => {
    if (req.params.id === caller.id) throw new HttpError(400, "You cannot delete your own account");
    await loadTenantProfile(req.params.id, caller);
    // Leave this company; the login itself goes only when it belongs to no other company.
    await withAdminLockRetry(() => admin.from("memberships").delete().eq("user_id", req.params.id).eq("tenant_id", caller.tenantId));
    const { data: remaining, error: remainingError } = await admin.from("memberships").select("tenant_id").eq("user_id", req.params.id);
    if (remainingError) throw remainingError;
    if (remaining.length === 0) {
      const { error } = await admin.auth.admin.deleteUser(req.params.id);
      if (error) throw new HttpError(error.status === 404 ? 404 : 400, error.message);
      await admin.from("user_profiles").delete().eq("user_id", req.params.id);
    }
    // the database kept the removal with their Figbloom account (platform_member_removals): send it now; a failure stays
    // there for the backfill
    if (reportingMembers()) {
      import("./platform_members.js")
        .then((m) => m.reportRemoval({ tenantId: caller.tenantId, userId: req.params.id }))
        .catch((err) => console.error("[platform/members]", `removal of login ${req.params.id} from company ${caller.tenantId} kept for the backfill:`, err?.message || err));
    }
    res.json({ ok: true });
  })
);

// POST /api/admin/users/:id/reset-email - send the user a password reset email ("Role permissions")
router.post(
  "/users/:id/reset-email",
  guard(["role-permissions"], async (req, res, caller) => {
    await loadTenantProfile(req.params.id, caller);
    const { data, error } = await admin.auth.admin.getUserById(req.params.id);
    if (error || !data?.user?.email) throw new HttpError(404, "User not found");
    const redirectTo = typeof req.body?.redirectTo === "string" ? req.body.redirectTo : undefined;
    const { error: resetError } = await admin.auth.resetPasswordForEmail(data.user.email, redirectTo ? { redirectTo } : undefined);
    if (resetError) throw new HttpError(400, resetError.message);
    res.json({ ok: true });
  })
);

// Shared with sms_routes.js so every service-role route checks the caller the same way.
export { authenticate, HttpError, admin, callerModules, callerHasModule, roleModules, loadCompanyRole };

export default router;
