import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { prisma } from "../lib/prisma.js";
import { withCoopContext, resolveCoopByPhone, resolveCoopByEmail } from "../lib/tenant-context.js";
import { verifyPin } from "../lib/security.js";
import { verifyTotp } from "../lib/totp.js";
import { checkRateLimit, claimOnce, resetRateLimit } from "../lib/cache.js";
import { recordSuspiciousEvent } from "../lib/security-hardening.js";
import { approveLoan } from "../services/loans.js";
import { computePearls } from "../services/provisioning.js";
import { createProduct, openProduct } from "../services/savings-products.js";
import { approveInsuranceClaim, rejectInsuranceClaim } from "../services/insurance/index.js";
import { quorumMet } from "../services/meetings.js";
import { rejectRefund } from "../services/refunds.js";
import { audit } from "../services/audit.js";
import { lockStatus, registerFailure, clearFailures } from "../lib/login-lockout.js";
import { evaluateLoginAnomalies } from "../lib/login-anomaly.js";
import { alertMagicLinkReplay } from "../lib/anomaly-rules.js";
import { claimMagicLink, findLiveMagicLink, issueMemberMagicLink } from "../lib/magic-link.js";
import { requestPhoneOtp, verifyPhoneOtp } from "../lib/phone-otp.js";
import { rejectDisposableEmail } from "../lib/disposable-emails.js";
import { forbiddenFieldsIn } from "../lib/pick.js";
import { notifyMember } from "../lib/messaging.js";
import { getBranding } from "../services/coop-config.js";
import {
  sign,
  revokeToken,
  isTokenRevoked,
  verifyAdminToken,
  requireLiveAdmin,
  TOKEN_TTL_MS,
} from "../lib/admin-auth.js";

/**
 * Minimal admin auth for the dashboard: members log in with their WhatsApp
 * phone + 4-digit PIN. The dashboard calls /api/admin/login which returns a
 * short-lived token (phone signed with the server secret). All other routes
 * require `Authorization: Bearer <token>`.
 */

const MAX_LOGIN_ATTEMPTS = 5;
const LOGIN_WINDOW_SECONDS = 60; // 1 minute
const MAX_ACCOUNT_ATTEMPTS = 10;
const ACCOUNT_WINDOW_SECONDS = 15 * 60; // 15 minutes

async function checkLoginRateLimit(
  ip: string,
  phone?: string,
): Promise<{ allowed: boolean; retryAfter?: number }> {
  // Per-IP limit
  const ipResult = await checkRateLimit(`login:ip:${ip}`, MAX_LOGIN_ATTEMPTS, LOGIN_WINDOW_SECONDS);
  if (!ipResult.allowed) return ipResult;

  // Per-account limit
  if (phone) {
    const acctResult = await checkRateLimit(
      `login:acct:${phone}`,
      MAX_ACCOUNT_ATTEMPTS,
      ACCOUNT_WINDOW_SECONDS,
    );
    if (!acctResult.allowed) return acctResult;
  }

  return { allowed: true };
}

/**
 * Wrap an authenticated admin route handler so it runs inside the admin's
 * cooperative RLS context. The preHandler auth hook has already resolved
 * `req.adminCoopId` from the live DB row; every query in the handler is then
 * scoped to that cooperative (no-op on SQLite).
 */
function withTenant(
  handler: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>,
): (req: FastifyRequest, reply: FastifyReply) => Promise<unknown> {
  return async (req, reply) => {
    const coopId = req.adminCoopId;
    if (!coopId) return handler(req, reply);
    // No coop-dashboard write accepts a privileged field. Rejecting the body
    // outright (instead of silently dropping the key) makes a mass-assignment
    // attempt visible to the operator and to the audit trail.
    const method = req.method.toUpperCase();
    if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
      const forbidden = forbiddenFieldsIn(req.body);
      if (forbidden.length > 0) {
        return reply.code(400).send({
          error: `privileged field(s) not accepted: ${forbidden.join(", ")}`,
          fields: forbidden,
        });
      }
    }
    return withCoopContext(coopId, () => handler(req, reply));
  };
}

const AUTH_COOKIE = "coop_token";

/** Set the admin token as an httpOnly cookie (not readable by JS/XSS). */
function setAuthCookie(reply: FastifyReply, token: string): void {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  reply.header(
    "Set-Cookie",
    `${AUTH_COOKIE}=${token}; HttpOnly; Path=/; SameSite=Strict; Max-Age=${Math.floor(TOKEN_TTL_MS / 1000)}${secure}`,
  );
}

function clearAuthCookie(reply: FastifyReply): void {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  reply.header(
    "Set-Cookie",
    `${AUTH_COOKIE}=; HttpOnly; Path=/; SameSite=Strict; Max-Age=0${secure}`,
  );
}

/** Read the admin token from the cookie (Bearer header still accepted). */
function readAuthToken(req: FastifyRequest): string | null {
  const auth = req.headers.authorization;
  if (auth?.startsWith("Bearer ")) return auth.slice(7);
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === AUTH_COOKIE) return part.slice(idx + 1) || null;
  }
  return null;
}

export async function adminApiRoutes(app: FastifyInstance) {
  app.post("/api/admin/login", async (req, reply) => {
    const body = req.body as { phone?: string; pin?: string; totp?: string };
    const phone = body.phone?.replace(/[^0-9]/g, "");
    const pin = body.pin;
    const ip = req.ip;

    const lock = await lockStatus("dashboard_admin", { phone, ip });
    if (lock.locked) {
      return reply.code(429).send({
        error: "Too many login attempts. Try again later.",
        requestId: req.id,
        retryAfter: lock.retryAfter,
      });
    }

    // Rate limit: max 5 attempts per minute per IP, 10 per 15 min per account
    const rateLimit = await checkLoginRateLimit(ip, phone);
    if (!rateLimit.allowed) {
      return reply.code(429).send({
        error: "Too many login attempts. Try again later.",
        requestId: req.id,
        retryAfter: rateLimit.retryAfter,
      });
    }

    if (!phone || !pin) {
      return reply.code(400).send({ error: "phone and pin required" });
    }
    // Resolve the cooperative BEFORE reading the RLS-protected Member table
    // (the SECURITY DEFINER resolver bypasses RLS). Ambiguous/unknown phone ->
    // null -> invalid credentials (fail-closed).
    const loginCoopId = await resolveCoopByPhone(phone);
    const member = loginCoopId
      ? await withCoopContext(loginCoopId, () =>
          prisma.member.findFirst({
            where: { phone, role: { in: ["admin", "superadmin"] } },
            include: { cooperative: true },
          }),
        )
      : null;
    if (!member || !member.pin || !verifyPin(pin, member.pin)) {
      // Record suspicious event for auto-freeze (playbook Attack 8)
      if (member) {
        await recordSuspiciousEvent({
          memberId: member.id,
          cooperativeId: member.cooperativeId,
          memberPhone: phone,
          event: "admin_login_failed",
          detail: `Failed login from IP ${ip}`,
          // Never let an unauthenticated caller suspend an admin account.
          autoFreeze: false,
        });
      }
      const fail = await registerFailure({
        surface: "dashboard_admin",
        phone,
        ip,
        memberId: member?.id ?? null,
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

    // Reject suspended/deceased admins outright — they must not be able to
    // mint a token (defense against the export route and any future surface
    // that trusts the token alone). The preHandler's live re-check is the
    // authoritative gate; this closes the token-issuance path too.
    if (member.status === "suspended" || member.status === "deceased") {
      await recordSuspiciousEvent({
        memberId: member.id,
        cooperativeId: member.cooperativeId,
        memberPhone: phone,
        event: "admin_login_inactive",
        detail: `Inactive admin (${member.status}) login attempt from IP ${ip}`,
        autoFreeze: false,
      });
      return reply.code(403).send({ error: "Account is not active" });
    }

    // Second factor: an enrolled admin must present a live authenticator code.
    // Enrolment is done from WhatsApp (`enable2fa`); TWO_FA_REQUIRED=1 makes it
    // mandatory to mint a dashboard session at all.
    if (member.totpSecret) {
      if (!body.totp) {
        return reply
          .code(401)
          .send({ error: "Enter your 6-digit authenticator code", code: "totp_required" });
      }
      if (!verifyTotp(member.totpSecret, body.totp)) {
        await recordSuspiciousEvent({
          memberId: member.id,
          cooperativeId: member.cooperativeId,
          memberPhone: phone,
          event: "admin_login_failed_totp",
          detail: `Invalid 2FA code from IP ${ip}`,
          autoFreeze: false,
        });
        const fail = await registerFailure({
          surface: "dashboard_admin",
          phone,
          ip,
          memberId: member.id,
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
        return reply.code(401).send({ error: "invalid credentials", requestId: req.id });
      }
      // A TOTP stays valid for ~90 seconds. Without this claim the same code
      // can mint a second session after the password is re-entered, so an
      // observer who captures one code can replay it.
      if (!(await claimOnce("totp-login", `${member.id}:${body.totp}`, 90))) {
        await recordSuspiciousEvent({
          memberId: member.id,
          cooperativeId: member.cooperativeId,
          memberPhone: phone,
          event: "admin_login_totp_replay",
          detail: `Replayed 2FA code from IP ${ip}`,
          autoFreeze: false,
        });
        return reply.code(401).send({
          error: "That code was already used. Enter the next code from your authenticator.",
          code: "totp_reused",
        });
      }
    } else if (process.env.TWO_FA_REQUIRED === "1") {
      return reply.code(403).send({
        error: "2FA enrolment required. Reply *enable2fa* on WhatsApp, then sign in again.",
        code: "2fa_setup_required",
      });
    }

    // A successful login proves the caller is not the attacker: clear the
    // counters this account and IP accumulated, so ordinary dashboard use
    // (and every member behind one office NAT) cannot lock itself out.
    await resetRateLimit(`login:acct:${phone}`);
    await resetRateLimit(`login:ip:${ip}`);
    void evaluateLoginAnomalies({ surface: "dashboard_admin", phone, ip }).catch(() => undefined);

    const token = sign(phone, member.cooperative.id, member.role);
    setAuthCookie(reply, token);
    const branding = await withCoopContext(member.cooperative.id, () =>
      getBranding(member.cooperative.id),
    );
    return {
      member: {
        id: member.id,
        name: member.name,
        phone: member.phone,
        role: member.role,
        cooperative: {
          id: member.cooperative.id,
          name: member.cooperative.name,
          code: member.cooperative.code,
          state: member.cooperative.state,
          country: member.cooperative.country,
          currency: member.cooperative.currency,
          logoUrl: branding.logoUrl,
        },
      },
    };
  });

  // ---- Magic-link sign-in (additional method; PIN login still works) ----
  const MAGIC_LINK_ACCEPTED =
    "If that address belongs to a dashboard admin, a sign-in link is on its way.";

  app.post("/api/admin/magic-link/request", async (req, reply) => {
    const body = (req.body ?? {}) as { email?: string };
    const email = String(body.email ?? "")
      .trim()
      .toLowerCase();
    const ip = req.ip;
    const limit = await checkRateLimit(`magicreq:${ip}`, 5, 900);

    if (email.includes("@") && limit.allowed && rejectDisposableEmail(email).ok) {
      try {
        const coopId = await resolveCoopByEmail(email);
        if (coopId) {
          await withCoopContext(coopId, async () => {
            const member = await prisma.member.findFirst({
              where: {
                email,
                emailVerifiedAt: { not: null },
                role: { in: ["admin", "superadmin"] },
                status: "active",
              },
            });
            if (!member) return;

            // Email possession alone is not enough while the channel number
            // has never answered a code: a reassigned phone would otherwise
            // hand the account to whoever holds the old SIM.
            if (!member.phoneVerified) {
              const otp = await requestPhoneOtp({
                subjectType: "member",
                subjectId: member.id,
                phone: member.phone,
              });
              await audit({
                cooperativeId: coopId,
                actorPhone: member.phone,
                actorId: member.id,
                actorRole: member.role,
                action: "auth.phone_verification_sent",
                targetType: "member",
                targetId: member.id,
                detail: otp.sent ? "code sent to account phone" : "code issued; delivery failed",
              });
              return;
            }

            await issueMemberMagicLink({
              memberId: member.id,
              cooperativeId: coopId,
              email,
              ip,
              userAgent: req.headers["user-agent"] ?? null,
            });
            await audit({
              cooperativeId: coopId,
              actorPhone: member.phone,
              actorId: member.id,
              actorRole: member.role,
              action: "auth.magic_link_requested",
              targetType: "member",
              targetId: member.id,
              detail: "dashboard sign-in link requested",
            });
          });
        }
      } catch (err) {
        // Never disclose whether the address exists.
        req.log.error({ err, requestId: req.id }, "magic link request failed");
      }
    }
    return reply.code(202).send({ ok: true, message: MAGIC_LINK_ACCEPTED });
  });

  // Step two of a first magic-link sign-in: the account phone answers the OTP.
  // Slots between request and consume so the link is only minted after the
  // phone is proven, and the response is identical whether or not the address
  // exists.
  app.post("/api/admin/magic-link/verify-phone", async (req, reply) => {
    const body = (req.body ?? {}) as { email?: string; code?: string };
    const email = String(body.email ?? "")
      .trim()
      .toLowerCase();
    const code = String(body.code ?? "").trim();
    const ip = req.ip;
    const limit = await checkRateLimit(`magicphone:${ip}`, 10, 900);

    if (!email.includes("@") || !/^\d{6}$/.test(code) || !limit.allowed) {
      return reply.code(401).send({
        error: "That code is invalid or has expired.",
        requestId: req.id,
      });
    }

    try {
      const coopId = await resolveCoopByEmail(email);
      if (coopId) {
        const issued = await withCoopContext(coopId, async () => {
          const member = await prisma.member.findFirst({
            where: {
              email,
              emailVerifiedAt: { not: null },
              role: { in: ["admin", "superadmin"] },
              status: "active",
            },
          });
          if (!member) return false;
          const ok = await verifyPhoneOtp({
            subjectType: "member",
            subjectId: member.id,
            code,
          });
          if (!ok) return false;
          await issueMemberMagicLink({
            memberId: member.id,
            cooperativeId: coopId,
            email,
            ip,
            userAgent: req.headers["user-agent"] ?? null,
          });
          await audit({
            cooperativeId: coopId,
            actorPhone: member.phone,
            actorId: member.id,
            actorRole: member.role,
            action: "auth.phone_verified",
            targetType: "member",
            targetId: member.id,
            detail: "account phone confirmed; sign-in link issued",
          });
          return true;
        });
        if (issued) {
          return reply.code(202).send({ ok: true, message: MAGIC_LINK_ACCEPTED });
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

  app.post("/api/admin/magic-link/consume", async (req, reply) => {
    const body = (req.body ?? {}) as { token?: string; totp?: string };
    const ip = req.ip;
    const link = await findLiveMagicLink(String(body.token ?? ""));
    if (!link?.memberId || !link.cooperativeId) {
      return reply.code(401).send({
        error: "This sign-in link is invalid or has expired.",
        requestId: req.id,
      });
    }

    const member = await withCoopContext(link.cooperativeId, () =>
      prisma.member.findUnique({
        where: { id: link.memberId! },
        include: { cooperative: true },
      }),
    );
    if (
      !member ||
      member.status !== "active" ||
      !["admin", "superadmin"].includes(member.role) ||
      !member.emailVerifiedAt
    ) {
      return reply.code(401).send({
        error: "This sign-in link is invalid or has expired.",
        requestId: req.id,
      });
    }

    // Possession of the link does not replace the second factor.
    if (member.totpSecret) {
      if (!body.totp) {
        return reply.code(401).send({
          error: "Enter your 6-digit authenticator code",
          code: "totp_required",
          requestId: req.id,
        });
      }
      if (!verifyTotp(member.totpSecret, body.totp)) {
        await registerFailure({
          surface: "dashboard_admin",
          phone: member.phone,
          ip,
          memberId: member.id,
          outcome: "totp_failed",
          errorId: req.id,
        });
        return reply.code(401).send({ error: "invalid credentials", requestId: req.id });
      }
      if (!(await claimOnce("totp-login", `${member.id}:${body.totp}`, 90))) {
        return reply.code(401).send({
          error: "That code was already used. Enter the next code from your authenticator.",
          code: "totp_reused",
          requestId: req.id,
        });
      }
    }

    if (!(await claimMagicLink(link.id, ip))) {
      void alertMagicLinkReplay("dashboard_admin", ip).catch(() => undefined);
      return reply.code(401).send({
        error: "This sign-in link is invalid or has expired.",
        requestId: req.id,
      });
    }

    await clearFailures("dashboard_admin", { phone: member.phone, ip });
    const token = sign(member.phone, member.cooperative.id, member.role);
    setAuthCookie(reply, token);
    await audit({
      cooperativeId: member.cooperativeId,
      actorPhone: member.phone,
      actorId: member.id,
      actorRole: member.role,
      action: "auth.magic_link_used",
      targetType: "member",
      targetId: member.id,
      detail: "dashboard sign-in link consumed",
    });
    const branding = await withCoopContext(member.cooperative.id, () =>
      getBranding(member.cooperative.id),
    );
    return {
      member: {
        id: member.id,
        name: member.name,
        phone: member.phone,
        role: member.role,
        cooperative: {
          id: member.cooperative.id,
          name: member.cooperative.name,
          code: member.cooperative.code,
          state: member.cooperative.state,
          country: member.cooperative.country,
          currency: member.cooperative.currency,
          logoUrl: branding.logoUrl,
        },
      },
    };
  });

  // ---- Authenticated routes below ----
  app.addHook("preHandler", async (req, reply) => {
    if (
      req.url === "/api/admin/login" ||
      req.url === "/api/admin/magic-link/request" ||
      req.url === "/api/admin/magic-link/verify-phone" ||
      req.url === "/api/admin/magic-link/consume"
    )
      return;

    // CSRF protection: non-GET requests must include X-Requested-With header
    const method = req.method.toUpperCase();
    if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
      const requestedWith = req.headers["x-requested-with"];
      const rw = Array.isArray(requestedWith) ? requestedWith[0] : requestedWith;
      if (!rw || rw.toLowerCase() !== "xmlhttprequest") {
        return reply.code(403).send({ error: "Missing X-Requested-With header" });
      }
    }

    const rawToken = readAuthToken(req);
    const payload = rawToken ? verifyAdminToken(rawToken) : null;
    if (!payload) {
      return reply.code(401).send({ error: "unauthorized" });
    }
    if (rawToken && (await isTokenRevoked(rawToken))) {
      return reply.code(401).send({ error: "token revoked" });
    }

    // Re-check the member's CURRENT role/status from the DB (fail-closed) so
    // a demoted, suspended, or deceased admin loses dashboard access
    // immediately (not at token expiry). The live read re-derives the phone,
    // role, AND cooperativeId from the DB row rather than trusting the
    // self-contained, possibly-stale token claims.
    const live = await requireLiveAdmin(payload);
    if (!live) {
      return reply.code(401).send({ error: "unauthorized" });
    }
    req.adminPhone = live.phone;
    req.adminCoopId = live.cooperativeId;
    req.adminRole = live.role;
  });

  app.post("/api/admin/logout", async (req, reply) => {
    const rawToken = readAuthToken(req);
    if (rawToken) {
      await revokeToken(rawToken);
    }
    clearAuthCookie(reply);
    return reply.code(200).send({ ok: true });
  });

  // Mint a fresh access token from a still-valid one. The preHandler has already
  // verified the current token and re-checked the live role/status, so this only
  // extends an active session — it cannot resurrect an expired or revoked one.
  app.post("/api/admin/refresh", async (req, reply) => {
    const token = sign(req.adminPhone!, req.adminCoopId!, req.adminRole!);
    setAuthCookie(reply, token);
    return { ok: true };
  });

  app.get(
    "/api/admin/shares",
    withTenant(async (req) => {
      const coopId = req.adminCoopId!;
      const config = await prisma.cooperativeConfig.findUnique({
        where: { cooperativeId: coopId },
      });
      const sharePrice = config?.sharePrice ?? 100000;
      const accounts = await prisma.shareAccount.findMany({
        where: { cooperativeId: coopId },
        include: { member: { select: { name: true } } },
        orderBy: { shares: "desc" },
      });
      const totalShares = accounts.reduce((sum, a) => sum + a.shares, 0);
      return {
        ok: true,
        sharePrice,
        totalShares,
        accounts: accounts.map((a) => ({
          memberId: a.memberId,
          name: a.member.name,
          shares: a.shares,
          totalPaid: a.totalPaid,
          value: a.shares * sharePrice,
        })),
      };
    }),
  );

  app.get(
    "/api/admin/savings/products",
    withTenant(async (req) => {
      const coopId = req.adminCoopId!;
      const products = await prisma.savingsProduct.findMany({
        where: { cooperativeId: coopId },
        orderBy: [{ active: "desc" }, { createdAt: "desc" }],
        include: { accounts: { select: { balance: true } } },
      });
      return {
        ok: true,
        products: products.map((p) => ({
          id: p.id,
          type: p.type,
          name: p.name,
          interestRate: p.interestRate,
          termMonths: p.termMonths,
          minAmount: p.minAmount,
          active: p.active,
          accountCount: p.accounts.length,
          totalBalance: p.accounts.reduce((sum, a) => sum + a.balance, 0),
        })),
      };
    }),
  );

  app.post(
    "/api/admin/savings/products",
    withTenant(async (req, reply) => {
      const superAuth = await requireSuper(req);
      if (!superAuth.ok)
        return reply.code(403).send({ error: "Only the super admin can create savings products." });
      const coopId = req.adminCoopId!;
      const body = (req.body ?? {}) as {
        type?: string;
        name?: string;
        interestRate?: number;
        termMonths?: number | null;
        minAmount?: number;
      };
      if (!body.type || !body.name?.trim())
        return reply.code(400).send({ error: "Product type and name are required" });

      const result = await createProduct(
        coopId,
        String(body.type),
        String(body.name),
        {
          interestRate: body.interestRate,
          termMonths: body.termMonths,
          minAmount: body.minAmount,
        },
        { id: superAuth.actorId!, phone: superAuth.phone!, role: "superadmin" },
      );
      if (!result.ok) return reply.code(400).send({ error: result.message });
      return { ok: true, productId: result.productId, message: result.message };
    }),
  );

  app.patch(
    "/api/admin/savings/products/:id",
    withTenant(async (req, reply) => {
      const superAuth = await requireSuper(req);
      if (!superAuth.ok)
        return reply.code(403).send({ error: "Only the super admin can update savings products." });
      const coopId = req.adminCoopId!;
      const { id } = req.params as { id: string };
      const body = (req.body ?? {}) as { active?: unknown };
      if (typeof body.active !== "boolean")
        return reply.code(400).send({ error: "active must be a boolean" });

      const existing = await prisma.savingsProduct.findFirst({
        where: { id, cooperativeId: coopId },
      });
      if (!existing) return reply.code(404).send({ error: "Savings product not found" });

      const product = await prisma.savingsProduct.update({
        where: { id },
        data: { active: body.active },
      });
      await audit({
        cooperativeId: coopId,
        actorId: superAuth.actorId,
        actorPhone: superAuth.phone!,
        actorRole: "superadmin",
        action: "savings.product_update",
        targetType: "SavingsProduct",
        targetId: id,
        detail: `active=${body.active}`,
      });
      return {
        ok: true,
        product: {
          id: product.id,
          type: product.type,
          name: product.name,
          interestRate: product.interestRate,
          termMonths: product.termMonths,
          minAmount: product.minAmount,
          active: product.active,
        },
      };
    }),
  );

  app.get(
    "/api/admin/savings/accounts",
    withTenant(async (req) => {
      const coopId = req.adminCoopId!;
      const accounts = await prisma.savingsAccount.findMany({
        where: { cooperativeId: coopId },
        orderBy: { createdAt: "desc" },
        include: {
          member: { select: { name: true, phone: true } },
          product: { select: { name: true, type: true, interestRate: true } },
        },
      });
      return {
        ok: true,
        accounts: accounts.map((a) => ({
          id: a.id,
          memberId: a.memberId,
          memberName: a.member.name,
          memberPhone: a.member.phone,
          productId: a.productId,
          productName: a.product.name,
          type: a.product.type,
          interestRate: a.product.interestRate,
          balance: a.balance,
          targetAmount: a.targetAmount,
          status: a.status,
          openedAt: a.openedAt,
          maturesAt: a.maturesAt,
        })),
        totals: {
          accounts: accounts.length,
          balance: accounts.reduce((sum, a) => sum + a.balance, 0),
        },
      };
    }),
  );

  app.post(
    "/api/admin/savings/accounts",
    withTenant(async (req, reply) => {
      const superAuth = await requireSuper(req);
      if (!superAuth.ok)
        return reply.code(403).send({ error: "Only the super admin can open savings accounts." });
      const coopId = req.adminCoopId!;
      const body = (req.body ?? {}) as {
        memberId?: string;
        productId?: string;
        targetAmount?: number;
      };
      if (!body.memberId || !body.productId)
        return reply.code(400).send({ error: "memberId and productId are required" });

      const member = await prisma.member.findFirst({
        where: { id: body.memberId, cooperativeId: coopId },
      });
      if (!member) return reply.code(404).send({ error: "Member not found" });

      const result = await openProduct(
        coopId,
        body.productId,
        body.memberId,
        typeof body.targetAmount === "number" ? body.targetAmount : undefined,
      );
      if (!result.ok) return reply.code(400).send({ error: result.message });
      return { ok: true, accountId: result.accountId, message: result.message };
    }),
  );

  // ---- Insurance policies & claims ----
  app.get(
    "/api/admin/insurance/policies",
    withTenant(async (req) => {
      const coopId = req.adminCoopId!;
      const policies = await prisma.insurancePolicy.findMany({
        where: { cooperativeId: coopId },
        orderBy: { createdAt: "desc" },
        include: {
          member: { select: { name: true, phone: true } },
          _count: { select: { claims: true } },
        },
      });
      return {
        ok: true,
        policies: policies.map((p) => ({
          id: p.id,
          memberId: p.memberId,
          memberName: p.member.name,
          memberPhone: p.member.phone,
          productCode: p.productCode,
          planCode: p.planCode,
          status: p.status,
          premiumKobo: p.premiumKobo,
          coverageKobo: p.coverageKobo,
          startDate: p.startDate,
          endDate: p.endDate,
          autoRenew: p.autoRenew,
          claimCount: p._count.claims,
        })),
      };
    }),
  );

  app.get(
    "/api/admin/insurance/claims",
    withTenant(async (req) => {
      const coopId = req.adminCoopId!;
      const query = req.query as { status?: string };
      const status = query.status?.trim();
      const claims = await prisma.insuranceClaim.findMany({
        where: { cooperativeId: coopId, ...(status ? { status } : {}) },
        orderBy: { createdAt: "desc" },
        include: {
          member: { select: { name: true, phone: true } },
          policy: { select: { productCode: true, planCode: true } },
        },
      });
      return {
        ok: true,
        claims: claims.map((c) => ({
          id: c.id,
          memberId: c.memberId,
          memberName: c.member.name,
          memberPhone: c.member.phone,
          policyId: c.policyId,
          productCode: c.policy.productCode,
          planCode: c.policy.planCode,
          claimType: c.claimType,
          amountKobo: c.amountKobo,
          status: c.status,
          payoutKobo: c.payoutKobo,
          description: c.description,
          createdAt: c.createdAt,
          processedAt: c.processedAt,
          paidAt: c.paidAt,
        })),
      };
    }),
  );

  app.post(
    "/api/admin/insurance/claims/:id/approve",
    withTenant(async (req, reply) => {
      const superAuth = await requireSuper(req);
      if (!superAuth.ok)
        return reply.code(403).send({ error: "Only the super admin can approve claims." });
      const coopId = req.adminCoopId!;
      const { id } = req.params as { id: string };
      const claim = await prisma.insuranceClaim.findFirst({
        where: { id, cooperativeId: coopId },
      });
      if (!claim) return reply.code(404).send({ error: "Insurance claim not found" });

      const result = await approveInsuranceClaim(id, coopId);
      const updated = await prisma.insuranceClaim.findUnique({ where: { id } });
      if (updated?.status !== "paid")
        return reply.code(400).send({ error: result.message, message: result.message });
      return { ok: true, message: result.message };
    }),
  );

  app.post(
    "/api/admin/insurance/claims/:id/reject",
    withTenant(async (req, reply) => {
      const superAuth = await requireSuper(req);
      if (!superAuth.ok)
        return reply.code(403).send({ error: "Only the super admin can reject claims." });
      const coopId = req.adminCoopId!;
      const { id } = req.params as { id: string };
      const claim = await prisma.insuranceClaim.findFirst({
        where: { id, cooperativeId: coopId },
      });
      if (!claim) return reply.code(404).send({ error: "Insurance claim not found" });

      const result = await rejectInsuranceClaim(id, coopId);
      await audit({
        cooperativeId: coopId,
        actorId: superAuth.actorId,
        actorPhone: superAuth.phone!,
        actorRole: "superadmin",
        action: "insurance.claim.reject",
        targetType: "InsuranceClaim",
        targetId: id,
        amount: claim.amountKobo,
        detail: result.message,
      });
      return { ok: true, message: result.message };
    }),
  );

  // ---- General meetings & committees ----
  app.get(
    "/api/admin/meetings",
    withTenant(async (req) => {
      const coopId = req.adminCoopId!;
      const meetings = await prisma.meeting.findMany({
        where: { cooperativeId: coopId },
        orderBy: { scheduledAt: "desc" },
        take: 50,
        include: { _count: { select: { attendance: true, motions: true } } },
      });
      return {
        ok: true,
        meetings: meetings.map((m) => ({
          id: m.id,
          type: m.type,
          title: m.title,
          status: m.status,
          scheduledAt: m.scheduledAt,
          openedAt: m.openedAt,
          closedAt: m.closedAt,
          quorumPercent: m.quorumPercent,
          attendanceCount: m._count.attendance,
          motionCount: m._count.motions,
        })),
      };
    }),
  );

  app.get(
    "/api/admin/meetings/:id",
    withTenant(async (req, reply) => {
      const coopId = req.adminCoopId!;
      const { id } = req.params as { id: string };
      const meeting = await prisma.meeting.findFirst({
        where: { id, cooperativeId: coopId },
        include: {
          attendance: {
            orderBy: { createdAt: "asc" },
            include: {
              member: { select: { name: true, code: true, phone: true } },
              proxyForMember: { select: { name: true } },
            },
          },
          motions: {
            orderBy: { createdAt: "asc" },
            include: { votes: { select: { choice: true } } },
          },
        },
      });
      if (!meeting) return reply.code(404).send({ error: "Meeting not found" });

      const quorum = await quorumMet(coopId, meeting.id);
      return {
        ok: true,
        meeting: {
          id: meeting.id,
          type: meeting.type,
          title: meeting.title,
          status: meeting.status,
          scheduledAt: meeting.scheduledAt,
          openedAt: meeting.openedAt,
          closedAt: meeting.closedAt,
          quorumPercent: meeting.quorumPercent,
        },
        attendance: meeting.attendance.map((a) => ({
          id: a.id,
          memberId: a.memberId,
          memberName: a.member.name,
          memberCode: a.member.code,
          memberPhone: a.member.phone,
          present: a.present,
          proxyForMemberId: a.proxyForMemberId,
          proxyForName: a.proxyForMember?.name ?? null,
          createdAt: a.createdAt,
        })),
        motions: meeting.motions.map((m) => ({
          id: m.id,
          title: m.title,
          description: m.description,
          kind: m.kind,
          status: m.status,
          createdAt: m.createdAt,
          closedAt: m.closedAt,
          yes: m.votes.filter((v) => v.choice === "yes").length,
          no: m.votes.filter((v) => v.choice === "no").length,
          abstain: m.votes.filter((v) => v.choice === "abstain").length,
        })),
        quorum: {
          met: quorum.met,
          present: quorum.present,
          eligible: quorum.eligible,
          required: quorum.required,
          quorumPercent: quorum.quorumPercent,
        },
      };
    }),
  );

  app.get(
    "/api/admin/committees",
    withTenant(async (req) => {
      const coopId = req.adminCoopId!;
      const committees = await prisma.committee.findMany({
        where: { cooperativeId: coopId },
        orderBy: { type: "asc" },
        include: {
          members: {
            orderBy: { appointedAt: "asc" },
            include: { member: { select: { name: true, phone: true, code: true } } },
          },
          decisions: { where: { status: "pending" }, select: { id: true } },
        },
      });
      return {
        ok: true,
        committees: committees.map((c) => ({
          id: c.id,
          type: c.type,
          name: c.name,
          size: c.size,
          createdAt: c.createdAt,
          pendingDecisions: c.decisions.length,
          members: c.members.map((m) => ({
            id: m.id,
            memberId: m.memberId,
            name: m.member.name,
            phone: m.member.phone,
            code: m.member.code,
            role: m.role,
            active: m.active,
            appointedAt: m.appointedAt,
            termEndsAt: m.termEndsAt,
          })),
        })),
      };
    }),
  );

  // ---- Data-protection register (NDPA) ----
  app.get(
    "/api/admin/data-protection/dpia",
    withTenant(async (req) => {
      const coopId = req.adminCoopId!;
      const records = await prisma.dpiaRecord.findMany({
        where: { cooperativeId: coopId },
        orderBy: { createdAt: "desc" },
      });
      return {
        ok: true,
        records: records.map((r) => ({
          id: r.id,
          title: r.title,
          activity: r.activity,
          dataCategories: r.dataCategories,
          status: r.status,
          ownerName: r.ownerName,
          reviewedAt: r.reviewedAt,
          nextReviewAt: r.nextReviewAt,
          createdAt: r.createdAt,
        })),
      };
    }),
  );

  app.get(
    "/api/admin/data-protection/breaches",
    withTenant(async (req) => {
      const coopId = req.adminCoopId!;
      const breaches = await prisma.dataBreach.findMany({
        where: { cooperativeId: coopId },
        orderBy: { discoveredAt: "desc" },
      });
      return {
        ok: true,
        breaches: breaches.map((b) => ({
          id: b.id,
          reference: b.reference,
          title: b.title,
          description: b.description,
          discoveredAt: b.discoveredAt,
          occurredAt: b.occurredAt,
          affectedCount: b.affectedCount,
          dataCategories: b.dataCategories,
          containment: b.containment,
          status: b.status,
          ndpcNotifiedAt: b.ndpcNotifiedAt,
          ndpcReference: b.ndpcReference,
          subjectsNotifiedAt: b.subjectsNotifiedAt,
          createdAt: b.createdAt,
        })),
      };
    }),
  );

  app.get(
    "/api/admin/data-protection/consents",
    withTenant(async (req) => {
      const coopId = req.adminCoopId!;
      const rows = await prisma.dataConsent.groupBy({
        by: ["consentType", "granted"],
        where: { member: { cooperativeId: coopId } },
        _count: { _all: true },
      });
      const byType = new Map<string, { consentType: string; granted: number; denied: number }>();
      for (const row of rows) {
        const entry = byType.get(row.consentType) ?? {
          consentType: row.consentType,
          granted: 0,
          denied: 0,
        };
        if (row.granted) entry.granted += row._count._all;
        else entry.denied += row._count._all;
        byType.set(row.consentType, entry);
      }
      return { ok: true, consents: Array.from(byType.values()) };
    }),
  );

  // ---- Loan-loss provisions ----
  app.get(
    "/api/admin/provisions",
    withTenant(async (req) => {
      const coopId = req.adminCoopId!;
      const [coop, runs] = await Promise.all([
        prisma.cooperative.findUnique({
          where: { id: coopId },
          select: { loanLossProvisionBalance: true },
        }),
        prisma.provisionRun.findMany({
          where: { cooperativeId: coopId },
          orderBy: { createdAt: "desc" },
          take: 50,
          include: { _count: { select: { entries: true } } },
        }),
      ]);
      return {
        ok: true,
        balance: coop?.loanLossProvisionBalance ?? 0,
        runs: runs.map((r) => ({
          id: r.id,
          period: r.period,
          totalProvision: r.totalProvision,
          entryCount: r._count.entries,
          createdAt: r.createdAt,
        })),
      };
    }),
  );

  // ---- Wallet reconciliation history ----
  app.get(
    "/api/admin/reconciliation",
    withTenant(async (req) => {
      const coopId = req.adminCoopId!;
      const logs = await prisma.reconciliationLog.findMany({
        where: { cooperativeId: coopId },
        orderBy: { createdAt: "desc" },
        take: 50,
      });
      return { ok: true, logs };
    }),
  );

  // ---- Referral programme ----
  app.get(
    "/api/admin/referrals",
    withTenant(async (req) => {
      const coopId = req.adminCoopId!;
      const [referrals, withdrawals] = await Promise.all([
        prisma.referral.findMany({
          where: { cooperativeId: coopId },
          orderBy: { createdAt: "desc" },
          take: 100,
          include: {
            referrer: { select: { name: true, phone: true } },
            referredMember: { select: { name: true, phone: true } },
          },
        }),
        prisma.referralWithdrawal.findMany({
          where: { cooperativeId: coopId },
          orderBy: { createdAt: "desc" },
          take: 100,
          include: { member: { select: { name: true } } },
        }),
      ]);
      const summary = {
        total: referrals.length,
        pending: 0,
        qualified: 0,
        rewarded: 0,
        rejected: 0,
      };
      for (const r of referrals) {
        if (r.status in summary) summary[r.status as keyof typeof summary] += 1;
      }
      return {
        ok: true,
        summary,
        referrals: referrals.map((r) => ({
          id: r.id,
          referrerName: r.referrer.name,
          referrerPhone: r.referrer.phone,
          referredName: r.referredMember.name,
          referredPhone: r.referredMember.phone,
          code: r.code,
          status: r.status,
          rewardType: r.rewardType,
          rewardAmount: r.rewardAmount,
          qualifiedAt: r.qualifiedAt,
          rewardedAt: r.rewardedAt,
          createdAt: r.createdAt,
        })),
        withdrawals: withdrawals.map((w) => ({
          id: w.id,
          memberName: w.member.name,
          amount: w.amount,
          destination: w.destination,
          phone: w.phone,
          status: w.status,
          note: w.note,
          paidAt: w.paidAt,
          createdAt: w.createdAt,
        })),
      };
    }),
  );

  // ---- Refund requests (maker/checker) ----
  app.get(
    "/api/admin/refunds",
    withTenant(async (req) => {
      const coopId = req.adminCoopId!;
      const { status } = req.query as { status?: string };
      const trimmed = status?.trim();
      const refunds = await prisma.refundRequest.findMany({
        where: { cooperativeId: coopId, ...(trimmed ? { status: trimmed } : {}) },
        orderBy: { createdAt: "desc" },
        take: 100,
        include: { member: { select: { name: true, phone: true } } },
      });
      return {
        ok: true,
        refunds: refunds.map((r) => ({
          id: r.id,
          memberId: r.memberId,
          memberName: r.member.name,
          memberPhone: r.member.phone,
          amount: r.amount,
          reason: r.reason,
          status: r.status,
          createdAt: r.createdAt,
          approvedAt: r.approvedAt,
          paidAt: r.paidAt,
          payoutRef: r.payoutRef,
        })),
      };
    }),
  );

  app.post(
    "/api/admin/refunds/:id/reject",
    withTenant(async (req, reply) => {
      const coopId = req.adminCoopId!;
      const phone = req.adminPhone!;
      const superAuth = await requireSuper(req);
      if (!superAuth.ok) {
        return reply.code(403).send({ error: "Only super admins can reject refunds." });
      }
      const { id } = req.params as { id: string };
      const { reason: rawReason } = (req.body ?? {}) as { reason?: string };
      const reason = (rawReason ?? "").trim();
      if (reason.length < 3) {
        return reply.code(400).send({ error: "Give a short reason for rejecting the refund." });
      }
      const result = await rejectRefund(coopId, id, reason, {
        id: superAuth.actorId!,
        phone,
        role: "superadmin",
      });
      if (!result.ok) return reply.code(400).send({ error: result.message });
      return { ok: true, message: result.message };
    }),
  );

  app.get(
    "/api/admin/overview",
    withTenant(async (req) => {
      const coopId = req.adminCoopId!;
      const [memberCount, contributions, contributionAgg, loans, walletAgg, payoutAgg, branding] =
        await Promise.all([
          prisma.member.count({ where: { cooperativeId: coopId } }),
          prisma.contribution.count({ where: { cooperativeId: coopId } }),
          prisma.contribution.aggregate({
            where: { cooperativeId: coopId, status: "confirmed" },
            _sum: { amount: true },
          }),
          prisma.loan.count({
            where: { cooperativeId: coopId, status: { in: ["approved", "disbursed"] } },
          }),
          prisma.wallet.aggregate({
            where: { member: { cooperativeId: coopId } },
            _sum: { balance: true, totalSaved: true },
          }),
          prisma.payout.count({ where: { cooperativeId: coopId } }),
          getBranding(coopId),
        ]);

      return {
        memberCount,
        contributionCount: contributions,
        totalSaved: contributionAgg._sum.amount ?? 0,
        activeLoans: loans,
        walletBalance: walletAgg._sum.balance ?? 0,
        payoutCount: payoutAgg,
        branding,
      };
    }),
  );

  // WOCCU PEARLS financial-health ratios for the dashboard panel.
  app.get(
    "/api/admin/pearls",
    withTenant(async (req) => {
      const coopId = req.adminCoopId!;
      const pearls = await computePearls(coopId);
      return { ok: true, ...pearls };
    }),
  );

  app.get(
    "/api/admin/members",
    withTenant(async (req) => {
      const coopId = req.adminCoopId!;
      const query = req.query as { page?: string; limit?: string };
      const page = Math.max(1, Number(query.page ?? 1));
      const limit = Math.min(100, Number(query.limit ?? 20));
      const skip = (page - 1) * limit;
      const [members, total] = await Promise.all([
        prisma.member.findMany({
          where: { cooperativeId: coopId },
          select: {
            id: true,
            name: true,
            phone: true,
            email: true,
            code: true,
            role: true,
            status: true,
            cooperativeId: true,
            createdAt: true,
            wallet: true,
          },
          orderBy: { createdAt: "desc" },
          skip,
          take: limit,
        }),
        prisma.member.count({ where: { cooperativeId: coopId } }),
      ]);
      return { members, total, page, limit, totalPages: Math.ceil(total / limit) };
    }),
  );

  // Send a broadcast / individual message to members via their messaging channel.
  app.post(
    "/api/admin/messages/send",
    withTenant(async (req, reply) => {
      const coopId = req.adminCoopId!;
      const actorPhone = req.adminPhone!;
      const actorRole = req.adminRole ?? "admin";
      const {
        memberIds = [],
        toAll = false,
        subject = "",
        body,
      } = (req.body || {}) as {
        memberIds?: string[];
        toAll?: boolean;
        subject?: string;
        body?: string;
      };

      const text = String(body ?? "").trim();
      if (!text) {
        return reply.code(400).send({ error: "message body is required" });
      }

      // Resolve the intended recipients within this cooperative only.
      let targets: {
        id: string;
        code: string;
        phone: string;
        optedOut: boolean;
        altChannelId: string | null;
        preferredChannel: string | null;
      }[];
      if (toAll) {
        targets = await prisma.member.findMany({
          where: { cooperativeId: coopId, status: "active" },
          select: {
            id: true,
            code: true,
            phone: true,
            optedOut: true,
            altChannelId: true,
            preferredChannel: true,
          },
        });
      } else if (Array.isArray(memberIds) && memberIds.length > 0) {
        targets = await prisma.member.findMany({
          where: { id: { in: memberIds }, cooperativeId: coopId },
          select: {
            id: true,
            code: true,
            phone: true,
            optedOut: true,
            altChannelId: true,
            preferredChannel: true,
          },
        });
      } else {
        return reply.code(400).send({ error: "select at least one member or broadcast to all" });
      }

      const full = subject?.trim() ? `*${subject.trim()}*\n\n${text}` : text;

      let sent = 0;
      let skipped = 0;
      let failed = 0;
      const failures: string[] = [];
      for (const member of targets) {
        if (member.optedOut) {
          skipped += 1;
          continue;
        }
        try {
          const ok = await notifyMember(member, full);
          if (ok) {
            sent += 1;
          } else {
            failed += 1;
            failures.push(member.code);
          }
        } catch {
          failed += 1;
          failures.push(member.code);
        }
      }

      await audit({
        cooperativeId: coopId,
        actorId: "system",
        actorPhone,
        actorRole,
        action: "broadcast.send",
        targetType: toAll ? "all-members" : "members",
        detail: `Broadcast sent: ${sent} delivered, ${skipped} opted-out, ${failed} failed (${targets.length} targeted)`,
      });

      return {
        ok: true,
        targeted: targets.length,
        sent,
        skipped,
        failed,
        failures,
      };
    }),
  );

  app.get(
    "/api/admin/loans",
    withTenant(async (req) => {
      const coopId = req.adminCoopId!;
      const status = (req.query as { status?: string }).status;
      return prisma.loan.findMany({
        where: { cooperativeId: coopId, ...(status ? { status } : {}) },
        include: {
          member: { select: { name: true, phone: true } },
          guarantors: { include: { member: { select: { name: true, phone: true } } } },
          repayments: true,
        },
        orderBy: { createdAt: "desc" },
        take: 200,
      });
    }),
  );

  app.post(
    "/api/admin/loans/:id/approve",
    withTenant(async (req, reply) => {
      const coopId = req.adminCoopId!;
      const phone = req.adminPhone!;
      const { id } = req.params as { id: string };

      // Look up the admin member to get actorId and determine superadmin status
      const actor = await prisma.member.findFirst({
        where: { phone, cooperativeId: coopId },
      });
      if (!actor) return reply.code(401).send({ error: "actor not found" });

      // Superadmin is role-based only — no adminPhone alias override (matches chat path).
      const isSuper = actor.role === "superadmin";

      const loan = await prisma.loan.findFirst({ where: { id, cooperativeId: coopId } });
      if (!loan) return reply.code(404).send({ error: "loan not found in your cooperative" });

      const result = await approveLoan(id, {
        superAdmin: isSuper,
        actorId: actor.id,
        cooperativeId: coopId,
      });
      if (!result.ok) {
        return reply.code(400).send({ error: result.message });
      }
      return { ok: true, message: result.message };
    }),
  );

  app.post(
    "/api/admin/loans/:id/reject",
    withTenant(async (req, reply) => {
      const coopId = req.adminCoopId!;
      const { id } = req.params as { id: string };
      const loan = await prisma.loan.findFirst({ where: { id, cooperativeId: coopId } });
      if (!loan) return reply.code(404).send({ error: "loan not found" });
      if (loan.status !== "pending")
        return reply.code(400).send({ error: `loan is ${loan.status}` });
      return prisma.loan.update({ where: { id }, data: { status: "rejected" } });
    }),
  );

  app.get(
    "/api/admin/payouts",
    withTenant(async (req) => {
      const coopId = req.adminCoopId!;
      return prisma.payout.findMany({
        where: { cooperativeId: coopId },
        include: { member: { select: { name: true, phone: true } } },
        orderBy: { createdAt: "desc" },
        take: 100,
      });
    }),
  );

  app.get(
    "/api/admin/contributions",
    withTenant(async (req) => {
      const coopId = req.adminCoopId!;
      return prisma.contribution.findMany({
        where: { cooperativeId: coopId },
        include: { member: { select: { name: true, phone: true } } },
        orderBy: { createdAt: "desc" },
        take: 200,
      });
    }),
  );

  app.get(
    "/api/admin/annualreport/:year",
    withTenant(async (req) => {
      const coopId = req.adminCoopId!;
      const year = Number((req.params as { year: string }).year);
      const reportYear = Number.isFinite(year) && year > 2000 ? year : new Date().getFullYear();
      const startOfYear = new Date(reportYear, 0, 1);
      const endOfYear = new Date(reportYear + 1, 0, 1);

      const [
        contribAgg,
        loanAgg,
        repaymentAgg,
        dividendAgg,
        memberCount,
        reserve,
        eduAgg,
        devAgg,
        walletAgg,
      ] = await Promise.all([
        prisma.contribution.aggregate({
          where: {
            cooperativeId: coopId,
            status: "confirmed",
            createdAt: { gte: startOfYear, lt: endOfYear },
          },
          _sum: { amount: true },
        }),
        prisma.loan.aggregate({
          where: {
            cooperativeId: coopId,
            status: { in: ["approved", "disbursed"] },
            approvedAt: { gte: startOfYear, lt: endOfYear },
          },
          _sum: { amount: true },
          _count: true,
        }),
        prisma.loanRepayment.aggregate({
          where: { loan: { cooperativeId: coopId }, paidAt: { gte: startOfYear, lt: endOfYear } },
          _sum: { amount: true },
        }),
        prisma.dividend.aggregate({
          where: { cooperativeId: coopId, createdAt: { gte: startOfYear, lt: endOfYear } },
          _sum: { totalPool: true },
          _count: true,
        }),
        prisma.member.count({ where: { cooperativeId: coopId, status: "active" } }),
        prisma.cooperative.findUnique({
          where: { id: coopId },
          select: { reserveFundBalance: true },
        }),
        prisma.educationFund.aggregate({
          where: { cooperativeId: coopId },
          _sum: { amount: true },
        }),
        prisma.developmentFund.aggregate({
          where: { cooperativeId: coopId },
          _sum: { amount: true },
        }),
        prisma.wallet.aggregate({
          where: { member: { cooperativeId: coopId } },
          _sum: { balance: true },
        }),
      ]);

      const totalDividends = dividendAgg._sum.totalPool ?? 0;
      const perMember = memberCount > 0 ? Math.round(totalDividends / memberCount) : 0;

      return {
        year: reportYear,
        memberCount,
        totalContributions: contribAgg._sum.amount ?? 0,
        totalLoans: loanAgg._sum.amount ?? 0,
        loanCount: loanAgg._count,
        totalRepayments: repaymentAgg._sum.amount ?? 0,
        funds: {
          reserve: reserve?.reserveFundBalance ?? 0,
          education: eduAgg._sum.amount ?? 0,
          development: devAgg._sum.amount ?? 0,
        },
        dividends: { total: totalDividends, perMember, count: dividendAgg._count },
        walletBalance: walletAgg._sum.balance ?? 0,
      };
    }),
  );

  app.get(
    "/api/admin/withdrawals",
    withTenant(async (req) => {
      const coopId = req.adminCoopId!;
      return prisma.withdrawalRequest.findMany({
        where: { cooperativeId: coopId },
        include: { member: { select: { name: true, phone: true } } },
        orderBy: { createdAt: "desc" },
        take: 100,
      });
    }),
  );

  app.get(
    "/api/admin/polls",
    withTenant(async (req) => {
      const coopId = req.adminCoopId!;
      return prisma.purchasePoll.findMany({
        where: { cooperativeId: coopId },
        include: {
          creator: { select: { name: true } },
          options: {
            orderBy: { createdAt: "asc" },
            include: { _count: { select: { ballots: true } } },
          },
        },
        orderBy: { createdAt: "desc" },
        take: 20,
      });
    }),
  );

  // ---- Compliance (PL/AML): STR + PAYE ----

  app.get(
    "/api/admin/compliance/str",
    withTenant(async (req) => {
      const coopId = req.adminCoopId!;
      return prisma.sTR.findMany({
        where: { cooperativeId: coopId },
        include: { member: { select: { name: true, phone: true, code: true } } },
        orderBy: { createdAt: "desc" },
        take: 200,
      });
    }),
  );

  app.get(
    "/api/admin/compliance/paye",
    withTenant(async (req) => {
      const coopId = req.adminCoopId!;
      return prisma.pAYERecord.findMany({
        where: { cooperativeId: coopId },
        include: { member: { select: { name: true, phone: true, code: true } } },
        orderBy: [{ year: "desc" }, { month: "desc" }],
        take: 500,
      });
    }),
  );

  app.post(
    "/api/admin/compliance/export/:kind",
    withTenant(async (req, reply) => {
      const coopId = req.adminCoopId!;
      const kind = (req.params as { kind: string }).kind;
      if (kind !== "str" && kind !== "paye") {
        return reply.code(400).send({ error: "Unknown compliance export kind" });
      }
      const { runComplianceExport } = await import("../services/compliance-export.js");
      const result = await runComplianceExport(coopId, kind);
      if (!result.ok) return reply.code(400).send({ error: result.message });
      return { ok: true, message: result.message, files: result.files ?? [] };
    }),
  );

  // ---- Bulk member import ----

  app.post(
    "/api/admin/members/import",
    withTenant(async (req, reply) => {
      const coopId = req.adminCoopId!;
      const phone = req.adminPhone!;
      const actorRole = req.adminRole ?? "admin";
      const body = (req.body ?? {}) as { filename?: string; data?: string };
      if (!body.filename || !body.data) {
        return reply.code(400).send({ error: "filename and data (base64) are required" });
      }

      // Only CSV/Excel uploads (extension allowlist; the body limit + the 5MB
      // check below bound the byte size).
      const ext = (body.filename.split(".").pop() ?? "").toLowerCase();
      if (!["csv", "xlsx", "xls"].includes(ext)) {
        return reply.code(400).send({ error: "Unsupported file type — use .csv, .xlsx or .xls" });
      }

      // Rate limit: max 3 imports per 10 minutes per cooperative
      const rateKey = `import:${coopId}`;
      const rl = await checkRateLimit(rateKey, 3, 600);
      if (!rl.allowed) {
        return reply
          .code(429)
          .send({ error: "Too many import requests. Try again later.", retryAfter: rl.retryAfter });
      }

      const buffer = Buffer.from(body.data, "base64");
      if (buffer.length > 5 * 1024 * 1024) {
        return reply.code(400).send({ error: "File too large (max 5MB)" });
      }

      // Enforce cooperative member limit (from Subscription record)
      const sub = await prisma.subscription.findUnique({ where: { cooperativeId: coopId } });
      const memberLimit = sub?.memberLimit ?? 20;
      const currentCount = await prisma.member.count({ where: { cooperativeId: coopId } });
      if (currentCount >= memberLimit) {
        return reply.code(400).send({
          error: `Member limit reached (${memberLimit}). Remove members or upgrade the plan.`,
        });
      }

      const { bulkImportMembers } = await import("../services/bulk-import.js");
      const result = await bulkImportMembers(coopId, buffer, body.filename);

      // Audit log the import attempt
      await audit({
        cooperativeId: coopId,
        actorId: "system",
        actorPhone: phone,
        actorRole,
        action: "members.import",
        targetType: "members",
        detail: `Bulk import "${body.filename}": ${result.imported} imported, ${result.skipped} skipped, ${result.errors.length} errors`,
      });

      return result;
    }),
  );

  // ---- Employer deduction file ingestion ----

  const DEDUCTION_EXTS = [
    "csv",
    "xlsx",
    "xls",
    "pdf",
    "png",
    "jpg",
    "jpeg",
    "webp",
    "tif",
    "tiff",
    "bmp",
  ];

  app.post(
    "/api/admin/deductions/parse",
    withTenant(async (req, reply) => {
      const coopId = req.adminCoopId!;
      const body = (req.body ?? {}) as { filename?: string; data?: string };
      if (!body.filename || !body.data) {
        return reply.code(400).send({ error: "filename and data (base64) are required" });
      }
      const ext = (body.filename.split(".").pop() ?? "").toLowerCase();
      if (!DEDUCTION_EXTS.includes(ext)) {
        return reply.code(400).send({ error: `Unsupported file type: .${ext}` });
      }
      const buffer = Buffer.from(body.data, "base64");
      if (buffer.length > 10 * 1024 * 1024) {
        return reply.code(400).send({ error: "File too large (max 10MB)" });
      }
      const { ingestDeductionFile } = await import("../services/deduction-ingest.js");
      try {
        return await ingestDeductionFile(coopId, buffer, body.filename);
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message });
      }
    }),
  );

  app.post(
    "/api/admin/deductions/build",
    withTenant(async (req, reply) => {
      const coopId = req.adminCoopId!;
      const phone = req.adminPhone!;
      const body = (req.body ?? {}) as { filename?: string; data?: string; note?: string };
      if (!body.filename || !body.data) {
        return reply.code(400).send({ error: "filename and data (base64) are required" });
      }
      const ext = (body.filename.split(".").pop() ?? "").toLowerCase();
      if (!DEDUCTION_EXTS.includes(ext)) {
        return reply.code(400).send({ error: `Unsupported file type: .${ext}` });
      }
      const buffer = Buffer.from(body.data, "base64");
      if (buffer.length > 10 * 1024 * 1024) {
        return reply.code(400).send({ error: "File too large (max 10MB)" });
      }
      const { ingestDeductionFile } = await import("../services/deduction-ingest.js");
      const { buildBatchFromRows } = await import("../services/deductions.js");
      const { uploadBufferToS3 } = await import("../lib/s3.js");
      try {
        const ingested = await ingestDeductionFile(coopId, buffer, body.filename);
        const matched = ingested.rows
          .filter((r) => r.matched && r.memberId)
          .map((r) => ({ memberId: r.memberId as string, amount: r.amount }));
        const safeName = body.filename.replace(/[^\w.-]/g, "_");
        const key = `deductions/${coopId}/${Date.now()}-${safeName}`;
        const uploaded = await uploadBufferToS3(buffer, key);
        const result = await buildBatchFromRows(phone, matched, body.note, {
          key: uploaded ? key : undefined,
          name: body.filename,
        });
        if (!result.ok) return reply.code(400).send({ error: result.message });
        await audit({
          cooperativeId: coopId,
          actorPhone: phone,
          actorRole: req.adminRole ?? "admin",
          action: "deduction.batch.import",
          targetType: "deductionBatch",
          detail: `${body.filename}: ${matched.length} rows -> ${result.ref}`,
        });
        return {
          ok: true,
          ref: result.ref,
          message: result.message,
          warnings: ingested.warnings,
          unmatched: ingested.unmatchedCount,
        };
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message });
      }
    }),
  );

  app.post(
    "/api/admin/deductions/reconcile-statement",
    withTenant(async (req, reply) => {
      const coopId = req.adminCoopId!;
      const phone = req.adminPhone!;
      const body = (req.body ?? {}) as { filename?: string; data?: string };
      if (!body.filename || !body.data) {
        return reply.code(400).send({ error: "filename and data (base64) are required" });
      }
      const ext = (body.filename.split(".").pop() ?? "").toLowerCase();
      if (!["csv", "xlsx", "xls", "pdf"].includes(ext)) {
        return reply.code(400).send({ error: "Statement must be .csv, .xlsx, .xls or .pdf" });
      }
      const buffer = Buffer.from(body.data, "base64");
      if (buffer.length > 10 * 1024 * 1024) {
        return reply.code(400).send({ error: "File too large (max 10MB)" });
      }
      const { reconcileFromStatement } = await import("../services/deductions.js");
      try {
        const result = await reconcileFromStatement(coopId, buffer, body.filename);
        await audit({
          cooperativeId: coopId,
          actorPhone: phone,
          actorRole: req.adminRole ?? "admin",
          action: "deduction.statement.reconcile",
          targetType: "deductionBatch",
          detail: `${body.filename}: ${result.reconciled.join(", ") || "no matches"}`,
        });
        if (!result.ok) return reply.code(400).send({ error: result.message });
        return { ok: true, message: result.message, reconciled: result.reconciled };
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message });
      }
    }),
  );

  // ---- Grievances (member complaints) ----

  app.get(
    "/api/admin/grievances",
    withTenant(async (req) => {
      const coopId = req.adminCoopId!;
      return prisma.grievance.findMany({
        where: { cooperativeId: coopId },
        include: {
          member: { select: { name: true, phone: true, code: true } },
          resolvedBy: { select: { name: true } },
        },
        orderBy: { createdAt: "desc" },
        take: 200,
      });
    }),
  );

  app.post(
    "/api/admin/grievances/:id/resolve",
    withTenant(async (req, reply) => {
      const coopId = req.adminCoopId!;
      const phone = req.adminPhone!;
      const { id } = req.params as { id: string };
      const body = (req.body ?? {}) as { response?: string };
      const response = String(body.response ?? "").trim();
      if (!response) return reply.code(400).send({ error: "A response message is required" });

      const actor = await prisma.member.findFirst({ where: { phone, cooperativeId: coopId } });
      if (!actor) return reply.code(401).send({ error: "actor not found" });

      const grievance = await prisma.grievance.findFirst({
        where: { id, cooperativeId: coopId },
        include: { member: true },
      });
      if (!grievance) return reply.code(404).send({ error: "Grievance not found" });
      if (grievance.status === "resolved")
        return reply.code(400).send({ error: "Grievance is already resolved" });

      await prisma.grievance.update({
        where: { id: grievance.id },
        data: {
          status: "resolved",
          response: response.slice(0, 500),
          resolvedById: actor.id,
          resolvedAt: new Date(),
        },
      });

      await notifyMember(
        grievance.member,
        `✅ Your grievance *${grievance.id.slice(-6)}* has been resolved.\n\nResponse: ${response}`,
      ).catch(() => {});

      await audit({
        cooperativeId: coopId,
        actorId: actor.id,
        actorPhone: phone,
        actorRole: actor.role,
        action: "grievance.resolve",
        targetType: "grievance",
        targetId: grievance.id,
        detail: `Resolved grievance from ${grievance.member.name}`,
      });

      return {
        ok: true,
        message: `Grievance *${grievance.id.slice(-6)}* resolved. ${grievance.member.name} notified.`,
      };
    }),
  );

  // ---- Support Tickets ----

  app.get(
    "/api/admin/tickets",
    withTenant(async (req) => {
      const coopId = req.adminCoopId!;
      const status = (req.query as { status?: string }).status;
      return prisma.supportTicket.findMany({
        where: { cooperativeId: coopId, ...(status ? { status } : {}) },
        include: {
          member: { select: { name: true, phone: true, code: true } },
          assignedTo: { select: { name: true } },
        },
        orderBy: { createdAt: "desc" },
        take: 200,
      });
    }),
  );

  app.post(
    "/api/admin/tickets/:id/resolve",
    withTenant(async (req, reply) => {
      const coopId = req.adminCoopId!;
      const phone = req.adminPhone!;
      const { id } = req.params as { id: string };
      const body = (req.body ?? {}) as { note?: string };
      const note = String(body.note ?? "").trim();

      const actor = await prisma.member.findFirst({ where: { phone, cooperativeId: coopId } });
      if (!actor) return reply.code(401).send({ error: "actor not found" });

      const ticket = await prisma.supportTicket.findFirst({
        where: { id, cooperativeId: coopId },
        include: { member: true },
      });
      if (!ticket) return reply.code(404).send({ error: "Ticket not found" });
      if (ticket.status === "resolved")
        return reply.code(400).send({ error: "Ticket is already resolved" });

      await prisma.supportTicket.update({
        where: { id: ticket.id },
        data: {
          status: "resolved",
          assignedToId: actor.id,
          resolution: note.slice(0, 500) || null,
          resolvedAt: new Date(),
          firstResponseAt: ticket.firstResponseAt ?? new Date(),
        },
      });

      await notifyMember(
        ticket.member,
        `✅ Your ticket *${ticket.id.slice(-6)}* has been resolved.\n${note ? `Note: ${note}` : ""}`,
      ).catch(() => {});

      await audit({
        cooperativeId: coopId,
        actorId: actor.id,
        actorPhone: phone,
        actorRole: actor.role,
        action: "ticket.resolve",
        targetType: "ticket",
        targetId: ticket.id,
        detail: `Resolved ticket from ${ticket.member.name}`,
      });

      return {
        ok: true,
        message: `Ticket *${ticket.id.slice(-6)}* resolved. ${ticket.member.name} notified.`,
      };
    }),
  );

  // ---- Executive Posts (organogram) ----

  app.get(
    "/api/admin/posts",
    withTenant(async (req) => {
      const coopId = req.adminCoopId!;
      return prisma.coopPost.findMany({
        where: { cooperativeId: coopId },
        include: {
          incumbent: { select: { name: true, phone: true, code: true } },
        },
        orderBy: { title: "asc" },
      });
    }),
  );

  app.post(
    "/api/admin/posts",
    withTenant(async (req, reply) => {
      const superAuth = await requireSuper(req);
      if (!superAuth.ok)
        return reply.code(403).send({ error: "Only the super admin can create posts." });
      const coopId = req.adminCoopId!;
      const phone = req.adminPhone!;
      const body = (req.body ?? {}) as { title?: string };
      if (!body.title) return reply.code(400).send({ error: "Post title is required" });

      const { normalizeTitle } = await import("../services/posts.js");
      const title = normalizeTitle(String(body.title));
      const existing = await prisma.coopPost.findFirst({ where: { cooperativeId: coopId, title } });
      if (existing) return reply.code(400).send({ error: "A post with this title already exists" });

      const post = await prisma.coopPost.create({
        data: {
          cooperativeId: coopId,
          title,
          appointedById: superAuth.actorId,
          appointedAt: new Date(),
        },
      });

      await audit({
        cooperativeId: coopId,
        actorId: superAuth.actorId,
        actorPhone: phone,
        actorRole: "superadmin",
        action: "post.create",
        targetType: "post",
        targetId: post.id,
        detail: `Created post "${normalizeTitle(title)}"`,
      });

      return { ok: true, message: `Post "${normalizeTitle(title)}" created.` };
    }),
  );

  app.post(
    "/api/admin/posts/:id/assign",
    withTenant(async (req, reply) => {
      const superAuth = await requireSuper(req);
      if (!superAuth.ok)
        return reply.code(403).send({ error: "Only the super admin can assign posts." });
      const coopId = req.adminCoopId!;
      const phone = req.adminPhone!;
      const { id } = req.params as { id: string };
      const body = (req.body ?? {}) as { memberCode?: string };

      const post = await prisma.coopPost.findFirst({ where: { id, cooperativeId: coopId } });
      if (!post) return reply.code(404).send({ error: "Post not found" });

      let incumbentId: string | null = null;
      let memberName = "_vacant_";
      if (body.memberCode) {
        const member = await prisma.member.findFirst({
          where: { code: body.memberCode, cooperativeId: coopId },
        });
        if (!member)
          return reply.code(400).send({ error: `Member code ${body.memberCode} not found` });
        incumbentId = member.id;
        memberName = member.name;
      }

      await prisma.coopPost.update({
        where: { id: post.id },
        data: { incumbentId, appointedById: superAuth.actorId, appointedAt: new Date() },
      });

      await audit({
        cooperativeId: coopId,
        actorId: superAuth.actorId,
        actorPhone: phone,
        actorRole: "superadmin",
        action: "post.assign",
        targetType: "post",
        targetId: post.id,
        detail: `${body.memberCode ? `Assigned "${post.title}" to ${memberName}` : `Vacated "${post.title}"`}`,
      });

      return {
        ok: true,
        message: body.memberCode
          ? `"${post.title}" assigned to ${memberName}.`
          : `"${post.title}" is now vacant.`,
      };
    }),
  );

  // ---- Payroll ----

  app.get(
    "/api/admin/payroll",
    withTenant(async (req) => {
      const coopId = req.adminCoopId!;
      const { payrollOverview } = await import("../services/payroll.js");
      return { participants: await payrollOverview(coopId) };
    }),
  );

  app.post(
    "/api/admin/payroll/set",
    withTenant(async (req, reply) => {
      const superAuth = await requireSuper(req);
      if (!superAuth.ok)
        return reply.code(403).send({ error: "Only the super admin can set salaries." });
      const coopId = req.adminCoopId!;
      const body = (req.body ?? {}) as { memberCode?: string; amount?: number | "off" };
      if (!body.memberCode) return reply.code(400).send({ error: "memberCode is required" });

      const actor = await prisma.member.findFirst({
        where: { id: superAuth.actorId, cooperativeId: coopId },
      });
      if (!actor) return reply.code(401).send({ error: "actor not found" });

      const target = await prisma.member.findFirst({
        where: { code: body.memberCode, cooperativeId: coopId },
      });
      if (!target)
        return reply.code(400).send({ error: `Member code ${body.memberCode} not found` });

      const { setSalary } = await import("../services/payroll.js");
      const result = await setSalary(
        actor,
        target.phone,
        body.amount === "off" ? "off" : Number(body.amount),
      );
      if (!result.ok) return reply.code(400).send({ error: result.message });
      return { ok: true, message: result.message };
    }),
  );

  app.post(
    "/api/admin/payroll/run",
    withTenant(async (req, reply) => {
      const superAuth = await requireSuper(req);
      if (!superAuth.ok)
        return reply.code(403).send({ error: "Only the super admin can run payroll." });
      const coopId = req.adminCoopId!;
      const actor = await prisma.member.findFirst({
        where: { id: superAuth.actorId, cooperativeId: coopId },
      });
      if (!actor) return reply.code(401).send({ error: "actor not found" });

      const body = (req.body ?? {}) as { narration?: string };
      const narration = String(body.narration ?? "").trim();
      if (!narration) return reply.code(400).send({ error: "A narration is required" });

      const { runPayroll } = await import("../services/payroll.js");
      const result = await runPayroll(
        coopId,
        { id: actor.id, phone: actor.phone, role: actor.role },
        narration,
      );
      return {
        ok: result.ok,
        message: result.message,
        paid: result.paid ?? 0,
        total: result.total ?? 0,
      };
    }),
  );

  app.get(
    "/api/admin/payroll/history",
    withTenant(async (req) => {
      const coopId = req.adminCoopId!;
      const [paye, ledger] = await Promise.all([
        prisma.pAYERecord.findMany({
          where: { cooperativeId: coopId },
          include: { member: { select: { name: true, code: true } } },
          orderBy: [{ year: "desc" }, { month: "desc" }],
          take: 200,
        }),
        prisma.ledgerEntry.findMany({
          where: { cooperativeId: coopId, category: { in: ["salary", "stipend"] } },
          orderBy: { createdAt: "desc" },
          take: 100,
        }),
      ]);
      return { paye, ledger };
    }),
  );

  // ---- Reserves / Funds ----

  app.get(
    "/api/admin/funds",
    withTenant(async (req) => {
      const coopId = req.adminCoopId!;
      const [coop, reserve, education, development] = await Promise.all([
        prisma.cooperative.findUnique({
          where: { id: coopId },
          select: { reserveFundBalance: true },
        }),
        prisma.reserveAllocation.findMany({
          where: { cooperativeId: coopId },
          orderBy: { createdAt: "desc" },
          take: 50,
        }),
        prisma.educationFund.findMany({
          where: { cooperativeId: coopId },
          orderBy: { createdAt: "desc" },
          take: 50,
        }),
        prisma.developmentFund.findMany({
          where: { cooperativeId: coopId },
          orderBy: { createdAt: "desc" },
          take: 50,
        }),
      ]);
      const sum = (rows: { amount: number }[]) => rows.reduce((a, r) => a + r.amount, 0);
      return {
        reserveBalance: coop?.reserveFundBalance ?? 0,
        educationBalance: sum(education),
        developmentBalance: sum(development),
        allocations: reserve,
        education: education,
        development: development,
      };
    }),
  );

  // ---- Elections (management) ----

  app.get(
    "/api/admin/votes",
    withTenant(async (req) => {
      const coopId = req.adminCoopId!;
      return prisma.vote.findMany({
        where: { cooperativeId: coopId },
        include: {
          candidates: {
            include: {
              member: { select: { name: true, code: true } },
              _count: { select: { ballots: true } },
            },
          },
          _count: { select: { ballots: true } },
        },
        orderBy: { createdAt: "desc" },
        take: 50,
      });
    }),
  );

  async function requireSuper(req: {
    adminCoopId?: string;
    adminPhone?: string;
  }): Promise<{ ok: boolean; actorId?: string; phone?: string }> {
    const coopId = req.adminCoopId;
    const phone = req.adminPhone;
    if (!coopId || !phone) return { ok: false };
    const actor = await prisma.member.findFirst({ where: { phone, cooperativeId: coopId } });
    if (!actor || actor.role !== "superadmin") return { ok: false };
    return { ok: true, actorId: actor.id, phone };
  }

  app.post(
    "/api/admin/funds/reserve/allocate",
    withTenant(async (req, reply) => {
      const superAuth = await requireSuper(req);
      if (!superAuth.ok)
        return reply
          .code(403)
          .send({ error: "Only the super admin can allocate to the reserve fund." });
      const coopId = req.adminCoopId!;
      const phone = req.adminPhone!;
      const body = (req.body ?? {}) as { amount?: number; note?: string };
      const amount = Math.round(Number(body.amount ?? 0));
      if (!(amount > 0))
        return reply.code(400).send({ error: "A valid amount is required (in kobo)" });
      const note =
        String(body.note ?? "")
          .trim()
          .slice(0, 200) || null;

      const coop = await prisma.cooperative.findUnique({ where: { id: coopId } });
      if (!coop) return reply.code(404).send({ error: "Cooperative not found" });

      await prisma.cooperative.update({
        where: { id: coopId },
        data: { reserveFundBalance: coop.reserveFundBalance + amount },
      });
      await prisma.reserveAllocation.create({
        data: {
          cooperativeId: coopId,
          amount,
          source: "manual",
          note,
        },
      });

      await audit({
        cooperativeId: coopId,
        actorId: superAuth.actorId,
        actorPhone: phone,
        actorRole: "superadmin",
        action: "funds.reserve.allocate",
        targetType: "cooperative",
        amount,
        detail: `Manual reserve allocation of ${amount} kobo${note ? " — " + note : ""}`,
      });

      return { ok: true, message: "Reserve fund allocation recorded and balance updated." };
    }),
  );

  // ---- Elections (management) ----

  app.post(
    "/api/admin/votes/start",
    withTenant(async (req, reply) => {
      const superAuth = await requireSuper(req);
      if (!superAuth.ok)
        return reply.code(403).send({ error: "Only the super admin can start an election." });
      const body = (req.body ?? {}) as { kind?: string; scope?: string; title?: string };
      const { startVote } = await import("../services/votes.js");
      const result = await startVote(
        superAuth.phone!,
        body.kind ?? "",
        body.scope,
        body.title ?? "",
      );
      if (!result.ok) return reply.code(400).send({ error: result.message });
      return { ok: true, message: result.message, voteId: result.voteId };
    }),
  );

  app.post(
    "/api/admin/votes/:id/candidate",
    withTenant(async (req, reply) => {
      const superAuth = await requireSuper(req);
      if (!superAuth.ok)
        return reply.code(403).send({ error: "Only the super admin can add candidates." });
      const { id } = req.params as { id: string };
      const body = (req.body ?? {}) as { memberCode?: string };
      if (!body.memberCode) return reply.code(400).send({ error: "memberCode is required" });
      const { addCandidate } = await import("../services/votes.js");
      const result = await addCandidate(superAuth.phone!, id, body.memberCode);
      if (!result.ok) return reply.code(400).send({ error: result.message });
      return { ok: true, message: result.message };
    }),
  );

  app.post(
    "/api/admin/votes/:id/close",
    withTenant(async (req, reply) => {
      const superAuth = await requireSuper(req);
      if (!superAuth.ok)
        return reply.code(403).send({ error: "Only the super admin can close an election." });
      const { id } = req.params as { id: string };
      const { closeVote } = await import("../services/votes.js");
      const result = await closeVote(superAuth.phone!, id);
      if (!result.ok) return reply.code(400).send({ error: result.message });
      return { ok: true, message: result.message };
    }),
  );

  app.get(
    "/api/admin/votes/:id/results",
    withTenant(async (req, reply) => {
      const coopId = req.adminCoopId!;
      const { id } = req.params as { id: string };
      const vote = await prisma.vote.findFirst({
        where: { id, cooperativeId: coopId },
        select: { id: true },
      });
      if (!vote) return reply.code(404).send({ error: "Election not found" });
      const { getLiveTrend } = await import("../services/live-trends.js");
      const result = await getLiveTrend(coopId, id);
      if (!result.ok) return reply.code(400).send({ error: result.message });
      return { ok: true, results: result.message };
    }),
  );

  app.post(
    "/api/admin/votes/:id/export-pdf",
    withTenant(async (req, reply) => {
      const superAuth = await requireSuper(req);
      if (!superAuth.ok)
        return reply.code(403).send({ error: "Only the super admin can export results." });
      const coopId = req.adminCoopId!;
      const { id } = req.params as { id: string };
      const { exportElectionPdf } = await import("../services/election-export.js");
      const result = await exportElectionPdf(coopId, id);
      if (!result.ok) return reply.code(400).send({ error: result.message });
      return { ok: true, message: result.message, files: result.file ? [result.file] : [] };
    }),
  );
}
