import { prisma } from "../lib/prisma.js";
import { normalizePhone } from "../lib/phones.js";
import { formatBalance, getMemberByPhone } from "./cooperative.js";
import { notifyMember } from "../lib/messaging.js";
import {
  parseDeductionFile,
  type ParsedRow,
  type ParseResult,
} from "../lib/deduction-parse/index.js";

export interface MappedRow extends ParsedRow {
  matched: boolean;
  matchType?: "exact" | "fuzzy";
  matchConfidence?: number;
  memberId?: string;
  resolvedName?: string;
  reason?: string;
}

const FUZZY_MATCH_THRESHOLD = 0.85;
const FUZZY_AMBIGUITY_MARGIN = 0.05;

function normalizeNameTokens(name: string): string[] {
  const raw = name
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  const full = raw.filter((t) => t.length > 1);
  return (full.length >= 2 ? full : raw).sort();
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const curr = [i];
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
    }
    prev = curr;
  }
  return prev[n];
}

/** Token-order-invariant name similarity in [0, 1]. */
export function nameSimilarity(a: string, b: string): number {
  const sa = normalizeNameTokens(a).join(" ");
  const sb = normalizeNameTokens(b).join(" ");
  if (!sa || !sb) return 0;
  if (sa === sb) return 0.95;
  const maxLen = Math.max(sa.length, sb.length);
  return Math.max(0, 1 - levenshtein(sa, sb) / maxLen);
}

/**
 * Match parsed rows to members of a cooperative by code, phone, exact name, or
 * unambiguous fuzzy name similarity (>= 85%).
 */
export async function mapRowsToMembers(
  cooperativeId: string,
  rows: ParsedRow[],
): Promise<MappedRow[]> {
  const members = await prisma.member.findMany({
    where: { cooperativeId, status: "active" },
    select: { id: true, code: true, name: true, phone: true, contactPhone: true },
  });
  const byCode = new Map(members.map((m) => [m.code.toUpperCase(), m]));
  const byPhone = new Map<string, (typeof members)[number]>();
  for (const m of members) {
    byPhone.set(m.phone, m);
    if (m.contactPhone) byPhone.set(m.contactPhone, m);
  }
  const byName = new Map(members.map((m) => [m.name.toLowerCase(), m]));

  return rows.map((row) => {
    let match = row.memberCode ? byCode.get(row.memberCode.toUpperCase()) : undefined;
    if (!match && row.phone) {
      const p = normalizePhone(row.phone);
      if (p) match = byPhone.get(p);
    }
    if (!match && row.memberName) match = byName.get(row.memberName.toLowerCase());
    if (match) {
      return {
        ...row,
        matched: true,
        matchType: "exact",
        matchConfidence: 1,
        memberId: match.id,
        resolvedName: match.name,
      };
    }

    if (row.memberName) {
      let best: (typeof members)[number] | undefined;
      let bestScore = 0;
      let secondScore = 0;
      for (const m of members) {
        const score = nameSimilarity(row.memberName, m.name);
        if (score > bestScore) {
          secondScore = bestScore;
          bestScore = score;
          best = m;
        } else if (score > secondScore) {
          secondScore = score;
        }
      }
      if (
        best &&
        bestScore >= FUZZY_MATCH_THRESHOLD &&
        bestScore - secondScore >= FUZZY_AMBIGUITY_MARGIN
      ) {
        return {
          ...row,
          matched: true,
          matchType: "fuzzy",
          matchConfidence: Number(bestScore.toFixed(2)),
          memberId: best.id,
          resolvedName: best.name,
        };
      }
      if (best && bestScore >= FUZZY_MATCH_THRESHOLD) {
        return { ...row, matched: false, reason: "Ambiguous fuzzy name match" };
      }
    }

    return { ...row, matched: false, reason: "No matching member" };
  });
}

export interface IngestResult extends Omit<ParseResult, "rows"> {
  rows: MappedRow[];
  matchedCount: number;
  unmatchedCount: number;
}

/** Parse an uploaded file and match its rows to members. */
export async function ingestDeductionFile(
  cooperativeId: string,
  buffer: Buffer,
  filename: string,
): Promise<IngestResult> {
  const parsed = await parseDeductionFile(buffer, filename);
  const rows = await mapRowsToMembers(cooperativeId, parsed.rows);
  const matchedCount = rows.filter((r) => r.matched).length;
  return {
    ...parsed,
    rows,
    matchedCount,
    unmatchedCount: rows.length - matchedCount,
  };
}

/**
 * WhatsApp path: an admin sends a deduction file as a document or photo. Parse
 * it, match rows to members, and build a draft batch in one step.
 */
export async function handleDeductionUpload(
  phone: string,
  buffer: Buffer,
  filename: string,
): Promise<{ ok: boolean; message: string }> {
  const member = await getMemberByPhone(phone);
  if (!member) {
    return {
      ok: false,
      message: "You need to join a cooperative first. Reply *join <code>* to get started.",
    };
  }
  if (member.role !== "admin" && member.role !== "superadmin") {
    return { ok: false, message: "Only a co-op admin can upload a deduction file." };
  }
  const ingested = await ingestDeductionFile(member.cooperativeId, buffer, filename);
  const matched = ingested.rows
    .filter((r) => r.matched && r.memberId)
    .map((r) => ({ memberId: r.memberId as string, amount: r.amount }));
  if (matched.length === 0) {
    return {
      ok: false,
      message: `I couldn't match any rows in *${filename}* to members.${
        ingested.warnings.length ? " " + ingested.warnings.join(" ") : ""
      }`,
    };
  }
  const { buildBatchFromRows } = await import("./deductions.js");
  const { uploadBufferToS3 } = await import("../lib/s3.js");
  const safeName = filename.replace(/[^\w.-]/g, "_");
  const key = `deductions/${member.cooperativeId}/${Date.now()}-${safeName}`;
  const uploaded = await uploadBufferToS3(buffer, key);
  const result = await buildBatchFromRows(phone, matched, `Uploaded ${filename}`, {
    key: uploaded ? key : undefined,
    name: filename,
  });
  if (!result.ok) return { ok: false, message: result.message };

  if (result.ref) {
    void notifyMembersOfIngestedSchedule(member.cooperativeId, matched, result.ref, filename).catch(
      (err) => console.warn("[deduction-ingest] error in notifyMembersOfIngestedSchedule:", err),
    );
  }

  const fuzzyCount = ingested.rows.filter((r) => r.matched && r.matchType === "fuzzy").length;
  const fuzzyNote =
    fuzzyCount > 0
      ? `\n🔎 ${fuzzyCount} row(s) matched by fuzzy name similarity — please review the batch before approving.`
      : "";
  const warn =
    ingested.unmatchedCount > 0
      ? `\n⚠️ ${ingested.unmatchedCount} row(s) didn't match a member and were skipped.`
      : "";
  const notified = `\n📱 Notified ${matched.length} member(s) of their scheduled payroll deductions.`;
  return { ok: true, message: result.message + notified + fuzzyNote + warn };
}

/**
 * Notify members when an employer deduction spreadsheet is ingested and matched,
 * alerting them that their payroll schedule has been staged for processing.
 */
export async function notifyMembersOfIngestedSchedule(
  cooperativeId: string,
  matchedRows: Array<{ memberId: string; amount: number }>,
  batchRef: string,
  filename: string,
): Promise<number> {
  const memberIds = Array.from(new Set(matchedRows.map((r) => r.memberId)));
  const members = await prisma.member.findMany({
    where: { id: { in: memberIds }, cooperativeId, status: "active" },
  });
  const memberMap = new Map(members.map((m) => [m.id, m]));

  let sent = 0;
  for (const row of matchedRows) {
    const target = memberMap.get(row.memberId);
    if (!target) continue;

    const alertText =
      `🏢 *Payroll Deduction Staged*\n\n` +
      `Your employer payroll schedule (*${filename}*) has been processed by your cooperative.\n\n` +
      `• Scheduled Amount: *${formatBalance(row.amount)}*\n` +
      `• Batch Ref: *${batchRef}*\n\n` +
      `Your account will be credited once the employer bank remittance is reconciled.`;

    try {
      await notifyMember(target, alertText);
      sent++;
    } catch (err) {
      console.warn(`[deduction-ingest] failed to notify member ${target.id}:`, err);
    }
  }

  return sent;
}
