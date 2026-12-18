import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { Queue } from "bullmq";
import { prisma } from "../lib/prisma.js";
import { checkRateLimit, getRedis, isRedisConfigured, resetRateLimit } from "../lib/cache.js";
import { lockStatus, registerFailure, clearFailures } from "../lib/login-lockout.js";
import { evaluateLoginAnomalies } from "../lib/login-anomaly.js";
import { alertMagicLinkReplay } from "../lib/anomaly-rules.js";
import { claimMagicLink, findLiveMagicLink, issuePlatformMagicLink } from "../lib/magic-link.js";
import { requestPhoneOtp, verifyPhoneOtp } from "../lib/phone-otp.js";
import { rejectDisposableEmail } from "../lib/disposable-emails.js";
import { DEFAULT_JOB_OPTIONS, QUEUE_NAMES } from "../lib/queue.js";
import { listCooperativeIds, resolveCoopsByPhone, withCoopContext } from "../lib/tenant-context.js";
import { runInSandbox } from "../lib/sandbox.js";
import { runInSimulatorScope } from "../lib/messaging.js";
import { handleMessage } from "../services/conversation.js";
import { hashPin, verifyPin } from "../lib/security.js";
import { normalizePhone } from "../lib/phones.js";
import { verifyTotp, otpauthUri } from "../lib/totp.js";
import {
  PLATFORM_COOKIE,
  PLATFORM_TTL_MS,
  signPlatformToken,
  verifyPlatformToken,
  revokePlatformToken,
  isPlatformTokenRevoked,
  requireLivePlatformAdmin,
} from "../lib/platform-auth.js";
import {
  createCoop,
  getCoopDetail,
  setCoopStatus,
  setCoopConfig,
  revokeCoopSessions,
  addCoopAdminAndNotify,
  setCoopAdminRole,
  setCoopCompliance,
  ComplianceInputError,
  coopExists,
  uploadCoopLogo,
  removeCoopLogo,
  type PlatformActor,
  type CreateCoopInput,
  type CoopComplianceInput,
} from "../services/platform-coops.js";
import { coopStats, platformOverview, coopActivity } from "../services/platform-monitoring.js";
import {
  listPlatformAdmins,
  createPlatformAdmin,
  setPlatformAdmin,
} from "../services/platform-admin.js";
import { listPlatformPolicies, setPlatformPolicy } from "../services/platform-policy.js";
import { writePlatformAudit } from "../services/platform-audit.js";
import {
  generateReport,
  listReports,
  markFiled,
  getRegulatorProfile,
} from "../services/regulator-reporting.js";
import {
  ComplianceRegisterError,
  createBreach,
  createCrossBorderTransfer,
  createDpia,
  endCrossBorderTransfer,
  listBreaches,
  listCrossBorderTransfers,
  listDpias,
  summariseBreaches,
  updateBreach,
  updateDpia,
  type BreachPatch,
  type BreachInput,
  type CrossBorderInput,
  type DpiaInput,
} from "../services/compliance-registers.js";
import { getSanctionsRefreshStatus, refreshSanctionsList } from "../services/sanctions-refresh.js";
import {
  ensureSandbox,
  getSandboxOverview,
  getSandboxOverviewIfProvisioned,
  getSandboxState,
  isSandboxPersonaId,
  runSandboxTurn,
  resetSandbox,
  SANDBOX_PERSONAS,
} from "../services/sandbox.js";
import { SandboxBusyError } from "../lib/sandbox-errors.js";

const MAX_IP_ATTEMPTS = 5;
const IP_WINDOW_SECONDS = 60;
const MAX_ACCOUNT_ATTEMPTS = 10;
const ACCOUNT_WINDOW_SECONDS = 15 * 60;

// A valid scrypt hash used to keep login timing uniform when the account does
// not exist, so response latency cannot be used to enumerate admin phones.
const DUMMY_PIN_HASH = hashPin("000000");

const TOTP_ROLES = new Set(["owner", "developer"]);

function setPlatformCookie(reply: FastifyReply, token: string): void {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  reply.header(
    "Set-Cookie",
    `${PLATFORM_COOKIE}=${token}; HttpOnly; Path=/; SameSite=Strict; Max-Age=${Math.floor(PLATFORM_TTL_MS / 1000)}${secure}`,
  );
}

async function auditAuth(
  action: string,
  phone: string | null,
  admin?: { id: string; phone: string; role: string },
  detail?: Record<string, unknown>,
): Promise<void> {
  await writePlatformAudit({
    actorId: admin?.id ?? null,
    actorPhone: admin?.phone ?? phone ?? "unknown",
    actorRole: admin?.role ?? "unknown",
    action,
    targetType: "platform_admin",
    targetId: admin?.id ?? null,
    detail: detail ? JSON.stringify(detail) : null,
  });
}

/** Strip credentials before operator-facing error text leaves the server. */
function redactErrorDetail(value: unknown, max = 500): string | null {
  if (value === null || value === undefined) return null;
  let text = typeof value === "string" ? value : JSON.stringify(value);
  if (!text) return null;
  text = text
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [redacted]")
    .replace(/\b(?:sk|pk|rk|whsec)_[A-Za-z0-9_]+\b/g, "[redacted]")
    .replace(/([?&](?:token|key|secret|signature|access_token)=)[^&\s"']+/gi, "$1[redacted]");
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function safeVerifyTotp(secret: string | null | undefined, code: string | undefined): boolean {
  if (!secret || !code) return false;
  try {
    return verifyTotp(secret, code);
  } catch {
    return false;
  }
}

function clearPlatformCookie(reply: FastifyReply): void {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  reply.header(
    "Set-Cookie",
    `${PLATFORM_COOKIE}=; HttpOnly; Path=/; SameSite=Strict; Max-Age=0${secure}`,
  );
}

function readPlatformToken(req: FastifyRequest): string | null {
  const auth = req.headers.authorization;
  if (auth?.startsWith("Bearer ")) return auth.slice(7);
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === PLATFORM_COOKIE) return part.slice(idx + 1) || null;
  }
  return null;
}

function platformOtpauthUri(secret: string, phone: string): string {
  return otpauthUri(secret, phone, "CoopPlatform");
}

/** Actor for the platform audit trail, taken from the authenticated preHandler. */
function actorOf(req: FastifyRequest): PlatformActor {
  const admin = req.platformAdmin!;
  return { id: admin.id, phone: admin.phone, role: admin.role };
}

/** Platform-admin management is owner-only (spec §8). */
function requireOwner(req: FastifyRequest, reply: FastifyReply): boolean {
  if (req.platformAdmin?.role !== "owner") {
    reply.code(403).send({ error: "owner role required" });
    return false;
  }
  return true;
}

function requireSandboxWriter(req: FastifyRequest, reply: FastifyReply): boolean {
  if (req.platformAdmin?.role !== "owner" && req.platformAdmin?.role !== "developer") {
    reply.code(403).send({ error: "owner or developer role required" });
    return false;
  }
  return true;
}

async function isSandboxCoop(cooperativeId: string): Promise<boolean> {
  const cooperative = await withCoopContext(cooperativeId, () =>
    prisma.cooperative.findUnique({
      where: { id: cooperativeId },
      select: { isSandbox: true },
    }),
  );
  return cooperative?.isSandbox ?? false;
}

type DiagnosticResult = {
  status: "healthy" | "error" | "not_configured";
  durationMs?: number;
  statusCode?: number;
  message: string;
};

async function probeExternalService(
  url: string,
  init: RequestInit = {},
): Promise<DiagnosticResult> {
  const startedAt = Date.now();
  try {
    const response = await fetch(url, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(6000),
    });
    const status = response.status >= 200 && response.status < 300 ? "healthy" : "error";
    return {
      status,
      statusCode: response.status,
      durationMs: Date.now() - startedAt,
      message:
        status === "healthy"
          ? "Connection and credentials verified"
          : "Provider rejected the check",
    };
  } catch {
    return {
      status: "error",
      durationMs: Date.now() - startedAt,
      message: "Connection failed or timed out",
    };
  }
}

function missingDiagnostic(): DiagnosticResult {
  return { status: "not_configured", message: "Credentials are not configured" };
}

export async function developerApiRoutes(app: FastifyInstance) {
  app.addHook("preHandler", async (req, reply) => {
    if (req.method === "POST" && req.url === "/api/developer/login") return;
    if (
      req.method === "POST" &&
      (req.url === "/api/developer/magic-link/request" ||
        req.url === "/api/developer/magic-link/verify-phone" ||
        req.url === "/api/developer/magic-link/consume")
    )
      return;

    const method = req.method.toUpperCase();
    if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
      const requestedWith = req.headers["x-requested-with"];
      const rw = Array.isArray(requestedWith) ? requestedWith[0] : requestedWith;
      if (!rw || rw.toLowerCase() !== "xmlhttprequest") {
        return reply.code(403).send({ error: "Missing X-Requested-With header" });
      }
    }

    const rawToken = readPlatformToken(req);
    const payload = rawToken ? verifyPlatformToken(rawToken) : null;
    if (!payload || !rawToken) {
      return reply.code(401).send({ error: "unauthorized" });
    }

    let revoked: boolean;
    try {
      revoked = await isPlatformTokenRevoked(rawToken);
    } catch (err) {
      console.error("[developer] revocation check failed; failing closed", err);
      revoked = true;
    }
    if (revoked) {
      return reply.code(401).send({ error: "token revoked" });
    }

    let live: Awaited<ReturnType<typeof requireLivePlatformAdmin>>;
    try {
      live = await requireLivePlatformAdmin(payload);
    } catch (err) {
      console.error("[developer] live admin check failed; failing closed", err);
      live = null;
    }
    if (!live) {
      return reply.code(401).send({ error: "unauthorized" });
    }

    if (live.mustChangePin) {
      const isChangePin = method === "POST" && req.url === "/api/developer/change-pin";
      const isLogout = method === "POST" && req.url === "/api/developer/logout";
      const isMe = method === "GET" && req.url === "/api/developer/me";
      if (!isChangePin && !isLogout && !isMe) {
        return reply.code(403).send({ error: "pin_change_required" });
      }
    }

    // Owner and developer accounts carry provisioning authority, so they must
    // complete TOTP enrolment before the rest of the console unlocks.
    if (!live.totpEnabled && TOTP_ROLES.has(live.role)) {
      const isSetup = method === "POST" && req.url === "/api/developer/setup-2fa";
      const isChangePin = method === "POST" && req.url === "/api/developer/change-pin";
      const isLogout = method === "POST" && req.url === "/api/developer/logout";
      const isMe = method === "GET" && req.url === "/api/developer/me";
      if (!isSetup && !isChangePin && !isLogout && !isMe) {
        return reply.code(403).send({ error: "two_factor_setup_required" });
      }
    }

    const isSessionAction =
      method === "POST" &&
      (req.url === "/api/developer/refresh" ||
        req.url === "/api/developer/logout" ||
        req.url === "/api/developer/change-pin" ||
        req.url === "/api/developer/setup-2fa");
    if (live.role === "support" && method !== "GET" && method !== "HEAD" && !isSessionAction) {
      return reply.code(403).send({ error: "support role is read-only" });
    }

    req.platformAdmin = { id: live.id, phone: live.phone, role: live.role };
  });

  // Operator responses contain cross-tenant data; never let a proxy cache them.
  app.addHook("onSend", async (_req, reply, payload) => {
    reply.header("Cache-Control", "no-store");
    reply.header("Pragma", "no-cache");
    return payload;
  });

  // Lightweight operator action trail (method, route, status, actor) — no bodies.
  app.addHook("onResponse", async (req, reply) => {
    req.log.info(
      {
        adminId: req.platformAdmin?.id ?? null,
        role: req.platformAdmin?.role ?? null,
        method: req.method,
        url: req.url,
        status: reply.statusCode,
        ms: Math.round(reply.elapsedTime),
      },
      "developer api",
    );
  });

  app.post("/api/developer/login", async (req, reply) => {
    const body = req.body as { phone?: string; pin?: string; totp?: string };
    const phone = body.phone ? normalizePhone(body.phone) : null;
    const pin = body.pin;
    const ip = req.ip;

    const lock = await lockStatus("dashboard_developer", { phone, ip });
    if (lock.locked) {
      return reply.code(429).send({
        error: "Too many login attempts. Try again later.",
        requestId: req.id,
        retryAfter: lock.retryAfter,
      });
    }

    const ipLimit = await checkRateLimit(`devlogin:${ip}`, MAX_IP_ATTEMPTS, IP_WINDOW_SECONDS);
    if (!ipLimit.allowed) {
      return reply.code(429).send({
        error: "Too many login attempts. Try again later.",
        requestId: req.id,
        retryAfter: ipLimit.retryAfter,
      });
    }
    if (phone) {
      const acctLimit = await checkRateLimit(
        `devacct:${phone}`,
        MAX_ACCOUNT_ATTEMPTS,
        ACCOUNT_WINDOW_SECONDS,
      );
      if (!acctLimit.allowed) {
        return reply.code(429).send({
          error: "Too many login attempts. Try again later.",
          requestId: req.id,
          retryAfter: acctLimit.retryAfter,
        });
      }
    }

    if (!phone || !pin) {
      return reply.code(400).send({ error: "phone and pin required" });
    }

    const admin = await prisma.platformAdmin.findUnique({ where: { phone } });
    const pinOk = admin?.pin ? verifyPin(pin, admin.pin) : false;
    if (!admin?.pin) {
      // Burn the same scrypt work so a missing account is indistinguishable by timing.
      verifyPin(pin, DUMMY_PIN_HASH);
    }
    if (!admin || !admin.active || !pinOk) {
      await auditAuth("auth.login_failed", phone, undefined, { reason: "credentials" });
      const fail = await registerFailure({
        surface: "dashboard_developer",
        phone,
        ip,
        memberId: admin?.id ?? null,
        outcome: "bad_credentials",
        errorId: req.id,
      });
      if (fail.locked) {
        return reply.code(429).send({
          error: "Too many login attempts. Try again later.",
          requestId: req.id,
          retryAfter: fail.retryAfter,
        });
      }
      return reply.code(401).send({ error: "invalid credentials", requestId: req.id });
    }

    if (admin.totpEnabled && !safeVerifyTotp(admin.totpSecret, body.totp)) {
      await auditAuth("auth.login_failed", phone, admin, { reason: "totp" });
      const fail = await registerFailure({
        surface: "dashboard_developer",
        phone,
        ip,
        memberId: admin.id,
        outcome: "totp_failed",
        errorId: req.id,
      });
      if (fail.locked) {
        return reply.code(429).send({
          error: "Too many login attempts. Try again later.",
          requestId: req.id,
          retryAfter: fail.retryAfter,
        });
      }
      return reply.code(401).send({ error: "invalid 2FA code", requestId: req.id });
    }

    await resetRateLimit(`devacct:${phone}`);
    void evaluateLoginAnomalies({ surface: "dashboard_developer", phone, ip }).catch(
      () => undefined,
    );
    await prisma.platformAdmin.update({
      where: { id: admin.id },
      data: { lastLoginAt: new Date() },
    });

    const token = signPlatformToken({ id: admin.id, phone: admin.phone, role: admin.role });
    setPlatformCookie(reply, token);

    const mustSetup2fa = !admin.totpEnabled && TOTP_ROLES.has(admin.role);
    await auditAuth("auth.login_success", phone, admin, { totp: admin.totpEnabled });

    if (admin.mustChangePin) {
      return { mustChangePin: true, mustSetup2fa };
    }
    return {
      admin: {
        id: admin.id,
        name: admin.name,
        phone: admin.phone,
        role: admin.role,
        totpEnabled: admin.totpEnabled,
      },
      mustSetup2fa,
    };
  });

  // ---- Magic-link sign-in (additional method; PIN login still works) ----
  app.post("/api/developer/magic-link/request", async (req, reply) => {
    const body = (req.body ?? {}) as { email?: string };
    const email = String(body.email ?? "")
      .trim()
      .toLowerCase();
    const ip = req.ip;
    const limit = await checkRateLimit(`devmagicreq:${ip}`, 5, 900);

    if (email.includes("@") && limit.allowed && rejectDisposableEmail(email).ok) {
      try {
        const admin = await prisma.platformAdmin.findFirst({
          where: { email, emailVerifiedAt: { not: null }, active: true },
        });
        if (admin?.email) {
          if (!admin.phoneVerified) {
            const otp = await requestPhoneOtp({
              subjectType: "platform_admin",
              subjectId: admin.id,
              phone: admin.phone,
            });
            await auditAuth("auth.phone_verification_sent", admin.phone, admin, {
              surface: "developer",
              sent: otp.sent,
            });
          } else {
            await issuePlatformMagicLink({
              platformAdminId: admin.id,
              email: admin.email,
              ip,
              userAgent: req.headers["user-agent"] ?? null,
            });
            await auditAuth("auth.magic_link_requested", admin.phone, admin, {
              surface: "developer",
            });
          }
        }
      } catch (err) {
        req.log.error({ err, requestId: req.id }, "magic link request failed");
      }
    }
    return reply.code(202).send({
      ok: true,
      message: "If that address belongs to an operator, a sign-in link is on its way.",
    });
  });

  // Step two of a first magic-link sign-in: the account phone answers the OTP.
  app.post("/api/developer/magic-link/verify-phone", async (req, reply) => {
    const body = (req.body ?? {}) as { email?: string; code?: string };
    const email = String(body.email ?? "")
      .trim()
      .toLowerCase();
    const code = String(body.code ?? "").trim();
    const ip = req.ip;
    const limit = await checkRateLimit(`devmagicphone:${ip}`, 10, 900);

    if (!email.includes("@") || !/^\d{6}$/.test(code) || !limit.allowed) {
      return reply.code(401).send({
        error: "That code is invalid or has expired.",
        requestId: req.id,
      });
    }

    try {
      const admin = await prisma.platformAdmin.findFirst({
        where: { email, emailVerifiedAt: { not: null }, active: true },
      });
      if (admin?.email) {
        const ok = await verifyPhoneOtp({
          subjectType: "platform_admin",
          subjectId: admin.id,
          code,
        });
        if (ok) {
          await issuePlatformMagicLink({
            platformAdminId: admin.id,
            email: admin.email,
            ip,
            userAgent: req.headers["user-agent"] ?? null,
          });
          await auditAuth("auth.phone_verified", admin.phone, admin, {
            surface: "developer",
          });
          return reply.code(202).send({
            ok: true,
            message: "If that address belongs to an operator, a sign-in link is on its way.",
          });
        }
      }
    } catch (err) {
      req.log.error({ err, requestId: req.id }, "phone verification failed");
    }
    return reply.code(401).send({
      error: "That code is invalid or has expired.",
      requestId: req.id,
    });
  });

  app.post("/api/developer/magic-link/consume", async (req, reply) => {
    const body = (req.body ?? {}) as { token?: string; totp?: string };
    const ip = req.ip;
    const link = await findLiveMagicLink(String(body.token ?? ""));
    if (!link?.platformAdminId) {
      return reply.code(401).send({
        error: "This sign-in link is invalid or has expired.",
        requestId: req.id,
      });
    }

    const admin = await prisma.platformAdmin.findUnique({
      where: { id: link.platformAdminId },
    });
    if (!admin || !admin.active || !admin.emailVerifiedAt) {
      return reply.code(401).send({
        error: "This sign-in link is invalid or has expired.",
        requestId: req.id,
      });
    }

    if (admin.totpEnabled) {
      if (!body.totp) {
        return reply.code(401).send({
          error: "Enter your 6-digit authenticator code",
          code: "totp_required",
          requestId: req.id,
        });
      }
      if (!safeVerifyTotp(admin.totpSecret, body.totp)) {
        await registerFailure({
          surface: "dashboard_developer",
          phone: admin.phone,
          ip,
          memberId: admin.id,
          outcome: "totp_failed",
          errorId: req.id,
        });
        return reply.code(401).send({ error: "invalid 2FA code", requestId: req.id });
      }
    }

    if (!(await claimMagicLink(link.id, ip))) {
      void alertMagicLinkReplay("dashboard_developer", ip).catch(() => undefined);
      return reply.code(401).send({
        error: "This sign-in link is invalid or has expired.",
        requestId: req.id,
      });
    }

    await clearFailures("dashboard_developer", { phone: admin.phone, ip });
    await prisma.platformAdmin.update({
      where: { id: admin.id },
      data: { lastLoginAt: new Date() },
    });
    const token = signPlatformToken({ id: admin.id, phone: admin.phone, role: admin.role });
    setPlatformCookie(reply, token);
    await auditAuth("auth.magic_link_used", admin.phone, admin, { surface: "developer" });

    const mustSetup2fa = !admin.totpEnabled && TOTP_ROLES.has(admin.role);
    if (admin.mustChangePin) {
      return { mustChangePin: true, mustSetup2fa };
    }
    return {
      admin: {
        id: admin.id,
        name: admin.name,
        phone: admin.phone,
        role: admin.role,
        totpEnabled: admin.totpEnabled,
      },
      mustSetup2fa,
    };
  });

  app.post("/api/developer/change-pin", async (req, reply) => {
    const platformAdmin = req.platformAdmin!;
    const body = (req.body ?? {}) as { currentPin?: string; newPin?: string; totp?: string };
    const newPin = String(body.newPin ?? "");
    if (!/^\d{6}$/.test(newPin)) {
      return reply.code(400).send({ error: "newPin must be exactly 6 digits" });
    }
    if (!body.currentPin) {
      return reply.code(400).send({ error: "currentPin required" });
    }

    const admin = await prisma.platformAdmin.findUnique({ where: { id: platformAdmin.id } });
    if (!admin) return reply.code(401).send({ error: "unauthorized" });

    const currentOk = admin.pin ? verifyPin(body.currentPin, admin.pin) : false;
    if (!currentOk) {
      await auditAuth("auth.pin_change_failed", admin.phone, admin, { reason: "current_pin" });
      return reply.code(401).send({ error: "invalid current PIN" });
    }
    if (admin.totpEnabled && !safeVerifyTotp(admin.totpSecret, body.totp)) {
      await auditAuth("auth.pin_change_failed", admin.phone, admin, { reason: "totp" });
      return reply.code(401).send({ error: "invalid 2FA code" });
    }
    if (admin.pin && verifyPin(newPin, admin.pin)) {
      return reply.code(400).send({ error: "new PIN must differ from the current PIN" });
    }

    const now = new Date();
    await prisma.platformAdmin.update({
      where: { id: admin.id },
      data: { pin: hashPin(newPin), mustChangePin: false, tokensValidAfter: now },
    });

    const rawToken = readPlatformToken(req);
    if (rawToken) {
      try {
        await revokePlatformToken(rawToken);
      } catch (err) {
        console.error("[developer] change-pin revoke failed", err);
      }
    }
    // iat must sort after the tokensValidAfter cutoff we just wrote.
    const token = signPlatformToken(
      { id: admin.id, phone: admin.phone, role: admin.role },
      now.getTime() + 1000,
    );
    setPlatformCookie(reply, token);

    await auditAuth("auth.pin_changed", admin.phone, admin);
    return { ok: true, mustSetup2fa: !admin.totpEnabled && TOTP_ROLES.has(admin.role) };
  });

  app.post("/api/developer/setup-2fa", async (req, reply) => {
    const platformAdmin = req.platformAdmin!;
    const body = (req.body ?? {}) as {
      secret?: string;
      code?: string;
      currentPin?: string;
      totp?: string;
    };
    const secret = String(body.secret ?? "")
      .replace(/\s/g, "")
      .toUpperCase();
    const code = String(body.code ?? "");
    if (!body.currentPin) {
      return reply.code(400).send({ error: "currentPin required" });
    }

    const admin = await prisma.platformAdmin.findUnique({ where: { id: platformAdmin.id } });
    if (!admin) return reply.code(401).send({ error: "unauthorized" });
    const pinOk = admin.pin ? verifyPin(body.currentPin, admin.pin) : false;
    if (!pinOk) {
      await auditAuth("auth.2fa_setup_failed", admin.phone, admin, { reason: "current_pin" });
      return reply.code(401).send({ error: "invalid current PIN" });
    }
    // Re-enrolment must prove possession of the existing second factor.
    if (admin.totpEnabled && !safeVerifyTotp(admin.totpSecret, body.totp)) {
      await auditAuth("auth.2fa_setup_failed", admin.phone, admin, { reason: "totp" });
      return reply.code(401).send({ error: "invalid 2FA code" });
    }

    if (!safeVerifyTotp(secret, code)) {
      return reply.code(400).send({ error: "invalid 2FA code" });
    }

    await prisma.platformAdmin.update({
      where: { id: admin.id },
      data: { totpSecret: secret, totpEnabled: true },
    });
    await auditAuth("auth.2fa_enabled", admin.phone, admin);
    return { ok: true, otpauthUri: platformOtpauthUri(secret, admin.phone) };
  });

  app.post("/api/developer/logout", async (req, reply) => {
    const rawToken = readPlatformToken(req);
    if (rawToken) {
      try {
        await revokePlatformToken(rawToken);
      } catch (err) {
        console.error("[developer] logout revoke failed", err);
      }
    }
    const admin = req.platformAdmin;
    if (admin) {
      await auditAuth("auth.logout", admin.phone, admin);
    }
    clearPlatformCookie(reply);
    return reply.code(200).send({ ok: true });
  });

  app.post("/api/developer/refresh", async (req, reply) => {
    const platformAdmin = req.platformAdmin!;
    const rawToken = readPlatformToken(req);
    if (rawToken) {
      try {
        await revokePlatformToken(rawToken);
      } catch (err) {
        console.error("[developer] refresh revoke failed", err);
      }
    }
    const token = signPlatformToken({
      id: platformAdmin.id,
      phone: platformAdmin.phone,
      role: platformAdmin.role,
    });
    setPlatformCookie(reply, token);
    await auditAuth("auth.refresh", platformAdmin.phone, platformAdmin);
    return { ok: true };
  });

  app.get("/api/developer/me", async (req, reply) => {
    const platformAdmin = req.platformAdmin!;
    const admin = await prisma.platformAdmin.findUnique({ where: { id: platformAdmin.id } });
    if (!admin) {
      return reply.code(401).send({ error: "unauthorized" });
    }
    return {
      admin: {
        id: admin.id,
        name: admin.name,
        phone: admin.phone,
        role: admin.role,
        totpEnabled: admin.totpEnabled,
      },
      mustChangePin: admin.mustChangePin,
      mustSetup2fa: !admin.totpEnabled && TOTP_ROLES.has(admin.role),
    };
  });

  // ---- Cooperative provisioning & control (developer/owner) ----

  app.get("/api/developer/overview", async () => platformOverview());

  app.get("/api/developer/coops", async () => {
    const { coops, alerts } = await platformOverview();
    return { coops, alerts };
  });

  app.get("/api/developer/sanctions", async () => {
    const refresh = await getSanctionsRefreshStatus();
    return { configured: Boolean(process.env.SANCTIONS_LIST_URL), refresh };
  });

  app.post("/api/developer/sanctions/refresh", async (req, reply) => {
    if (!requireOwner(req, reply)) return;
    const result = await refreshSanctionsList();
    const actor = actorOf(req);
    await writePlatformAudit({
      actorId: actor.id,
      actorPhone: actor.phone,
      actorRole: actor.role,
      action: "sanctions.refresh",
      targetType: "sanctions_list",
      targetId: "global",
      detail: JSON.stringify({
        ok: result.ok,
        fetched: result.fetched ?? 0,
        created: result.created ?? 0,
        updated: result.updated ?? 0,
        deactivated: result.deactivated ?? 0,
        error: result.error ?? null,
      }),
    });
    return reply.code(result.ok ? 200 : 502).send(result);
  });

  app.post("/api/developer/coops", async (req, reply) => {
    const body = (req.body ?? {}) as CreateCoopInput;
    if (!body.name || !body.code) {
      return reply.code(400).send({ error: "name and code required" });
    }
    const adminPhone = normalizePhone(body.superAdmin?.phone ?? body.adminPhone ?? "");
    if (!adminPhone) {
      return reply.code(400).send({ error: "a valid superAdmin.phone is required" });
    }
    // The creator's channel phone is NOT client-supplied: provisioning uses the
    // admin phone as the member identity, so a body field must not be able to
    // point the super-admin row at an unrelated session. Fields are copied one
    // by one here, so adding a field to CreateCoopInput cannot widen the surface.
    const superAdmin =
      body.superAdmin && typeof body.superAdmin === "object"
        ? {
            name: typeof body.superAdmin.name === "string" ? body.superAdmin.name : undefined,
            phone: adminPhone,
          }
        : undefined;
    try {
      const result = await createCoop(
        {
          name: body.name,
          code: body.code,
          state: body.state,
          country: body.country,
          currency: body.currency,
          registrationNumber: body.registrationNumber,
          adminName: body.adminName ?? superAdmin?.name,
          adminPhone,
          superAdmin,
        },
        actorOf(req),
      );
      return reply.code(200).send(result);
    } catch (err) {
      if ((err as { code?: string }).code === "P2002") {
        return reply.code(409).send({ error: "cooperative code already exists" });
      }
      if (err instanceof ComplianceInputError) {
        return reply.code(400).send({ error: err.message });
      }
      req.log.error(err);
      return reply.code(500).send({ error: "failed to create cooperative" });
    }
  });

  app.get("/api/developer/coops/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const detail = await getCoopDetail(id);
    if (!detail) return reply.code(404).send({ error: "not found" });
    return { ...detail, stats: await coopStats(id) };
  });

  app.get("/api/developer/coops/:id/activity", async (req, reply) => {
    const { id } = req.params as { id: string };
    const { take } = req.query as { take?: string };
    if (!(await coopExists(id))) return reply.code(404).send({ error: "not found" });
    const parsed = Number.parseInt(take ?? "", 10);
    const limit = Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 100) : 15;
    return { entries: await coopActivity(id, limit) };
  });

  // Nigeria compliance metadata (registration/CVN/TIN/SCUML/DPO) — whitelisted.
  app.patch("/api/developer/coops/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!(await coopExists(id))) {
      return reply.code(404).send({ error: "cooperative not found" });
    }
    const body = (req.body ?? {}) as CoopComplianceInput;
    try {
      await setCoopCompliance(id, body, actorOf(req));
    } catch (err) {
      if ((err as { code?: string }).code === "P2025") {
        return reply.code(404).send({ error: "cooperative not found" });
      }
      if (err instanceof ComplianceInputError) {
        return reply.code(400).send({ error: err.message });
      }
      throw err;
    }
    return { ok: true };
  });

  // Per-cooperative feature flags and configuration rules (developer/owner).
  app.patch("/api/developer/coops/:id/config", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!(await coopExists(id))) {
      return reply.code(404).send({ error: "cooperative not found" });
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      const result = await setCoopConfig(id, body, actorOf(req));
      return reply.code(200).send(result);
    } catch (err) {
      if ((err as { code?: string }).code === "P2025") {
        return reply.code(404).send({ error: "cooperative not found" });
      }
      if (err instanceof ComplianceInputError) {
        return reply.code(400).send({ error: err.message });
      }
      req.log.error(err);
      return reply.code(500).send({ error: "failed to update cooperative configuration" });
    }
  });

  // ---- Cooperative WhatsApp/Telegram Bot Simulator ----
  //
  // A simulated turn runs the real conversation engine, so it performs real
  // database writes (session state, loan requests, approvals, wallet debits).
  // It is therefore confined to the developer sandbox cooperative and to
  // owner/developer roles: pointing it at a live cooperative would let
  // platform staff move member money through the bot, and the member list
  // exposes PII. `runInSandbox` additionally swaps in the sandbox payment
  // adapter and blocks storage/backup/email/insurance side effects.

  app.get("/api/developer/coops/:id/simulate/members", async (req, reply) => {
    if (!requireSandboxWriter(req, reply)) return;
    const { id } = req.params as { id: string };
    if (!(await coopExists(id))) return reply.code(404).send({ error: "cooperative not found" });
    if (!(await isSandboxCoop(id))) {
      return reply
        .code(403)
        .send({ error: "simulation is available only for the sandbox cooperative" });
    }

    const members = await withCoopContext(id, async () => {
      return prisma.member.findMany({
        where: { cooperativeId: id, status: "active" },
        select: {
          id: true,
          name: true,
          phone: true,
          code: true,
          role: true,
          status: true,
          wallet: { select: { balance: true, totalSaved: true } },
        },
        orderBy: [{ role: "desc" }, { createdAt: "desc" }],
        take: 25,
      });
    });

    return {
      members: members.map((m) => ({
        id: m.id,
        name: m.name,
        phone: m.phone,
        code: m.code,
        role: m.role,
        status: m.status,
        balance: m.wallet?.balance ?? 0,
        totalSaved: m.wallet?.totalSaved ?? 0,
      })),
    };
  });

  app.post("/api/developer/coops/:id/simulate", async (req, reply) => {
    if (!requireSandboxWriter(req, reply)) return;
    const { id } = req.params as { id: string };
    if (!(await coopExists(id))) return reply.code(404).send({ error: "cooperative not found" });
    if (!(await isSandboxCoop(id))) {
      return reply
        .code(403)
        .send({ error: "simulation is available only for the sandbox cooperative" });
    }

    const body = (req.body ?? {}) as {
      phone?: string;
      text?: string;
      channel?: "whatsapp" | "telegram";
    };

    const text = String(body.text ?? "").trim();
    if (!text) {
      return reply.code(400).send({ error: "text message is required" });
    }
    if (text.length > 1000) {
      return reply.code(400).send({ error: "text must be 1000 characters or fewer" });
    }

    let phone = String(body.phone ?? "").trim();
    if (!phone) {
      const firstMember = await withCoopContext(id, () =>
        prisma.member.findFirst({
          where: { cooperativeId: id, status: "active" },
          select: { phone: true },
        }),
      );
      if (!firstMember) {
        return reply.code(400).send({ error: "no active member to simulate" });
      }
      phone = firstMember.phone;
    }

    // The conversation engine resolves the cooperative from the phone number,
    // not from the outer tenant context. Refuse phones that are not exclusively
    // this cooperative's, so a turn can never execute against another tenant.
    const coops = await resolveCoopsByPhone(phone);
    if (coops.length !== 1 || coops[0].id !== id) {
      return reply
        .code(400)
        .send({ error: "phone does not belong exclusively to this cooperative" });
    }

    const admin = req.platformAdmin!;
    const rateLimit = await checkRateLimit(`sandbox:rl:simulate:${admin.id}`, 60, 60);
    if (!rateLimit.allowed) {
      return reply
        .code(429)
        .send({ error: "Simulator turn limit reached", retryAfter: rateLimit.retryAfter });
    }

    // Run within isolated simulator capture + sandbox scope + tenant context.
    const simResult = await runInSimulatorScope(phone, () =>
      runInSandbox(id, () => withCoopContext(id, () => handleMessage(phone, text))),
    );

    // Inspect post-turn state for this phone
    const [member, session] = await Promise.all([
      withCoopContext(id, () =>
        prisma.member.findFirst({
          where: { phone, cooperativeId: id },
          include: { wallet: true },
        }),
      ),
      prisma.session.findUnique({ where: { phone } }),
    ]);

    return {
      ok: true,
      phone,
      input: text,
      messages: simResult.messages,
      state: {
        member: member
          ? {
              id: member.id,
              name: member.name,
              code: member.code,
              role: member.role,
              balance: member.wallet?.balance ?? 0,
              totalSaved: member.wallet?.totalSaved ?? 0,
            }
          : null,
        botState: session?.state ?? "idle",
      },
    };
  });

  // ---- Regulator returns (developer/owner) ----

  app.get("/api/developer/coops/:id/regulator-reports", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!(await coopExists(id))) return reply.code(404).send({ error: "cooperative not found" });
    if (await isSandboxCoop(id)) {
      return reply.code(404).send({ error: "regulator reports are unavailable for the sandbox" });
    }
    const data = await withCoopContext(id, async () => {
      const [profile, listed] = await Promise.all([getRegulatorProfile(id), listReports(id)]);
      return { profile, reports: listed.reports ?? [] };
    });
    return data;
  });

  app.post("/api/developer/coops/:id/regulator-reports", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!(await coopExists(id))) return reply.code(404).send({ error: "cooperative not found" });
    if (await isSandboxCoop(id)) {
      return reply.code(404).send({ error: "regulator reports are unavailable for the sandbox" });
    }

    const body = (req.body ?? {}) as { year?: number | string; packType?: string };
    const rawYear = body.year;
    const year =
      typeof rawYear === "number"
        ? rawYear
        : typeof rawYear === "string" && /^\d{4}$/.test(rawYear.trim())
          ? Number(rawYear.trim())
          : NaN;
    const currentYear = new Date().getUTCFullYear();
    if (!Number.isInteger(year) || year < 2000 || year > currentYear) {
      return reply
        .code(400)
        .send({ error: "year must be a four-digit year up to the current year" });
    }
    const packType = body.packType ?? "statutory";
    if (packType !== "statutory" && packType !== "nfiu" && packType !== "both") {
      return reply.code(400).send({ error: "packType must be statutory, nfiu or both" });
    }

    try {
      const result = await generateReport(id, String(year), "annual", packType, actorOf(req).id);
      if (!result.ok) return reply.code(400).send({ error: result.message });
      return result;
    } catch (err) {
      req.log.error(err);
      return reply.code(500).send({ error: "failed to generate regulator pack" });
    }
  });

  app.get(
    "/api/developer/coops/:id/regulator-reports/:reportId/download/:kind",
    async (req, reply) => {
      const { id, reportId, kind } = req.params as {
        id: string;
        reportId: string;
        kind: string;
      };
      if (!(await coopExists(id))) return reply.code(404).send({ error: "cooperative not found" });
      if (await isSandboxCoop(id)) {
        return reply.code(404).send({ error: "regulator reports are unavailable for the sandbox" });
      }
      if (kind !== "xlsx" && kind !== "pdf" && kind !== "csv") {
        return reply.code(400).send({ error: "kind must be xlsx, pdf or csv" });
      }

      const report = await withCoopContext(id, () =>
        prisma.regulatorReport.findFirst({ where: { id: reportId, cooperativeId: id } }),
      );
      if (!report?.files) return reply.code(404).send({ error: "report not found" });

      let stored: string | undefined;
      if (typeof report.files === "string") {
        try {
          const parsed = JSON.parse(report.files) as Record<string, unknown> | null;
          const candidate = parsed?.[kind];
          stored = typeof candidate === "string" ? candidate : undefined;
        } catch {
          stored = undefined;
        }
      } else if (report.files && typeof report.files === "object") {
        const candidate = (report.files as Record<string, unknown>)[kind];
        stored = typeof candidate === "string" ? candidate : undefined;
      }
      if (!stored) return reply.code(404).send({ error: "file not found" });

      // Stored paths are relative to the export directory (e.g. `exports/x.xlsx`).
      // Resolve real paths (following symlinks) and reject anything outside that root.
      const root = resolve(process.cwd(), process.env.EXPORT_DIR ?? "exports");
      const absolute = resolve(process.cwd(), stored);
      let realRoot: string;
      let realFile: string;
      try {
        [realRoot, realFile] = await Promise.all([realpath(root), realpath(absolute)]);
      } catch {
        return reply.code(404).send({ error: "file not found" });
      }
      const rel = relative(realRoot, realFile);
      if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        return reply.code(404).send({ error: "file not found" });
      }

      try {
        const info = await stat(realFile);
        if (!info.isFile()) return reply.code(404).send({ error: "file not found" });
      } catch {
        return reply.code(404).send({ error: "file not found" });
      }

      const mime =
        kind === "xlsx"
          ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          : kind === "pdf"
            ? "application/pdf"
            : "text/csv";
      return reply
        .header("Content-Type", mime)
        .header("Content-Disposition", `attachment; filename="${basename(realFile)}"`)
        .send(createReadStream(realFile));
    },
  );

  app.post("/api/developer/coops/:id/regulator-reports/:reportId/file", async (req, reply) => {
    const { id, reportId } = req.params as { id: string; reportId: string };
    if (!(await coopExists(id))) return reply.code(404).send({ error: "cooperative not found" });
    if (await isSandboxCoop(id)) {
      return reply.code(404).send({ error: "regulator reports are unavailable for the sandbox" });
    }

    const body = (req.body ?? {}) as { acknowledgementId?: string; note?: string };
    if (body.acknowledgementId !== undefined && typeof body.acknowledgementId !== "string") {
      return reply.code(400).send({ error: "acknowledgementId must be a string" });
    }
    if (body.note !== undefined && typeof body.note !== "string") {
      return reply.code(400).send({ error: "note must be a string" });
    }

    const actor = actorOf(req);
    const result = await withCoopContext(id, () =>
      markFiled(
        id,
        reportId,
        { id: actor.id, phone: actor.phone },
        { acknowledgementId: body.acknowledgementId, note: body.note },
      ),
    );
    if (!result.ok) {
      const notFound = result.message.startsWith("No regulator report matching");
      return reply.code(notFound ? 404 : 400).send({ error: result.message });
    }
    return { ok: true, message: result.message };
  });

  // ---- Compliance registers (breaches, DPIAs, cross-border transfers) ----

  app.get("/api/developer/coops/:id/compliance-registers", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!(await coopExists(id))) return reply.code(404).send({ error: "cooperative not found" });
    const [breaches, dpias, crossBorderTransfers] = await Promise.all([
      listBreaches(id),
      listDpias(id),
      listCrossBorderTransfers(id),
    ]);
    return {
      breaches,
      breachSummary: summariseBreaches(breaches),
      dpias,
      crossBorderTransfers,
    };
  });

  app.post("/api/developer/coops/:id/breaches", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!(await coopExists(id))) return reply.code(404).send({ error: "cooperative not found" });
    try {
      return await createBreach(id, (req.body ?? {}) as BreachInput, actorOf(req));
    } catch (err) {
      if (err instanceof ComplianceRegisterError) {
        return reply.code(400).send({ error: err.message });
      }
      throw err;
    }
  });

  app.patch("/api/developer/coops/:id/breaches/:breachId", async (req, reply) => {
    const { id, breachId } = req.params as { id: string; breachId: string };
    if (!(await coopExists(id))) return reply.code(404).send({ error: "cooperative not found" });
    try {
      return await updateBreach(id, breachId, (req.body ?? {}) as BreachPatch, actorOf(req));
    } catch (err) {
      if (err instanceof ComplianceRegisterError) {
        const notFound = err.message === "breach not found";
        return reply.code(notFound ? 404 : 400).send({ error: err.message });
      }
      throw err;
    }
  });

  app.post("/api/developer/coops/:id/dpias", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!(await coopExists(id))) return reply.code(404).send({ error: "cooperative not found" });
    try {
      return await createDpia(id, (req.body ?? {}) as DpiaInput, actorOf(req));
    } catch (err) {
      if (err instanceof ComplianceRegisterError) {
        return reply.code(400).send({ error: err.message });
      }
      throw err;
    }
  });

  app.patch("/api/developer/coops/:id/dpias/:dpiaId", async (req, reply) => {
    const { id, dpiaId } = req.params as { id: string; dpiaId: string };
    if (!(await coopExists(id))) return reply.code(404).send({ error: "cooperative not found" });
    try {
      return await updateDpia(id, dpiaId, (req.body ?? {}) as DpiaInput, actorOf(req));
    } catch (err) {
      if (err instanceof ComplianceRegisterError) {
        const notFound = err.message === "DPIA not found";
        return reply.code(notFound ? 404 : 400).send({ error: err.message });
      }
      throw err;
    }
  });

  app.post("/api/developer/coops/:id/cross-border-transfers", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!(await coopExists(id))) return reply.code(404).send({ error: "cooperative not found" });
    try {
      return await createCrossBorderTransfer(
        id,
        (req.body ?? {}) as CrossBorderInput,
        actorOf(req),
      );
    } catch (err) {
      if (err instanceof ComplianceRegisterError) {
        return reply.code(400).send({ error: err.message });
      }
      throw err;
    }
  });

  app.patch("/api/developer/coops/:id/cross-border-transfers/:transferId", async (req, reply) => {
    const { id, transferId } = req.params as { id: string; transferId: string };
    if (!(await coopExists(id))) return reply.code(404).send({ error: "cooperative not found" });
    const body = (req.body ?? {}) as { status?: string };
    if (body.status !== "ended") {
      return reply.code(400).send({ error: "status must be ended" });
    }
    try {
      return await endCrossBorderTransfer(id, transferId, actorOf(req));
    } catch (err) {
      if (err instanceof ComplianceRegisterError) {
        const notFound = err.message === "cross-border transfer not found";
        return reply.code(notFound ? 404 : 400).send({ error: err.message });
      }
      throw err;
    }
  });

  app.post("/api/developer/coops/:id/admins", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { phone?: string; name?: string; role?: string };
    const phone = normalizePhone(body.phone ?? "");
    if (!phone) return reply.code(400).send({ error: "a valid phone is required" });
    const role = body.role === "superadmin" ? "superadmin" : "admin";
    if (!(await coopExists(id))) {
      return reply.code(404).send({ error: "cooperative not found" });
    }
    const result = await addCoopAdminAndNotify(id, { phone, name: body.name, role }, actorOf(req));
    return reply.code(200).send(result);
  });

  app.patch("/api/developer/coops/:id/admins/:memberId", async (req, reply) => {
    const { id, memberId } = req.params as { id: string; memberId: string };
    const body = (req.body ?? {}) as { role?: string };
    if (body.role !== "admin" && body.role !== "superadmin") {
      return reply.code(400).send({ error: "role must be admin or superadmin" });
    }
    try {
      await setCoopAdminRole(id, memberId, body.role, actorOf(req));
    } catch (err) {
      if ((err as { code?: string }).code === "P2025") {
        return reply.code(404).send({ error: "member not found" });
      }
      throw err;
    }
    return { ok: true };
  });

  app.post("/api/developer/coops/:id/suspend", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { reason?: string };
    if (!(await coopExists(id))) {
      return reply.code(404).send({ error: "cooperative not found" });
    }
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    await setCoopStatus(id, "suspended", actorOf(req), reason || undefined);
    return { ok: true, status: "suspended" };
  });

  app.post("/api/developer/coops/:id/reactivate", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!(await coopExists(id))) {
      return reply.code(404).send({ error: "cooperative not found" });
    }
    await setCoopStatus(id, "active", actorOf(req));
    return { ok: true, status: "active" };
  });

  app.post("/api/developer/coops/:id/revoke-sessions", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!(await coopExists(id))) {
      return reply.code(404).send({ error: "cooperative not found" });
    }
    await revokeCoopSessions(id, actorOf(req));
    return { ok: true };
  });

  // ---- Cooperative logo upload (developer/owner) ----
  //
  // Accepts a JSON body with { filename, data } where `data` is base64-encoded
  // image bytes — the same pattern used for all other binary uploads in the
  // platform console (deductions, member import, reconciliation). This avoids
  // requiring multipart support and keeps the API consistent.
  //
  // POST /api/developer/coops/:id/logo
  //   Body: { filename: string, data: string (base64) }
  //   Returns: { ok: true, logoUrl: string, stored: boolean }
  //
  // `stored` is true when the image was persisted to S3; false when S3 is
  // unconfigured (dev/sandbox) and the URL is a data-URI fallback.

  app.post("/api/developer/coops/:id/logo", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!(await coopExists(id))) {
      return reply.code(404).send({ error: "cooperative not found" });
    }
    const body = (req.body ?? {}) as { filename?: string; data?: string };
    if (typeof body.filename !== "string" || typeof body.data !== "string" || !body.filename || !body.data) {
      return reply.code(400).send({ error: "filename and data (base64) are required" });
    }

    // Allow either raw base64 or a full data:image/...;base64,... string.
    const rawBase64 = body.data.includes(";base64,") ? body.data.split(";base64,").pop()! : body.data;
    const buffer = Buffer.from(rawBase64.trim(), "base64");
    if (buffer.byteLength === 0) {
      return reply.code(400).send({ error: "data must be valid non-empty base64" });
    }

    try {
      const result = await uploadCoopLogo(id, buffer, body.filename, actorOf(req));
      return reply.code(200).send(result);
    } catch (err) {
      if (err instanceof ComplianceInputError) {
        return reply.code(400).send({ error: err.message });
      }
      req.log.error(err);
      return reply.code(500).send({ error: "logo upload failed" });
    }
  });

  app.delete("/api/developer/coops/:id/logo", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!(await coopExists(id))) {
      return reply.code(404).send({ error: "cooperative not found" });
    }
    try {
      return await removeCoopLogo(id, actorOf(req));
    } catch (err) {
      if (err instanceof ComplianceInputError) {
        return reply.code(400).send({ error: err.message });
      }
      req.log.error(err);
      return reply.code(500).send({ error: "logo removal failed" });
    }
  });

  // ---- Platform policies (developer/owner) ----

  app.get("/api/developer/policies", async () => ({ policies: await listPlatformPolicies() }));

  app.get("/api/developer/policies/:key", async (req, reply) => {
    const { key } = req.params as { key: string };
    const found = (await listPlatformPolicies()).find((p) => p.key === key);
    if (!found) return reply.code(404).send({ error: "unknown policy" });
    return found;
  });

  app.put("/api/developer/policies/:key", async (req, reply) => {
    const { key } = req.params as { key: string };
    const body = (req.body ?? {}) as {
      value?: number | boolean | string;
      min?: number;
      max?: number;
      locked?: boolean;
    };
    const policyInput = {
      value: body.value,
      min: body.min,
      max: body.max,
      locked: body.locked,
    };
    try {
      await setPlatformPolicy(key, policyInput);
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
    const actor = actorOf(req);
    await writePlatformAudit({
      actorId: actor.id,
      actorPhone: actor.phone,
      actorRole: actor.role,
      action: "policy.set",
      targetType: "platform_policy",
      targetId: key,
      detail: JSON.stringify(policyInput),
    });
    return { ok: true };
  });

  // ---- Platform admins (owner-only, spec §8) ----

  app.get("/api/developer/admins", async (req, reply) => {
    if (!requireOwner(req, reply)) return;
    return { admins: await listPlatformAdmins() };
  });

  app.post("/api/developer/admins", async (req, reply) => {
    if (!requireOwner(req, reply)) return;
    const body = (req.body ?? {}) as { name?: string; phone?: string; role?: string };
    const phone = normalizePhone(body.phone ?? "");
    if (!body.name || !phone) {
      return reply.code(400).send({ error: "name and a valid phone are required" });
    }
    try {
      const admin = await createPlatformAdmin(
        { name: body.name, phone, role: body.role },
        actorOf(req),
      );
      return reply.code(200).send(admin);
    } catch (err) {
      if ((err as { code?: string }).code === "P2002") {
        return reply.code(409).send({ error: "phone already registered" });
      }
      if (String((err as Error).message).startsWith("invalid role:")) {
        return reply.code(400).send({ error: (err as Error).message });
      }
      req.log.error(err);
      return reply.code(500).send({ error: "failed to create admin" });
    }
  });

  app.patch("/api/developer/admins/:id", async (req, reply) => {
    if (!requireOwner(req, reply)) return;
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { role?: string; active?: boolean };
    try {
      return await setPlatformAdmin(id, { role: body.role, active: body.active }, actorOf(req));
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "P2025") return reply.code(404).send({ error: "admin not found" });
      return reply.code(400).send({ error: (err as Error).message });
    }
  });

  // Lockout recovery for a lost authenticator: an owner must re-authenticate
  // with their own PIN (and TOTP, when enabled) before clearing another admin's.
  app.post("/api/developer/admins/:id/reset-2fa", async (req, reply) => {
    if (!requireOwner(req, reply)) return;
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { confirmPin?: string; totp?: string };
    const actor = actorOf(req);
    if (id === actor.id) {
      return reply.code(400).send({ error: "you cannot reset your own 2FA" });
    }

    const owner = await prisma.platformAdmin.findUnique({ where: { id: actor.id } });
    if (!owner) return reply.code(401).send({ error: "unauthorized" });
    const pinOk = owner.pin && body.confirmPin ? verifyPin(body.confirmPin, owner.pin) : false;
    if (!pinOk) {
      await auditAuth("platform_admin.reset_2fa_failed", owner.phone, owner, { reason: "pin", id });
      return reply.code(401).send({ error: "invalid confirmation PIN" });
    }
    if (owner.totpEnabled && !safeVerifyTotp(owner.totpSecret, body.totp)) {
      await auditAuth("platform_admin.reset_2fa_failed", owner.phone, owner, {
        reason: "totp",
        id,
      });
      return reply.code(401).send({ error: "invalid 2FA code" });
    }

    const target = await prisma.platformAdmin.findUnique({ where: { id } });
    if (!target) return reply.code(404).send({ error: "admin not found" });
    await prisma.platformAdmin.update({
      where: { id },
      data: { totpEnabled: false, totpSecret: null, tokensValidAfter: new Date() },
    });
    await auditAuth("platform_admin.reset_2fa", owner.phone, owner, { targetId: id });
    return { ok: true };
  });

  // ---- Developer operations ----

  app.get("/api/developer/sandbox", async (req, reply) => {
    try {
      const overview = await getSandboxOverviewIfProvisioned();
      if (!overview) {
        return reply.code(404).send({
          error: "Sandbox has not been provisioned",
          code: "sandbox_not_provisioned",
        });
      }
      return overview;
    } catch (err) {
      req.log.error({ err }, "Could not load sandbox overview");
      return reply.code(503).send({ error: "Sandbox is unavailable; check its configuration" });
    }
  });

  // Provisioning is a write, so it is an explicit POST instead of a GET side effect.
  app.post("/api/developer/sandbox/ensure", async (req, reply) => {
    if (!requireSandboxWriter(req, reply)) return;
    try {
      const { cooperativeId } = await ensureSandbox();
      await writePlatformAudit({
        actorId: req.platformAdmin!.id,
        actorPhone: req.platformAdmin!.phone,
        actorRole: req.platformAdmin!.role,
        action: "sandbox.provision",
        targetType: "cooperative",
        targetId: cooperativeId,
        detail: null,
      });
      return await getSandboxOverview();
    } catch (err) {
      req.log.error({ err }, "Could not provision sandbox");
      return reply.code(503).send({ error: "Sandbox is unavailable; check its configuration" });
    }
  });

  app.get("/api/developer/sandbox/state", async (req, reply) => {
    const { personaId } = req.query as { personaId?: string };
    if (!personaId || !isSandboxPersonaId(personaId)) {
      return reply.code(400).send({ error: "A valid personaId is required" });
    }
    try {
      return await getSandboxState(personaId);
    } catch (err) {
      req.log.error({ err }, "Could not load sandbox state");
      return reply.code(503).send({ error: "Sandbox state is unavailable" });
    }
  });

  app.post("/api/developer/sandbox/message", async (req, reply) => {
    if (!requireSandboxWriter(req, reply)) return;
    const body = (req.body ?? {}) as {
      personaId?: unknown;
      text?: unknown;
      aiEnabled?: unknown;
    };
    if (typeof body.personaId !== "string" || !isSandboxPersonaId(body.personaId)) {
      return reply.code(400).send({ error: "A valid personaId is required" });
    }
    if (typeof body.text !== "string") {
      return reply.code(400).send({ error: "text is required" });
    }
    const text = body.text.trim();
    if (!text || text.length > 500) {
      return reply.code(400).send({ error: "text must be between 1 and 500 characters" });
    }
    if (body.aiEnabled !== undefined && typeof body.aiEnabled !== "boolean") {
      return reply.code(400).send({ error: "aiEnabled must be a boolean" });
    }

    const admin = req.platformAdmin!;
    const rateLimit = await checkRateLimit(`sandbox:rl:turn:${admin.id}`, 60, 60);
    if (!rateLimit.allowed) {
      return reply
        .code(429)
        .send({ error: "Sandbox turn limit reached", retryAfter: rateLimit.retryAfter });
    }
    try {
      return await runSandboxTurn({
        personaId: body.personaId,
        text,
        aiEnabled: body.aiEnabled !== false,
      });
    } catch (err) {
      if (err instanceof SandboxBusyError) {
        return reply.code(409).send({ error: err.message });
      }
      req.log.error({ err }, "Sandbox turn failed");
      return reply
        .code(503)
        .send({ error: "Sandbox turn failed; reset the sandbox and try again" });
    }
  });

  app.post("/api/developer/sandbox/reset", async (req, reply) => {
    if (!requireSandboxWriter(req, reply)) return;
    const admin = req.platformAdmin!;
    const rateLimit = await checkRateLimit(`sandbox:rl:reset:${admin.id}`, 10, 60);
    if (!rateLimit.allowed) {
      return reply
        .code(429)
        .send({ error: "Sandbox reset limit reached", retryAfter: rateLimit.retryAfter });
    }
    try {
      const result = await resetSandbox(actorOf(req));
      return { ok: true, deleted: result.deleted, personas: SANDBOX_PERSONAS.length };
    } catch (err) {
      if (err instanceof SandboxBusyError) {
        return reply.code(409).send({ error: err.message });
      }
      req.log.error({ err }, "Sandbox reset failed");
      return reply
        .code(503)
        .send({ error: "Sandbox reset failed; retry after checking server logs" });
    }
  });

  app.get("/api/developer/ops/liquidity", async () => {
    const ids = await listCooperativeIds();
    const coops = [];
    for (const id of ids) {
      const coopData = await withCoopContext(id, async () => {
        const coop = await prisma.cooperative.findUnique({
          where: { id },
          select: { isSandbox: true },
        });
        if (!coop || coop.isSandbox) return null;
        const stats = await coopStats(id);
        const loans = await prisma.loan.findMany({
          where: { cooperativeId: id, status: "disbursed", balance: { gt: 0 } },
          select: { balance: true, dueDate: true },
        });
        return { stats, loans };
      });
      if (coopData) coops.push(coopData);
    }

    const now = Date.now();
    const totalLoanOutstanding = coops.reduce((sum, { stats }) => sum + stats.loanOutstanding, 0);
    const atRisk30 = coops.reduce(
      (sum, { loans }) =>
        sum +
        loans.reduce(
          (loanSum, loan) =>
            loan.dueDate && loan.dueDate.getTime() <= now - 30 * 24 * 60 * 60 * 1000
              ? loanSum + loan.balance
              : loanSum,
          0,
        ),
      0,
    );
    const atRisk90 = coops.reduce(
      (sum, { loans }) =>
        sum +
        loans.reduce(
          (loanSum, loan) =>
            loan.dueDate && loan.dueDate.getTime() <= now - 90 * 24 * 60 * 60 * 1000
              ? loanSum + loan.balance
              : loanSum,
          0,
        ),
      0,
    );
    const totals = coops.reduce(
      (sum, { stats }) => ({
        memberCount: sum.memberCount + stats.memberCount,
        savingsTotal: sum.savingsTotal + stats.savingsTotal,
        loanOutstanding: sum.loanOutstanding + stats.loanOutstanding,
        pendingPayouts: sum.pendingPayouts + stats.pendingPayouts,
        pendingWithdrawals: sum.pendingWithdrawals + stats.pendingWithdrawals,
        reserveFundBalance: sum.reserveFundBalance + stats.reserveFundBalance,
        walletFloat: sum.walletFloat + stats.walletFloat,
      }),
      {
        memberCount: 0,
        savingsTotal: 0,
        loanOutstanding: 0,
        pendingPayouts: 0,
        pendingWithdrawals: 0,
        reserveFundBalance: 0,
        walletFloat: 0,
      },
    );

    return {
      totals: {
        cooperativeCount: coops.length,
        ...totals,
        pendingOutflows: totals.pendingPayouts + totals.pendingWithdrawals,
        par30Amount: atRisk30,
        par30Pct:
          totalLoanOutstanding > 0
            ? Math.round((atRisk30 / totalLoanOutstanding) * 10000) / 100
            : 0,
        par90Amount: atRisk90,
        par90Pct:
          totalLoanOutstanding > 0
            ? Math.round((atRisk90 / totalLoanOutstanding) * 10000) / 100
            : 0,
        reserveToSavingsPct:
          totals.savingsTotal > 0
            ? Math.round((totals.reserveFundBalance / totals.savingsTotal) * 10000) / 100
            : 0,
      },
      reserveTargetConfigured: false,
      coops: coops.map(({ stats }) => ({
        id: stats.id,
        name: stats.name,
        code: stats.code,
        status: stats.status,
        memberCount: stats.memberCount,
        savingsTotal: stats.savingsTotal,
        loanOutstanding: stats.loanOutstanding,
        pendingOutflows: stats.pendingPayouts + stats.pendingWithdrawals,
        reserveFundBalance: stats.reserveFundBalance,
      })),
      asOf: new Date().toISOString(),
    };
  });

  app.get("/api/developer/ops/jobs", async (req, reply) => {
    const redis = getRedis();
    if (!redis) {
      return {
        configured: isRedisConfigured(),
        connected: false,
        schedulers: [],
        recentRuns: [],
      };
    }

    const queue = new Queue(QUEUE_NAMES.SCHEDULER, { connection: redis });
    try {
      const [schedulers, completed, failed] = await Promise.all([
        queue.getJobSchedulers(0, 49, false),
        queue.getJobs(["completed"], 0, 9, false),
        queue.getJobs(["failed"], 0, 9, false),
      ]);
      const recentRuns = [...completed, ...failed]
        .map((job) => ({
          id: job.id,
          name: job.name,
          job: typeof job.data?.job === "string" ? job.data.job : job.name,
          cooperativeId:
            typeof job.data?.cooperativeId === "string" ? job.data.cooperativeId : null,
          status: failed.includes(job) ? "failed" : "completed",
          finishedAt: job.finishedOn ? new Date(job.finishedOn).toISOString() : null,
          failedReason: failed.includes(job) ? redactErrorDetail(job.failedReason, 240) : null,
        }))
        .sort((a, b) => (b.finishedAt ?? "").localeCompare(a.finishedAt ?? ""))
        .slice(0, 12);

      return {
        configured: true,
        connected: true,
        schedulers: schedulers.map((scheduler) => ({
          id: scheduler.key,
          name: scheduler.name,
          everyMs: scheduler.every ?? null,
          pattern: scheduler.pattern ?? null,
          nextAt: scheduler.next ? new Date(scheduler.next).toISOString() : null,
        })),
        recentRuns,
        manualRun: {
          job: "loan_reminders",
          description: "Send due-loan reminders for one cooperative",
          scopeRequired: true,
          allowed: true,
        },
      };
    } catch (err) {
      req.log.error({ err }, "Could not read scheduler queue");
      return reply.code(503).send({ error: "Could not read scheduler status" });
    } finally {
      await queue.close();
    }
  });

  app.post("/api/developer/ops/jobs/run", async (req, reply) => {
    if (!requireOwner(req, reply)) return;
    const body = (req.body ?? {}) as { job?: string; cooperativeId?: string };
    if (body.job !== "loan_reminders" || !body.cooperativeId) {
      return reply.code(400).send({
        error: "Only cooperative-scoped loan reminders can be run manually",
      });
    }
    if (!(await coopExists(body.cooperativeId))) {
      return reply.code(404).send({ error: "cooperative not found" });
    }
    if (await isSandboxCoop(body.cooperativeId)) {
      return reply
        .code(400)
        .send({ error: "sandbox cooperatives are excluded from scheduled jobs" });
    }
    const redis = getRedis();
    if (!redis) return reply.code(503).send({ error: "Redis queue is unavailable" });

    const actor = actorOf(req);
    const rateLimit = await checkRateLimit(`dev-job-run:${actor.id}`, 3, 60);
    if (!rateLimit.allowed) {
      return reply.code(429).send({
        error: "Manual job run limit reached; try again later",
        retryAfter: rateLimit.retryAfter,
      });
    }
    const queue = new Queue(QUEUE_NAMES.SCHEDULER, { connection: redis });
    try {
      const job = await queue.add(
        "manual-loan-reminders",
        { job: "loan_reminders", cooperativeId: body.cooperativeId },
        {
          ...DEFAULT_JOB_OPTIONS,
          jobId: `manual-loan-reminders-${body.cooperativeId}-${new Date().toISOString().slice(0, 10)}`,
        },
      );
      await writePlatformAudit({
        actorId: actor.id,
        actorPhone: actor.phone,
        actorRole: actor.role,
        action: "scheduler.run",
        cooperativeId: body.cooperativeId,
        targetType: "scheduler_job",
        targetId: "loan_reminders",
        detail: JSON.stringify({ jobId: job.id }),
      });
      return reply.code(202).send({ ok: true, jobId: job.id, status: "queued" });
    } catch (err) {
      req.log.error({ err }, "Could not enqueue manual scheduler run");
      return reply.code(503).send({ error: "Could not queue the scheduler run" });
    } finally {
      await queue.close();
    }
  });

  app.get("/api/developer/ops/webhooks", async (req) => {
    const { take } = req.query as { take?: string };
    const parsed = Number.parseInt(take ?? "", 10);
    const limit = Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 100) : 50;
    const [inboundFailures, providerEvents] = await Promise.all([
      prisma.webhookFailure.findMany({
        orderBy: { createdAt: "desc" },
        take: limit,
        select: { id: true, channel: true, messageId: true, error: true, createdAt: true },
      }),
      prisma.webhookEvent.findMany({
        orderBy: { receivedAt: "desc" },
        take: limit,
        select: {
          id: true,
          provider: true,
          kind: true,
          status: true,
          payloadHash: true,
          receivedAt: true,
          processedAt: true,
          endpoint: true,
          attempts: true,
          nextAttemptAt: true,
          deadAt: true,
        },
      }),
    ]);
    return {
      events: [
        ...inboundFailures.map((event) => ({
          id: event.id,
          source: event.channel,
          kind: "inbound_failure",
          status: "failed",
          reference: event.messageId,
          receivedAt: event.createdAt,
          detail: redactErrorDetail(event.error, 500),
          canReplay: false,
        })),
        ...providerEvents.map((event) => ({
          id: event.id,
          source: event.provider,
          kind: event.kind ?? "provider_event",
          status: event.status,
          reference: event.id,
          receivedAt: event.receivedAt,
          processedAt: event.processedAt,
          payloadHash: event.payloadHash,
          detail: null,
          canReplay: false,
        })),
      ]
        .sort((a, b) => b.receivedAt.getTime() - a.receivedAt.getTime())
        .slice(0, limit),
      replayEnabled: false,
      replayDisabledReason:
        "The platform stores payload hashes and failure metadata, not replayable request bodies.",
    };
  });

  app.post("/api/developer/ops/diagnostics/check", async (req, reply) => {
    if (!requireOwner(req, reply)) return;
    const actor = actorOf(req);
    const diagLimit = await checkRateLimit(`dev-diagnostics:${actor.id}`, 3, 60);
    if (!diagLimit.allowed) {
      return reply.code(429).send({
        error: "Diagnostic check limit reached; try again later",
        retryAfter: diagLimit.retryAfter,
      });
    }

    const token = process.env.WHATSAPP_TOKEN;
    const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
    const groqKey = process.env.GROQ_API_KEY;
    const paystackKey = process.env.PAYSTACK_SECRET_KEY;
    const flutterwaveKey = process.env.FLUTTERWAVE_SECRET_KEY;
    const monnifyKey = process.env.MONNIFY_API_KEY;
    const monnifySecret = process.env.MONNIFY_SECRET_KEY;

    const checks: Record<string, Promise<DiagnosticResult>> = {
      database: prisma.$queryRaw`SELECT 1`
        .then(() => ({ status: "healthy" as const, message: "Database query succeeded" }))
        .catch(() => ({ status: "error" as const, message: "Database query failed" })),
      redis: (async () => {
        if (!isRedisConfigured()) return missingDiagnostic();
        try {
          const redis = getRedis();
          if (!redis || (await redis.ping()) !== "PONG") {
            return { status: "error", message: "Redis did not answer PING" };
          }
          return { status: "healthy", message: "Redis answered PING" };
        } catch {
          return { status: "error", message: "Redis did not answer PING" };
        }
      })(),
      whatsapp:
        token && phoneNumberId
          ? probeExternalService(
              `https://graph.facebook.com/v21.0/${encodeURIComponent(phoneNumberId)}?fields=id`,
              { headers: { Authorization: `Bearer ${token}` } },
            )
          : Promise.resolve(missingDiagnostic()),
      groq: groqKey
        ? probeExternalService("https://api.groq.com/openai/v1/models", {
            headers: { Authorization: `Bearer ${groqKey}` },
          })
        : Promise.resolve(missingDiagnostic()),
      paystack: paystackKey
        ? probeExternalService("https://api.paystack.co/balance", {
            headers: { Authorization: `Bearer ${paystackKey}` },
          })
        : Promise.resolve(missingDiagnostic()),
      flutterwave: flutterwaveKey
        ? probeExternalService("https://api.flutterwave.com/v3/balances/NGN", {
            headers: { Authorization: `Bearer ${flutterwaveKey}` },
          })
        : Promise.resolve(missingDiagnostic()),
      monnify:
        monnifyKey && monnifySecret
          ? (() => {
              const configuredBase = process.env.MONNIFY_BASE_URL ?? "https://sandbox.monnify.com";
              let host: string;
              try {
                const parsed = new URL(configuredBase);
                if (
                  parsed.protocol !== "https:" ||
                  !["api.monnify.com", "sandbox.monnify.com"].includes(parsed.hostname)
                ) {
                  return Promise.resolve({
                    status: "error",
                    message: "Monnify base URL is not an approved HTTPS host",
                  });
                }
                host = parsed.origin;
              } catch {
                return Promise.resolve({
                  status: "error",
                  message: "Monnify base URL is invalid",
                });
              }
              const authorization = Buffer.from(`${monnifyKey}:${monnifySecret}`).toString(
                "base64",
              );
              return probeExternalService(`${host}/api/v1/auth/login`, {
                method: "POST",
                headers: {
                  Authorization: `Basic ${authorization}`,
                  "Content-Type": "application/json",
                },
                body: "{}",
              });
            })()
          : Promise.resolve(missingDiagnostic()),
    };

    const entries = await Promise.all(
      Object.entries(checks).map(async ([name, check]) => [name, await check] as const),
    );
    const results = Object.fromEntries(entries) as Record<string, DiagnosticResult>;
    await writePlatformAudit({
      actorId: actor.id,
      actorPhone: actor.phone,
      actorRole: actor.role,
      action: "diagnostics.check",
      targetType: "platform_integrations",
      targetId: "all",
      detail: JSON.stringify(
        Object.fromEntries(
          Object.entries(results).map(([name, result]) => [
            name,
            { status: result.status, statusCode: result.statusCode },
          ]),
        ),
      ),
    });
    return { checkedAt: new Date().toISOString(), results };
  });

  app.all("/api/developer/*", async (_req, reply) => {
    return reply.code(404).send({ error: "Not found" });
  });
}
