import { prisma } from "../lib/prisma.js";
import { cacheGet, cacheSet, cacheDel } from "../lib/cache.js";
import { getRule } from "../lib/rule-registry.js";
import { loadPlatformPolicyRows, platformPolicyVersion } from "./platform-policy-store.js";

const CACHE_TTL = 300; // 5 minutes

export interface CoopConfig {
  loanInterestRate: number;
  serviceChargePercent: number;
  minContribution: number;
  minSavings: number;
  minWithdrawal: number;
  maxWithdrawal: number;
  withdrawalCooldownMonths: number;
  lateFinePercent: number;
  maxLoanMultiplier: number;
  loanDurationMonths: number;
  minLoanTermMonths: number;
  maxLoanPerMember: number;
  minMembershipMonths: number;
  autoApproveLoans: boolean;
  requireGuarantors: boolean;
  minGuarantors: number;
  largeTxThreshold: number;
  reportingThreshold: number;
  pendingDividendRate: number | null;
  lastDividendRate: number | null;
  nextAGMDate: Date | null;
  literacyCertificationEnabled: boolean;
  literacyQuizPassMark: number;
  literacyQuizQuestionCount: number;
  certifiedLoanBoost: number;
  reserveFundPercent: number;
  educationFundPercent: number;
  dividendCapPercent: number;
}

export interface BrandingConfig {
  displayName: string;
  welcomeMessage: string | null;
  footerText: string | null;
  logoUrl: string | null;
}

export interface SubscriptionConfig {
  plan: string;
  status: string;
  memberLimit: number;
  monthlyPrice: number;
  currentPeriodEnd: Date | null;
}

const DEFAULT_CONFIG: CoopConfig = {
  loanInterestRate: 10,
  serviceChargePercent: 2,
  minContribution: 200000,
  minSavings: 100000,
  minWithdrawal: 500000,
  maxWithdrawal: 5000000,
  withdrawalCooldownMonths: 6,
  lateFinePercent: 5,
  maxLoanMultiplier: 3,
  loanDurationMonths: 12,
  minLoanTermMonths: 1,
  maxLoanPerMember: 0,
  minMembershipMonths: 0,
  autoApproveLoans: false,
  requireGuarantors: true,
  minGuarantors: 2,
  largeTxThreshold: 500_000_000,
  reportingThreshold: 500_000_000,
  pendingDividendRate: null,
  lastDividendRate: null,
  nextAGMDate: null,
  literacyCertificationEnabled: true,
  literacyQuizPassMark: 4,
  literacyQuizQuestionCount: 6,
  certifiedLoanBoost: 1,
  reserveFundPercent: 25,
  educationFundPercent: 10,
  dividendCapPercent: 5,
};

export async function getCoopConfig(cooperativeId: string): Promise<CoopConfig> {
  // Fold the platform-policy version into the key: a policy write bumps the
  // version, so every cached coop-config entry is invalidated at once.
  const cacheKey = `coopconfig:${cooperativeId}:v${platformPolicyVersion()}`;
  const cached = await cacheGet<CoopConfig>(cacheKey);
  if (cached) return cached;

  const config = await prisma.cooperativeConfig.findUnique({
    where: { cooperativeId },
  });

  const base: CoopConfig = config
    ? {
        loanInterestRate: config.loanInterestRate,
        serviceChargePercent: config.serviceChargePercent,
        minContribution: config.minContribution,
        minSavings: config.minSavings,
        minWithdrawal: config.minWithdrawal,
        maxWithdrawal: config.maxWithdrawal,
        withdrawalCooldownMonths: config.withdrawalCooldownMonths,
        lateFinePercent: config.lateFinePercent,
        maxLoanMultiplier: config.maxLoanMultiplier,
        loanDurationMonths: config.loanDurationMonths ?? DEFAULT_CONFIG.loanDurationMonths,
        minLoanTermMonths: config.minLoanTermMonths ?? DEFAULT_CONFIG.minLoanTermMonths,
        maxLoanPerMember: config.maxLoanPerMember ?? DEFAULT_CONFIG.maxLoanPerMember,
        minMembershipMonths: config.minMembershipMonths ?? DEFAULT_CONFIG.minMembershipMonths,
        autoApproveLoans: config.autoApproveLoans,
        requireGuarantors: config.requireGuarantors,
        minGuarantors: config.minGuarantors,
        // AML thresholds are platform-policy keys, not CooperativeConfig
        // columns; `applyPlatformPolicy` supplies the effective value below.
        largeTxThreshold: DEFAULT_CONFIG.largeTxThreshold,
        reportingThreshold: DEFAULT_CONFIG.reportingThreshold,
        pendingDividendRate: config.pendingDividendRate ?? null,
        lastDividendRate: config.lastDividendRate ?? null,
        nextAGMDate: config.nextAGMDate ?? null,
        literacyCertificationEnabled:
          config.literacyCertificationEnabled ?? DEFAULT_CONFIG.literacyCertificationEnabled,
        literacyQuizPassMark: config.literacyQuizPassMark ?? DEFAULT_CONFIG.literacyQuizPassMark,
        literacyQuizQuestionCount:
          config.literacyQuizQuestionCount ?? DEFAULT_CONFIG.literacyQuizQuestionCount,
        certifiedLoanBoost: config.certifiedLoanBoost ?? DEFAULT_CONFIG.certifiedLoanBoost,
        reserveFundPercent: config.reserveFundPercent ?? DEFAULT_CONFIG.reserveFundPercent,
        educationFundPercent: config.educationFundPercent ?? DEFAULT_CONFIG.educationFundPercent,
        dividendCapPercent: config.dividendCapPercent ?? DEFAULT_CONFIG.dividendCapPercent,
      }
    : { ...DEFAULT_CONFIG };

  // Always run the platform layer, including the "no row" path, so a coop with
  // no config row still picks up the platform policy. `base` is a copy, never
  // the shared DEFAULT_CONFIG, so the result is safe to cache and mutate.
  const result = await applyPlatformPolicy(base, config !== null);

  await cacheSet(cacheKey, result, CACHE_TTL);
  return result;
}

/**
 * Overlay the platform policy (defaults, bounds, lock) on top of a coop's base
 * config.
 *
 * `coopConfigured` distinguishes "the coop has a stored config row" from the
 * fallback DEFAULT_CONFIG. Without it the resolution could not tell a genuine
 * coop override from a default, and a coop with no row would never pick up a
 * platform value (Requirement: "a coop with no config row must still pick up a
 * platform policy default"). When the coop has no row, coop values are treated
 * as unset and the platform value / rule default wins.
 *
 * With zero PlatformPolicy rows this is a no-op that returns `{ ...base }`, so
 * the output is identical to the pre-platform behaviour.
 */
async function applyPlatformPolicy(base: CoopConfig, coopConfigured: boolean): Promise<CoopConfig> {
  const policies = await loadPlatformPolicyRows();
  const out = { ...base } as Record<string, unknown>;
  for (const [key, pol] of Object.entries(policies)) {
    const rule = getRule(key);
    if (!rule) continue;
    const platVal = pol.value === undefined ? rule.default : pol.value;
    const coopVal = coopConfigured ? (base as unknown as Record<string, unknown>)[key] : undefined;
    let value: unknown = pol.locked ? platVal : coopVal !== undefined ? coopVal : platVal;
    if (typeof value === "number") value = clamp(value, pol.min ?? rule.min, pol.max ?? rule.max);
    if (rule.type === "bool") value = Boolean(value);
    out[key] = value;
  }
  return out as unknown as CoopConfig;
}

// Defined locally (not imported from platform-policy.ts) to avoid a circular import.
function clamp(n: number, min?: number | null, max?: number | null): number {
  if (min !== null && min !== undefined && n < min) return min;
  if (max !== null && max !== undefined && n > max) return max;
  return n;
}

export async function updateCoopConfig(
  cooperativeId: string,
  updates: Partial<CoopConfig>,
): Promise<CoopConfig> {
  await prisma.cooperativeConfig.upsert({
    where: { cooperativeId },
    create: { cooperativeId, ...updates },
    update: updates,
  });
  await cacheDel(`coopconfig:${cooperativeId}:v${platformPolicyVersion()}`);
  return getCoopConfig(cooperativeId);
}

export async function getSubscription(cooperativeId: string): Promise<SubscriptionConfig> {
  const cacheKey = `subscription:${cooperativeId}`;
  const cached = await cacheGet<SubscriptionConfig>(cacheKey);
  if (cached) return cached;

  const sub = await prisma.subscription.findUnique({
    where: { cooperativeId },
  });

  const result: SubscriptionConfig = {
    plan: sub?.plan ?? "free",
    status: sub?.status ?? "active",
    memberLimit: sub?.memberLimit ?? 20,
    monthlyPrice: sub?.monthlyPrice ?? 0,
    currentPeriodEnd: sub?.currentPeriodEnd ?? null,
  };

  await cacheSet(cacheKey, result, CACHE_TTL);
  return result;
}

/** Read a cooperative's branding configuration (with 5-minute cache). */
export async function getBranding(cooperativeId: string): Promise<BrandingConfig> {
  const cacheKey = `branding:${cooperativeId}`;
  const cached = await cacheGet<BrandingConfig>(cacheKey);
  if (cached) return cached;

  const [row, coop] = await Promise.all([
    prisma.brandingConfig.findUnique({ where: { cooperativeId } }),
    prisma.cooperative.findUnique({ where: { id: cooperativeId }, select: { name: true } }),
  ]);

  const result: BrandingConfig = {
    displayName: row?.displayName ?? coop?.name ?? "Cooperative",
    welcomeMessage: row?.welcomeMessage ?? null,
    footerText: row?.footerText ?? null,
    logoUrl: row?.logoUrl ?? null,
  };

  await cacheSet(cacheKey, result, CACHE_TTL);
  return result;
}

/** Max logo size decoded/fetched for PDF embedding (2 MB). */
const MAX_PDF_LOGO_BYTES = 2 * 1024 * 1024;

/**
 * Decode a PNG/JPEG cooperative logo into a Buffer suitable for PDFKit `doc.image()`.
 * Returns `null` when absent, non-raster (e.g. SVG/WebP), or unreachable.
 */
export async function resolveCoopLogoBuffer(logoUrl?: string | null): Promise<Buffer | null> {
  if (!logoUrl) return null;

  const dataMatch = /^data:(image\/(?:png|jpeg|jpg));base64,([A-Za-z0-9+/=\s]+)$/i.exec(logoUrl);
  if (dataMatch) {
    const buf = Buffer.from(dataMatch[2], "base64");
    return buf.byteLength > 0 && buf.byteLength <= MAX_PDF_LOGO_BYTES ? buf : null;
  }

  if (logoUrl.startsWith("https://")) {
    try {
      const res = await fetch(logoUrl, { signal: AbortSignal.timeout(2000) });
      if (!res.ok) return null;
      const ct = (res.headers.get("content-type") ?? "").toLowerCase();
      if (!ct.includes("image/png") && !ct.includes("image/jpeg") && !ct.includes("image/jpg")) {
        return null;
      }
      const ab = await res.arrayBuffer();
      const buf = Buffer.from(ab);
      return buf.byteLength > 0 && buf.byteLength <= MAX_PDF_LOGO_BYTES ? buf : null;
    } catch {
      return null;
    }
  }

  return null;
}
