import { prisma } from "../lib/prisma.js";
import { hashPin } from "../lib/security.js";
import { recordReferral } from "./referrals.js";
import { screenAndRecord } from "./screening.js";
import { getRedis } from "../lib/cache.js";
import { countryFromPhone, currencyForCountry, normalizeCountryCode } from "../lib/currency.js";
import type { Prisma } from "@prisma/client";

/** Shape returned by `getMemberByPhone` (and therefore cached). */
type CachedMember = Prisma.MemberGetPayload<{
  include: { cooperative: true; wallet: true };
}>;

export { formatBalance } from "../lib/money.js";

export interface JoinResult {
  ok: boolean;
  message: string;
  memberId?: string;
}

/**
 * Generate a human-friendly, globally-unique member file number.
 *
 * Format: `{COOP}/{YYY}/{SEQ}` — e.g. `SC/026/081`
 *   - COOP = cooperative join code, uppercased (e.g. SC)
 *   - YYY  = last 3 digits of the join year, zero-padded (2026 -> 026)
 *   - SEQ  = atomic running per-coop sequence (081 = 81st member of this coop)
 *
 * The sequence is incremented atomically on the Cooperative row
 * (`memberSeq`), so it never collides even under concurrent registration.
 */
export async function generateMemberFileNumber(
  cooperativeId: string,
  coopCode: string,
  joinedAt: Date = new Date(),
): Promise<string> {
  const prefix = coopCode.trim().toUpperCase();
  const yy = String(joinedAt.getUTCFullYear() % 1000).padStart(3, "0");
  const { memberSeq } = await prisma.cooperative.update({
    where: { id: cooperativeId },
    data: { memberSeq: { increment: 1 } },
    select: { memberSeq: true },
  });
  return `${prefix}/${yy}/${String(memberSeq).padStart(3, "0")}`;
}

/**
 * Find an existing member by cooperative code + phone, or create them.
 */
export async function findOrCreateMember(
  phone: string,
  coopCode: string,
  name: string,
  pin: string,
  contactPhone?: string,
  email?: string,
  dateOfBirth?: Date,
  nextOfKin?: { name: string; phone: string },
  phoneVerified = false,
  referrerCode?: string,
): Promise<JoinResult> {
  const coop = await prisma.cooperative.findUnique({ where: { code: coopCode } });
  if (!coop) {
    return {
      ok: false,
      message: `We couldn't find a cooperative with code *${coopCode}*. Check the code and try again.`,
    };
  }

  const existing = await prisma.member.findUnique({
    where: { cooperativeId_phone: { cooperativeId: coop.id, phone } },
  });
  if (existing) {
    return {
      ok: false,
      message: `You're already a member of *${coop.name}*. Reply *menu* to see what you can do.`,
    };
  }

  // Platform lock: one account per person per cooperative. A member who
  // started on WhatsApp can't open a second account on Telegram (or
  // vice-versa) — transactions must be finished where they were started.
  const realPhone = contactPhone ?? (phone.startsWith("tg:") ? null : phone);
  if (realPhone) {
    const twin = await prisma.member.findFirst({
      where: {
        cooperativeId: coop.id,
        contactPhone: realPhone,
        NOT: [{ phone }],
      },
    });
    if (twin) {
      const platform = twin.phone.startsWith("tg:") ? "Telegram" : "WhatsApp";
      const newPlatform = phone.startsWith("tg:") ? "Telegram" : "WhatsApp";
      // Same human, second platform: link it as an alerts-only channel.
      // Notifications follow their most-used app; accounts stay singular so
      // transactions always happen in one place.
      await prisma.member.update({
        where: { id: twin.id },
        data: { altChannelId: phone },
      });
      return {
        ok: true,
        memberId: twin.id,
        message:
          `Welcome back, *${twin.name}*! Your account lives on *${platform}* — ` +
          `this *${newPlatform}* chat will now receive your alerts.\n\n` +
          `For saving, loans and withdrawals, keep using *${platform}*.`,
      };
    }
  }

  const code = await generateMemberFileNumber(coop.id, coop.code);

  const member = await prisma.member.create({
    data: {
      phone,
      // WhatsApp members are identified by their number already; only
      // Telegram users need a separately-collected real phone.
      contactPhone: realPhone,
      email,
      dateOfBirth,
      nextOfKinName: nextOfKin?.name,
      nextOfKinPhone: nextOfKin?.phone,
      phoneVerified,
      name,
      code,
      pin: hashPin(pin),
      cooperativeId: coop.id,
      wallet: { create: {} },
    },
  });

  // Capture the referral (if the member joined with a `ref <code>`). Never let a
  // bad/unknown code break onboarding — the referral is simply not recorded.
  if (referrerCode) {
    await recordReferral(coop.id, referrerCode, member.id).catch(() => {});
  }

  // CFT: screen the member (and their next-of-kin) against sanctions/PEP lists.
  // Never blocks onboarding by itself — the result is recorded and supers are
  // alerted; the payout gate blocks money-out to a matched name.
  try {
    const outcome = await screenAndRecord(name, {
      cooperativeId: coop.id,
      subjectType: "member",
      subjectId: member.id,
      subjectName: name,
    });
    await prisma.member.update({
      where: { id: member.id },
      data: { screeningStatus: outcome.status, screeningAt: new Date() },
    });
    if (nextOfKin?.name) {
      await screenAndRecord(nextOfKin.name, {
        cooperativeId: coop.id,
        subjectType: "nok",
        subjectId: member.id,
        subjectName: nextOfKin.name,
      });
    }
  } catch (err) {
    console.error("[cooperative] member screening failed", err);
  }

  return {
    ok: true,
    memberId: member.id,
    message: `Welcome, *${name}*! You're now a member of *${coop.name}*.\n\nYour member code is *${code}* — you'll share this with friends who need you as a guarantor.\n\nReply *menu* to see what you can do, or type *save 2000* to make your first contribution.`,
  };
}

const memberCache = new Map<string, { data: CachedMember; expires: number }>();
const CACHE_TTL = 30_000; // ms
const MEMBER_CACHE_PREFIX = "membercache:";

// Prisma DateTime values become ISO strings over JSON; revive them so a cached
// member has the same shape as a live query (callers use `.getTime()` etc.).
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
function reviveDates(_key: string, value: unknown): unknown {
  return typeof value === "string" && ISO_DATE.test(value) ? new Date(value) : value;
}

/**
 * Read a cached member. Redis is the shared cache (so an invalidation on one
 * instance is seen by the others); the in-memory map is a fallback when Redis
 * is unavailable. Returns null on a miss.
 */
async function readMemberCache(key: string): Promise<CachedMember | null> {
  const redis = getRedis();
  if (redis) {
    try {
      const raw = await redis.get(MEMBER_CACHE_PREFIX + key);
      if (raw) return JSON.parse(raw, reviveDates) as CachedMember;
    } catch {
      /* fall through to the in-memory cache */
    }
  }
  const local = memberCache.get(key);
  if (local && Date.now() < local.expires) return local.data;
  return null;
}

async function writeMemberCache(key: string, data: CachedMember): Promise<void> {
  const redis = getRedis();
  if (redis) {
    try {
      await redis.set(MEMBER_CACHE_PREFIX + key, JSON.stringify(data), "PX", CACHE_TTL);
      return;
    } catch {
      /* fall through */
    }
  }
  memberCache.set(key, { data, expires: Date.now() + CACHE_TTL });
}

async function deleteRedisKey(key: string): Promise<void> {
  const redis = getRedis();
  if (!redis) return;
  try {
    await redis.del(MEMBER_CACHE_PREFIX + key);
  } catch {
    /* ignore */
  }
}

async function deleteRedisPattern(phone: string): Promise<void> {
  const redis = getRedis();
  if (!redis) return;
  try {
    // `<coopId>:<phone>` keys (plus the bare `<phone>` key). Phone ids never
    // contain Redis glob metacharacters, so the pattern is safe.
    let cursor = "0";
    do {
      const [next, keys] = await redis.scan(
        cursor,
        "MATCH",
        `${MEMBER_CACHE_PREFIX}*:${phone}`,
        "COUNT",
        100,
      );
      cursor = next;
      if (keys.length) await redis.del(...keys);
    } while (cursor !== "0");
    await redis.del(MEMBER_CACHE_PREFIX + phone);
  } catch {
    /* ignore */
  }
}

/**
 * Clear the member cache — useful for tests.
 */
export function clearMemberCache(): void {
  memberCache.clear();
}

/**
 * Drop the cached member for a phone after a write that changes consent,
 * role or status fields. Clears both the shared Redis cache and the local map,
 * so another instance cannot serve the stale row. The consent gate in
 * conversation.ts reads `consentAt`/`optedOut` from this cache.
 */
export function invalidateMemberCache(phone: string, cooperativeId?: string): void {
  if (cooperativeId) {
    memberCache.delete(`${cooperativeId}:${phone}`);
    void deleteRedisKey(`${cooperativeId}:${phone}`);
    return;
  }
  // No cooperative given: drop every cached entry for this phone, including the
  // cooperative-scoped keys (`<coopId>:<phone>`) written by getMemberByPhone.
  memberCache.delete(phone);
  for (const key of memberCache.keys()) {
    if (key.endsWith(`:${phone}`)) memberCache.delete(key);
  }
  void deleteRedisPattern(phone);
}

/**
 * Resolve a member by phone — always scoped to a cooperative when one is
 * known, using the `@@unique([cooperativeId, phone])` constraint.
 *
 * When `cooperativeId` is omitted (the bare phone-only case), we FAIL CLOSED:
 * if the phone belongs to more than one cooperative we return `null` instead
 * of silently guessing which membership is meant (tenant isolation).
 */
export async function getMemberByPhone(phone: string, cooperativeId?: string) {
  const cacheKey = cooperativeId ? `${cooperativeId}:${phone}` : phone;
  const cached = await readMemberCache(cacheKey);
  if (cached) return cached;

  if (cooperativeId) {
    const member = await prisma.member.findUnique({
      where: { cooperativeId_phone: { cooperativeId, phone } },
      include: { cooperative: true, wallet: true },
    });
    if (member) await writeMemberCache(cacheKey, member);
    return member;
  }

  // Bare phone, no cooperative context: list up to 2 so ambiguity is visible.
  const candidates = await prisma.member.findMany({
    where: { phone },
    include: { cooperative: true, wallet: true },
    orderBy: { createdAt: "asc" },
    take: 2,
  });
  if (candidates.length > 1) {
    console.warn(
      `[coop] getMemberByPhone: phone ${phone} belongs to multiple cooperatives — refusing ambiguous phone-only lookup`,
    );
    return null;
  }
  const member = candidates[0] ?? null;
  if (member) await writeMemberCache(cacheKey, member);
  return member;
}

export async function createCooperative(data: {
  name: string;
  code: string;
  adminPhone?: string;
  state?: string;
  registrationNumber?: string;
  country?: string;
  currency?: string;
}) {
  if (!data.registrationNumber) {
    console.warn(
      `[compliance] Cooperative "${data.name}" created without a registration number. Registration number is required under CAMA for legal recognition.`,
    );
  }
  const explicitCountry = normalizeCountryCode(data.country);
  const country =
    explicitCountry ?? (data.adminPhone ? countryFromPhone(data.adminPhone) : null) ?? "NG";
  const currency = currencyForCountry(country);
  const requestedCurrency = data.currency?.trim().toUpperCase();
  if (requestedCurrency && requestedCurrency !== currency) {
    throw new Error(
      `Currency ${requestedCurrency} does not match country ${country} (expected ${currency})`,
    );
  }
  return prisma.cooperative.create({
    data: {
      name: data.name,
      code: data.code,
      adminPhone: data.adminPhone,
      state: data.state,
      registrationNumber: data.registrationNumber,
      country,
      currency,
    },
  });
}
