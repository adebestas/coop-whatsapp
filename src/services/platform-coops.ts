import { prisma } from "../lib/prisma.js";
import { invalidateCoopMeta, listCooperativeIds, withCoopContext } from "../lib/tenant-context.js";
import { sendText } from "../lib/messaging.js";
import { normalizePhone } from "../lib/phones.js";
import { cacheDel } from "../lib/cache.js";
import {
  COUNTRY_CURRENCY,
  currencyForCountry,
  isSupportedCountry,
  normalizeCountryCode,
} from "../lib/currency.js";
import { getRule } from "../lib/rule-registry.js";
import { platformPolicyVersion } from "./platform-policy-store.js";
import { uploadBufferToS3 } from "../lib/s3.js";
import {
  provisionCooperative,
  addCoopAdmin,
  type AddCoopAdminInput,
  type AddCoopAdminResult,
  type ProvisionCooperativeResult,
} from "./cooperative-provisioning.js";
import { getBranding, type BrandingConfig } from "./coop-config.js";
import { getEffectiveConfig } from "./platform-policy.js";
import { writePlatformAudit } from "./platform-audit.js";

/** The authenticated platform admin performing the action (from the developer preHandler). */
export interface PlatformActor {
  id: string;
  phone: string;
  role: string;
}

export interface CoopSummary {
  id: string;
  name: string;
  code: string;
  status: string;
  sandbox: boolean;
  plan: string;
  createdAt: Date;
  memberCount: number;
  adminCount: number;
}

export interface CreateCoopInput {
  name: string;
  code: string;
  state?: string;
  country?: string;
  currency?: string;
  /** Console shape: the first super-admin. */
  superAdmin?: { name?: string; phone: string };
  /** Provisioning shape (chat flow parity). */
  adminPhone?: string;
  adminName?: string;
  /** Optional CAC/CAMA registration number captured at creation time. */
  registrationNumber?: string;
}

/**
 * Minimal cross-coop summary. Every row is read inside its own tenant context —
 * never an unscoped query across coop-scoped tables. Full health stats land in
 * the Task 8 service.
 */
export async function listCoops(): Promise<CoopSummary[]> {
  const ids = await listCooperativeIds();
  const summaries: CoopSummary[] = [];
  for (const id of ids) {
    const summary = await withCoopContext(id, async () => {
      const coop = await prisma.cooperative.findUnique({ where: { id } });
      if (!coop) return null;
      const [memberCount, adminCount, subscription] = await Promise.all([
        prisma.member.count({ where: { cooperativeId: id } }),
        prisma.member.count({
          where: { cooperativeId: id, role: { in: ["admin", "superadmin"] } },
        }),
        prisma.subscription.findUnique({ where: { cooperativeId: id } }),
      ]);
      return {
        id: coop.id,
        name: coop.name,
        code: coop.code,
        status: coop.status,
        sandbox: coop.isSandbox,
        plan: subscription?.plan ?? "free",
        createdAt: coop.createdAt,
        memberCount,
        adminCount,
      } satisfies CoopSummary;
    });
    if (summary) summaries.push(summary);
  }
  return summaries;
}

/**
 * Provision a coop via the shared chat onboarding path and record the platform
 * action. `provisionCooperative` already sends the super-admin welcome itself.
 */
export async function createCoop(
  input: CreateCoopInput,
  actor?: PlatformActor,
): Promise<ProvisionCooperativeResult> {
  const adminPhone = normalizePhone(input.superAdmin?.phone ?? input.adminPhone ?? "");
  if (!adminPhone) throw new Error("a valid admin phone is required");

  const registrationNumber = normalizeComplianceValue(
    "registrationNumber",
    input.registrationNumber,
  );

  let country: string | undefined;
  if (input.country !== undefined && input.country !== "") {
    const iso = normalizeCountryCode(input.country);
    if (!iso || !isSupportedCountry(iso)) {
      throw new ComplianceInputError(
        `Unsupported country "${input.country}". Supported: ${Object.keys(COUNTRY_CURRENCY).join(", ")}`,
      );
    }
    country = iso;
  }

  let currency: string | undefined;
  if (input.currency !== undefined && input.currency !== "") {
    const reqCcy = input.currency.trim().toUpperCase();
    const effectiveCountry = country ?? "NG";
    const expectedCcy = currencyForCountry(effectiveCountry);
    if (reqCcy !== expectedCcy) {
      throw new ComplianceInputError(
        `Currency "${reqCcy}" does not match country "${effectiveCountry}" (expected "${expectedCcy}")`,
      );
    }
    currency = expectedCcy;
  }

  const result = await provisionCooperative({
    name: input.name,
    code: input.code,
    state: input.state,
    country,
    currency,
    adminPhone,
    adminName: input.superAdmin?.name ?? input.adminName,
    registrationNumber: registrationNumber ?? undefined,
  });

  if (actor) {
    await writePlatformAudit({
      actorId: actor.id,
      actorPhone: actor.phone,
      actorRole: actor.role,
      action: "coop.create",
      cooperativeId: result.cooperativeId,
      targetType: "cooperative",
      targetId: result.cooperativeId,
      detail: JSON.stringify({ name: input.name, code: result.code }),
    });
  }

  return result;
}

export interface CoopAdminView {
  id: string;
  name: string;
  phone: string;
  contactPhone: string | null;
  role: string;
  status: string;
  createdAt: Date;
}

/**
 * Coop detail: the coop row, its admins, and the effective (platform+coop)
 * config. All coop-scoped reads run inside the coop's context.
 */
export async function getCoopDetail(id: string): Promise<{
  cooperative: Awaited<ReturnType<typeof prisma.cooperative.findUnique>>;
  branding: BrandingConfig;
  admins: CoopAdminView[];
  config: Awaited<ReturnType<typeof getEffectiveConfig>>["config"];
  meta: Awaited<ReturnType<typeof getEffectiveConfig>>["meta"];
  rawConfig: Awaited<ReturnType<typeof prisma.cooperativeConfig.findUnique>> | null;
} | null> {
  return withCoopContext(id, async () => {
    const cooperative = await prisma.cooperative.findUnique({ where: { id } });
    if (!cooperative) return null;
    const admins = await prisma.member.findMany({
      where: { cooperativeId: id, role: { in: ["admin", "superadmin"] } },
      select: {
        id: true,
        name: true,
        phone: true,
        contactPhone: true,
        role: true,
        status: true,
        createdAt: true,
      },
      orderBy: { createdAt: "asc" },
    });
    const rawConfig = await prisma.cooperativeConfig.findUnique({ where: { cooperativeId: id } });
    const [{ config, meta }, branding] = await Promise.all([
      getEffectiveConfig(id),
      getBranding(id),
    ]);
    return { cooperative, branding, admins, config, meta, rawConfig };
  });
}

/** Whether a coop exists (tenant-scoped read). */
export async function coopExists(id: string): Promise<boolean> {
  const row = await withCoopContext(id, () =>
    prisma.cooperative.findUnique({ where: { id }, select: { id: true } }),
  );
  return row !== null;
}

/** Suspend or reactivate a coop. */
export async function setCoopStatus(
  id: string,
  status: "active" | "suspended",
  actor?: PlatformActor,
  reason?: string,
): Promise<void> {
  await withCoopContext(id, () => prisma.cooperative.update({ where: { id }, data: { status } }));
  if (actor) {
    await writePlatformAudit({
      actorId: actor.id,
      actorPhone: actor.phone,
      actorRole: actor.role,
      action: status === "suspended" ? "coop.suspend" : "coop.reactivate",
      cooperativeId: id,
      targetType: "cooperative",
      targetId: id,
      detail: JSON.stringify({ status, reason: reason ? reason.slice(0, 500) : null }),
    });
  }
}

/** Revoke every coop-admin session by invalidating tokens issued before now. */
export async function revokeCoopSessions(id: string, actor?: PlatformActor): Promise<void> {
  await withCoopContext(id, () =>
    prisma.cooperative.update({ where: { id }, data: { tokensValidAfter: new Date() } }),
  );
  if (actor) {
    await writePlatformAudit({
      actorId: actor.id,
      actorPhone: actor.phone,
      actorRole: actor.role,
      action: "coop.revoke_sessions",
      cooperativeId: id,
      targetType: "cooperative",
      targetId: id,
    });
  }
}

/**
 * Add (or promote) a coop admin. Spec §5.3 requires a welcome to be sent when a
 * NEW admin is created, so the provisioning service is wrapped here and the
 * temp PIN is delivered. A pure role update sends nothing.
 */
export async function addCoopAdminAndNotify(
  coopId: string,
  input: AddCoopAdminInput,
  actor?: PlatformActor,
): Promise<AddCoopAdminResult> {
  if (!(await coopExists(coopId))) throw new Error("cooperative not found");

  const result = await addCoopAdmin(coopId, input);

  if (result.created && result.tempPin) {
    const info = await withCoopContext(coopId, async () => {
      const coop = await prisma.cooperative.findUnique({
        where: { id: coopId },
        select: { name: true, code: true },
      });
      const member = await prisma.member.findUnique({
        where: { id: result.memberId },
        select: { code: true },
      });
      return { name: coop?.name ?? "", code: coop?.code ?? "", memberCode: member?.code ?? "" };
    });
    await sendText({
      to: input.phone,
      text:
        `🏦 You have been added to *${info.name}* as *${input.role}*.\n\n` +
        `Cooperative code: *${info.code}*\n` +
        `Your member code: *${info.memberCode}*\n` +
        `Your temporary PIN: *${result.tempPin}*\n\n` +
        `⚠️ *Change your PIN immediately* by replying: *setpin ${result.tempPin} <new pin>*\n\n` +
        `Reply *menu* to see all admin commands.`,
    });
  }

  if (actor) {
    await writePlatformAudit({
      actorId: actor.id,
      actorPhone: actor.phone,
      actorRole: actor.role,
      action: result.created ? "coop.admin.create" : "coop.admin.promote",
      cooperativeId: coopId,
      targetType: "member",
      targetId: result.memberId,
      detail: JSON.stringify({ role: input.role }),
    });
  }

  return result;
}

/**
 * Nigeria compliance metadata that a platform admin may set on a coop. Every
 * field is optional and nullable; only these keys are ever written (spec §4.8).
 */
export interface CoopComplianceInput {
  registrationNumber?: string | null;
  tin?: string | null;
  cvn?: string | null;
  scumlStatus?: string | null;
  dpoName?: string | null;
  dpoPhone?: string | null;
  dpoEmail?: string | null;
  ndpcRegistrationNumber?: string | null;
  ndpcRegisteredAt?: string | null;
  scumlNumber?: string | null;
  scumlFiledAt?: string | null;
  scumlExpiresAt?: string | null;
}

const COMPLIANCE_FIELDS = [
  "registrationNumber",
  "tin",
  "cvn",
  "scumlStatus",
  "dpoName",
  "dpoPhone",
  "dpoEmail",
  "ndpcRegistrationNumber",
  "ndpcRegisteredAt",
  "scumlNumber",
  "scumlFiledAt",
  "scumlExpiresAt",
] as const satisfies ReadonlyArray<keyof CoopComplianceInput>;

/** Compliance fields stored as dates (ISO YYYY-MM-DD in, UTC Date out). */
const COMPLIANCE_DATE_FIELDS = new Set<string>([
  "ndpcRegisteredAt",
  "scumlFiledAt",
  "scumlExpiresAt",
]);

function normalizeComplianceDate(key: string, raw: unknown): Date | null {
  const value = normalizeComplianceValue(key, raw);
  if (value === null) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new ComplianceInputError(`${key} must be a date in YYYY-MM-DD format`);
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new ComplianceInputError(`${key} must be a valid calendar date`);
  }
  return parsed;
}

/** A rejected compliance payload (bad type or no recognised field). Maps to 400. */
export class ComplianceInputError extends Error {}

/** Truncate an audit detail string to the platform log's cap. */
const AUDIT_DETAIL_MAX = 500;

/**
 * Validate and normalise one compliance value: `string | null` only. Blank /
 * whitespace-only strings become `null`; any other type is rejected so a nested
 * object can never be persisted as `"[object Object]"` in a regulatory field.
 */
export function normalizeComplianceValue(key: string, raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "string") throw new ComplianceInputError(`${key} must be a string`);
  return raw.trim() || null;
}

/**
 * Update only the whitelisted compliance fields on a coop. Unknown keys are
 * ignored; blank strings normalize to null. Audited.
 */
export async function setCoopCompliance(
  id: string,
  input: CoopComplianceInput,
  actor?: PlatformActor,
): Promise<void> {
  if (typeof input !== "object" || input === null) {
    throw new ComplianceInputError("invalid compliance payload");
  }
  const data: Record<string, string | Date | null> = {};
  for (const key of COMPLIANCE_FIELDS) {
    if (key in input) {
      data[key] = COMPLIANCE_DATE_FIELDS.has(key)
        ? normalizeComplianceDate(key, input[key])
        : normalizeComplianceValue(key, input[key]);
    }
  }
  if (Object.keys(data).length === 0) {
    throw new ComplianceInputError("no compliance fields provided");
  }
  await withCoopContext(id, () => prisma.cooperative.update({ where: { id }, data }));
  if (actor) {
    const detail = JSON.stringify(data);
    await writePlatformAudit({
      actorId: actor.id,
      actorPhone: actor.phone,
      actorRole: actor.role,
      action: "coop.compliance.set",
      cooperativeId: id,
      targetType: "cooperative",
      targetId: id,
      detail: detail.length > AUDIT_DETAIL_MAX ? detail.slice(0, AUDIT_DETAIL_MAX) : detail,
    });
  }
}

/** Change an existing coop member's admin role by member id. */
export async function setCoopAdminRole(
  coopId: string,
  memberId: string,
  role: "admin" | "superadmin",
  actor?: PlatformActor,
): Promise<void> {
  if (role !== "admin" && role !== "superadmin") {
    throw new ComplianceInputError("role must be admin or superadmin");
  }
  // Scope the write to BOTH ids: the route's `:id` is the cooperative the
  // caller believes they are editing, and a member id from another tenant must
  // not be promotable through it (RLS is off on SQLite/dev).
  const updated = await withCoopContext(coopId, () =>
    prisma.member.updateMany({
      where: { id: memberId, cooperativeId: coopId },
      data: { role },
    }),
  );
  if (updated.count === 0) {
    throw Object.assign(new Error("member not found"), { code: "P2025" });
  }
  if (actor) {
    await writePlatformAudit({
      actorId: actor.id,
      actorPhone: actor.phone,
      actorRole: actor.role,
      action: "coop.admin.set_role",
      cooperativeId: coopId,
      targetType: "member",
      targetId: memberId,
      detail: JSON.stringify({ role }),
    });
  }
}

/** Allowed configuration keys in CooperativeConfig */
export const ALLOWED_CONFIG_KEYS = new Set([
  "autoApproveLoans",
  "requireGuarantors",
  "statusEnabled",
  "loanProtectionEnabled",
  "directDebitEnabled",
  "regulatorReportingEnabled",
  "referralEnabled",
  "literacyCertificationEnabled",
  "allowShareRedemption",
  "loanInterestRate",
  "maxLoanMultiplier",
  "loanDurationMonths",
  "minLoanTermMonths",
  "maxLoanPerMember",
  "minMembershipMonths",
  "minGuarantors",
  "serviceChargePercent",
  "lateFinePercent",
  "minContribution",
  "minSavings",
  "minWithdrawal",
  "maxWithdrawal",
  "withdrawalCooldownMonths",
  "loanProtectionPercent",
  "referralRewardAmount",
  "referralRewardType",
  "reserveFundPercent",
  "educationFundPercent",
  "dividendCapPercent",
  "sharePrice",
  "minShares",
  "maxShares",
  "ombudsmanSlaDays",
  "agmQuorumPercent",
]);

/** Update features and configuration for a specific cooperative. */
export async function setCoopConfig(
  coopId: string,
  input: Record<string, unknown>,
  actor?: PlatformActor,
): Promise<{
  ok: boolean;
  cooperative: Awaited<ReturnType<typeof prisma.cooperative.findUnique>>;
  config: Awaited<ReturnType<typeof getEffectiveConfig>>["config"];
  meta: Awaited<ReturnType<typeof getEffectiveConfig>>["meta"];
  rawConfig: Awaited<ReturnType<typeof prisma.cooperativeConfig.findUnique>> | null;
}> {
  if (typeof input !== "object" || input === null) {
    throw new ComplianceInputError("invalid config payload");
  }

  const existingCoop = await withCoopContext(coopId, () =>
    prisma.cooperative.findUnique({ where: { id: coopId } }),
  );
  if (!existingCoop) throw new ComplianceInputError("cooperative not found");

  const { meta } = await getEffectiveConfig(coopId);

  const coopData: Record<string, unknown> = {};
  if (input.dailyPayoutLimit !== undefined) {
    const val = Number(input.dailyPayoutLimit);
    if (!Number.isFinite(val) || val < 0) {
      throw new ComplianceInputError("dailyPayoutLimit must be a non-negative number");
    }
    coopData.dailyPayoutLimit = Math.round(val);
  }
  if (input.status !== undefined) {
    if (input.status !== "active" && input.status !== "suspended") {
      throw new ComplianceInputError("status must be active or suspended");
    }
    coopData.status = input.status;
  }
  if (input.country !== undefined) {
    const iso = typeof input.country === "string" ? normalizeCountryCode(input.country) : null;
    if (!iso || !isSupportedCountry(iso)) {
      throw new ComplianceInputError(
        `Unsupported country "${String(input.country)}". Supported: ${Object.keys(COUNTRY_CURRENCY).join(", ")}`,
      );
    }
    if (iso !== existingCoop.country) {
      const moved = await withCoopContext(coopId, () =>
        prisma.journalEntry.count({ where: { cooperativeId: coopId } }),
      );
      if (moved > 0) {
        throw new ComplianceInputError(
          "country cannot be changed after money has moved in this cooperative",
        );
      }
    }
    coopData.country = iso;
    coopData.currency = currencyForCountry(iso);
  }
  if (input.currency !== undefined) {
    const targetCountry = (coopData.country as string | undefined) ?? existingCoop.country;
    const expectedCurrency = currencyForCountry(targetCountry);
    const reqCcy = typeof input.currency === "string" ? input.currency.trim().toUpperCase() : "";
    if (reqCcy !== expectedCurrency) {
      throw new ComplianceInputError(
        `currency is determined by country (${targetCountry} → ${expectedCurrency}) and cannot be overridden`,
      );
    }
  }
  if (Object.keys(coopData).length > 0) {
    await withCoopContext(coopId, () =>
      prisma.cooperative.update({ where: { id: coopId }, data: coopData }),
    );
    invalidateCoopMeta(coopId);
  }

  const configUpdates: Record<string, unknown> = {};

  for (const [key, val] of Object.entries(input)) {
    if (!ALLOWED_CONFIG_KEYS.has(key)) continue;

    // Check if key is locked by platform policy
    if (meta[key]?.locked) {
      throw new ComplianceInputError(
        `${key} is locked by platform policy and cannot be overridden at cooperative level`,
      );
    }

    const rule = getRule(key);

    if (typeof val === "boolean") {
      configUpdates[key] = val;
    } else if (typeof val === "string") {
      if (key === "referralRewardType") {
        if (!["wallet", "bank", "airtime"].includes(val)) {
          throw new ComplianceInputError("referralRewardType must be wallet, bank, or airtime");
        }
        configUpdates[key] = val;
      }
    } else if (typeof val === "number" && Number.isFinite(val)) {
      if (rule) {
        if (rule.min !== undefined && val < rule.min) {
          throw new ComplianceInputError(`${key} cannot be below statutory minimum (${rule.min})`);
        }
        if (rule.max !== undefined && val > rule.max) {
          throw new ComplianceInputError(`${key} cannot exceed statutory maximum (${rule.max})`);
        }
      }
      configUpdates[key] = Math.round(val);
    }
  }

  if (Object.keys(configUpdates).length > 0) {
    await withCoopContext(coopId, () =>
      prisma.cooperativeConfig.upsert({
        where: { cooperativeId: coopId },
        create: { cooperativeId: coopId, ...configUpdates },
        update: configUpdates,
      }),
    );
    await cacheDel(`coopconfig:${coopId}:v${platformPolicyVersion()}`);
  }

  if (actor) {
    await writePlatformAudit({
      actorId: actor.id,
      actorPhone: actor.phone,
      actorRole: actor.role,
      action: "coop.config.update",
      cooperativeId: coopId,
      targetType: "cooperative_config",
      targetId: coopId,
      detail: JSON.stringify({ ...coopData, ...configUpdates }).slice(0, 500),
    });
  }

  const updatedDetail = await getCoopDetail(coopId);
  return {
    ok: true,
    cooperative: updatedDetail!.cooperative,
    config: updatedDetail!.config,
    meta: updatedDetail!.meta,
    rawConfig: updatedDetail!.rawConfig,
  };
}

// ---- Cooperative logo upload ----

/** Maximum logo file size: 2 MB. */
const MAX_LOGO_BYTES = 2 * 1024 * 1024;

/** Allowed image MIME types / extensions. */
const ALLOWED_LOGO_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg"]);

export interface UploadCoopLogoResult {
  ok: boolean;
  logoUrl: string;
  stored: boolean; // true when persisted to S3; false when S3 is unconfigured (URL is a data-URI)
}

/**
 * Upload an image buffer as the cooperative's logo.
 *
 * - Validates extension and size at the boundary.
 * - If S3 is configured, uploads to `logos/<coopId>/<filename>` and stores the
 *   public (or proxy) URL on `BrandingConfig.logoUrl`.
 * - If S3 is NOT configured (local/dev), stores a `data:` URI so callers still
 *   get a usable URL without crashing.
 * - Writes a platform audit entry for every successful update.
 */
export async function uploadCoopLogo(
  coopId: string,
  buffer: Buffer,
  filename: string,
  actor?: PlatformActor,
): Promise<UploadCoopLogoResult> {
  const coop = await withCoopContext(coopId, () =>
    prisma.cooperative.findUnique({ where: { id: coopId }, select: { id: true, name: true } }),
  );
  if (!coop) {
    throw new ComplianceInputError("cooperative not found");
  }

  const ext = (filename.split(".").pop() ?? "").toLowerCase();
  if (!ALLOWED_LOGO_EXTENSIONS.has(ext)) {
    throw new ComplianceInputError(
      `Unsupported logo format ".${ext}" — use png, jpg, jpeg, gif, webp or svg`,
    );
  }

  if (buffer.byteLength === 0) {
    throw new ComplianceInputError("Logo file is empty");
  }

  if (buffer.byteLength > MAX_LOGO_BYTES) {
    throw new ComplianceInputError("Logo file too large (max 2 MB)");
  }

  const contentType =
    ext === "svg"
      ? "image/svg+xml"
      : ext === "webp"
        ? "image/webp"
        : ext === "gif"
          ? "image/gif"
          : ext === "png"
            ? "image/png"
            : "image/jpeg";

  // Deterministic S3 key: one file per coop (overwrites old logo automatically).
  const safeName = `logo.${ext}`;
  const key = `logos/${coopId}/${safeName}`;

  let logoUrl: string;
  let stored = false;

  const uploaded = await uploadBufferToS3(buffer, key, contentType);
  if (uploaded) {
    // Build the public URL from the same env the backup bucket uses.
    const bucket = process.env.BACKUP_BUCKET ?? "";
    const endpoint = process.env.BACKUP_ENDPOINT ?? "";
    const region = process.env.BACKUP_REGION ?? "eu-west-1";
    logoUrl = endpoint
      ? `${endpoint}/${bucket}/${key}`
      : `https://${bucket}.s3.${region}.amazonaws.com/${key}`;
    stored = true;
  } else {
    // Fallback: store as data-URI so the logo is still usable in dev/sandbox.
    logoUrl = `data:${contentType};base64,${buffer.toString("base64")}`;
  }

  await withCoopContext(coopId, () =>
    prisma.brandingConfig.upsert({
      where: { cooperativeId: coopId },
      create: { cooperativeId: coopId, displayName: coop.name, logoUrl },
      update: { logoUrl },
    }),
  );
  await cacheDel(`branding:${coopId}`);

  if (actor) {
    await writePlatformAudit({
      actorId: actor.id,
      actorPhone: actor.phone,
      actorRole: actor.role,
      action: "coop.logo.upload",
      cooperativeId: coopId,
      targetType: "cooperative",
      targetId: coopId,
      detail: JSON.stringify({ filename, stored, bytes: buffer.byteLength }),
    });
  }

  return { ok: true, logoUrl, stored };
}

/** Clear a cooperative's uploaded logo and invalidate its branding cache. */
export async function removeCoopLogo(
  coopId: string,
  actor?: PlatformActor,
): Promise<{ ok: boolean }> {
  const coop = await withCoopContext(coopId, () =>
    prisma.cooperative.findUnique({ where: { id: coopId }, select: { id: true, name: true } }),
  );
  if (!coop) {
    throw new ComplianceInputError("cooperative not found");
  }

  await withCoopContext(coopId, () =>
    prisma.brandingConfig.upsert({
      where: { cooperativeId: coopId },
      create: { cooperativeId: coopId, displayName: coop.name, logoUrl: null },
      update: { logoUrl: null },
    }),
  );
  await cacheDel(`branding:${coopId}`);

  if (actor) {
    await writePlatformAudit({
      actorId: actor.id,
      actorPhone: actor.phone,
      actorRole: actor.role,
      action: "coop.logo.remove",
      cooperativeId: coopId,
      targetType: "cooperative",
      targetId: coopId,
    });
  }

  return { ok: true };
}
