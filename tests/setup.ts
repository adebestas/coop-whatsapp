/**
 * Integration test setup.
 * Provides helpers for testing with a real database.
 *
 * Usage in tests:
 *   import { createTestApp, createTestMember, cleanupDatabase } from "./setup";
 */
import { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { PrismaClient } from "@prisma/client";
import { vi } from "vitest";

// Use SQLite for tests (local schema). `connection_limit=1` forces a single
// connection so `PRAGMA foreign_keys = OFF` in cleanupDatabase() reliably
// applies to the DELETEs (Prisma otherwise pools 9 connections and the pragma
// is connection-scoped).
export const prisma = new PrismaClient({
  datasources: {
    db: {
      url: "file:./dev.db?connection_limit=1",
    },
  },
});

// ===== Global Mocks =====
// Mock only the TRANSPORT layer, never src/lib/messaging.js itself.
// The messaging module is wrapped in vi.fn() instead of replaced, so real behaviour
// runs (opt-out suppression, WhatsApp 24h session window, channel selection) while
// existing `vi.mocked(sendText).mock.calls` assertions keep working. Replacing it
// with a pass-through stub — which is what this file used to do — silently hid all
// of that from the suite, and left console.log noise in the output.
vi.mock("../src/lib/whatsapp.js", () => ({
  sendText: vi.fn().mockResolvedValue(true),
  sendFlowMessage: vi.fn().mockResolvedValue(true),
  sendDocument: vi.fn().mockResolvedValue(true),
  sendInteractiveButtons: vi.fn().mockResolvedValue(true),
  sendTemplateMessage: vi.fn().mockResolvedValue(true),
}));

vi.mock("../src/lib/telegram.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/telegram.js")>();
  return {
    ...actual,
    sendTelegramMessage: vi.fn().mockResolvedValue(true),
    sendTelegramKeyboard: vi.fn().mockResolvedValue(1),
    deleteTelegramMessage: vi.fn().mockResolvedValue(true),
    getTelegramUpdates: vi.fn().mockResolvedValue([]),
    sendTelegramDocument: vi.fn().mockResolvedValue(true),
  };
});

vi.mock("../src/lib/messaging.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/messaging.js")>();
  return {
    ...actual,
    sendText: vi.fn(actual.sendText),
    sendSecurePrompt: vi.fn(actual.sendSecurePrompt),
    notifyMember: vi.fn(actual.notifyMember),
    sendDocument: vi.fn(actual.sendDocument),
  };
});

vi.mock("../src/lib/s3.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/s3.js")>();
  return {
    ...actual,
    uploadToS3: vi.fn(actual.uploadToS3),
    uploadBufferToS3: vi.fn(actual.uploadBufferToS3),
  };
});

// Mock payments module to avoid real API calls in tests. This mock is
// registered before the app import below, so a per-file mock of the same
// module would be inert — tests arm tests/payment-state.ts instead.
vi.mock("../src/services/payments/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/services/payments/index.js")>();
  const { paymentState } = await import("./payment-state.js");
  const { isSandboxMode } = await import("../src/lib/sandbox.js");
  return {
    ...actual,
    resolveProvider: vi.fn(async (preferred?: string, currency?: string) => {
      if (isSandboxMode()) return actual.resolveProvider(preferred, currency);
      return {
        name: "monnify",
        createVirtualAccount: vi.fn(async () => ({ accountNumber: "1234567890" })),
        payout: vi.fn(async () =>
          paymentState.payoutFails
            ? { ok: false, error: "insufficient balance" }
            : paymentState.payoutPending
              ? { ok: false, pending: true, error: "awaiting authorization" }
              : { ok: true, providerRef: "trx-1" },
        ),
        resolveAccount: vi.fn(async () =>
          paymentState.resolveFails
            ? { ok: false, error: "account not found" }
            : { ok: true, name: paymentState.resolveName },
        ),
        getTransferStatus: vi.fn(async () => ({ status: paymentState.transferStatus })),
        verifyWebhook: () => true,
        parseNotification: () => null,
      };
    }),
    isProviderAvailable: vi.fn().mockResolvedValue(true),
    markProviderDown: vi.fn(),
    markProviderUp: vi.fn(),
    getProviderStatus: vi.fn(),
  };
});

// Wrap `sendToBank` in a passthrough spy so tests can inject a throw AFTER a
// real payout (to exercise the refund-remedy "money may have moved" guard).
// Registered before the app import, so per-file mocks of this module are inert.
vi.mock("../src/services/disbursements.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/services/disbursements.js")>();
  return { ...actual, sendToBank: vi.fn(actual.sendToBank) };
});

import { generateMemberCode, hashPin } from "../src/lib/security.js";
import { clearMemberCache } from "../src/services/cooperative.js";
import { beforeAll, beforeEach } from "vitest";

// ===== Global Fixtures =====
// Wipe the DB ONCE before each test file. Many files clean up only a subset of
// tables by hand; without this, a row left behind by a previous file (e.g. a
// Payout/VoteBallot) makes the next file's `member.deleteMany()` fail with a
// foreign-key/unique-constraint error. cleanupDatabase() disables FK checks and
// deletes every table, so this makes the suite order-independent.
beforeAll(async () => {
  // The RLS isolation suite runs against PostgreSQL with the PostgreSQL-generated
  // client (see .github/workflows/ci.yml). The SQLite cleanup below would fail
  // there, so skip it — that suite manages its own fixtures.
  if ((process.env.DATABASE_URL ?? "").startsWith("postgres")) return;
  await cleanupDatabase();
});

// getMemberByPhone() memoises member rows for 30s and tests reuse the same phone
// numbers across cases, so a cached row from the previous test survives its own
// beforeEach DELETE and later writes fail with "No record was found for an update".
// Clearing the cache before every test isolates cases regardless of which cleanup
// helper the file happens to use.
beforeEach(() => {
  clearMemberCache();
});

// ===== Test App =====

let app: FastifyInstance | null = null;

/**
 * Create a test Fastify instance
 */
export async function createTestApp(): Promise<FastifyInstance> {
  if (!app) {
    app = buildApp();
    await app.ready();
  }
  return app;
}

/**
 * Close the test app
 */
export async function closeTestApp(): Promise<void> {
  if (app) {
    await app.close();
    app = null;
  }
}

// ===== Test Data =====

export interface TestCoop {
  id: string;
  code: string;
  name: string;
}

export interface TestMember {
  id: string;
  phone: string;
  code: string;
  name: string;
  role: string;
}

/**
 * Create a test cooperative
 */
export async function createTestCoop(code = "TEST01"): Promise<TestCoop> {
  const coop = await prisma.cooperative.upsert({
    where: { code },
    create: {
      name: `Test Coop ${code}`,
      code,
      state: "Lagos",
      adminPhone: "2348012345678",
    },
    update: {},
  });

  return { id: coop.id, code: coop.code, name: coop.name };
}

/**
 * Create a test member
 */
export async function createTestMember(
  coopId: string,
  options: {
    phone?: string;
    name?: string;
    role?: "member" | "admin" | "superadmin";
    pin?: string;
  } = {},
): Promise<TestMember> {
  const phone = options.phone || `23480${Math.floor(1000000 + Math.random() * 9000000)}`;
  const name = options.name || `Test User ${phone.slice(-4)}`;
  const role = options.role || "member";
  const pin = options.pin || "1234";

  let code = generateMemberCode();
  while (await prisma.member.findUnique({ where: { code } })) {
    code = generateMemberCode();
  }

  const member = await prisma.member.upsert({
    where: { cooperativeId_phone: { cooperativeId: coopId, phone } },
    create: {
      name,
      phone,
      code,
      pin: hashPin(pin),
      role,
      cooperativeId: coopId,
      wallet: { create: {} },
      consentAt: new Date(),
    },
    update: { role, name, consentAt: new Date() },
  });

  return {
    id: member.id,
    phone: member.phone,
    code: member.code,
    name: member.name,
    role: member.role,
  };
}

// ===== Database Helpers =====

/**
 * Clean up test data.
 *
 * Deletes every table in the database rather than a hand-maintained list: the
 * list silently drifted from the schema (it predates DataConsent, AccountOfficer,
 * GuarantorVerification and others), so rows survived between test files and made
 * unrelated tests fail depending on execution order. Foreign keys are disabled for
 * the duration so the order does not matter.
 */
export async function cleanupDatabase(): Promise<void> {
  clearMemberCache();
  const tables = await prisma.$queryRawUnsafe<{ name: string }[]>(
    `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_prisma%'`,
  );
  if (tables.length === 0) return;

  await prisma.$executeRawUnsafe(`PRAGMA foreign_keys = OFF`);
  try {
    // Delete children before parents. sqlite_master lists tables in creation
    // order (parents first), so reverse it. This is FK-safe even when the
    // `foreign_keys = OFF` pragma lands on a different pooled connection than
    // the DELETEs (Prisma uses a connection pool, so the pragma is not
    // guaranteed to apply to every connection).
    for (const table of [...tables].reverse()) {
      await prisma.$executeRawUnsafe(`DELETE FROM "${table.name}"`);
    }
  } finally {
    await prisma.$executeRawUnsafe(`PRAGMA foreign_keys = ON`);
  }
}

/**
 * Delete every row from the named Prisma models, in the order given.
 * Callers list children before parents so foreign keys stay satisfied.
 */
export async function deleteTables(tables: readonly string[]): Promise<void> {
  const delegates = prisma as unknown as Record<string, { deleteMany: () => Promise<unknown> }>;
  for (const table of tables) await delegates[table].deleteMany();
}

/**
 * Reset auto-increment IDs (PostgreSQL only)
 */
export async function resetAutoIncrement(): Promise<void> {
  const tables = [
    "Cooperative",
    "Member",
    "Wallet",
    "Contribution",
    "Loan",
    "LoanRepayment",
    "WithdrawalRequest",
    "ExternalPayment",
    "Payout",
    "AuditLog",
    "WebhookEvent",
    "Session",
  ];

  for (const table of tables) {
    try {
      await prisma.$executeRawUnsafe(`ALTER SEQUENCE "${table}_id_seq" RESTART WITH 1`);
    } catch {
      // Not PostgreSQL or sequence doesn't exist
    }
  }
}

// ===== Assertion Helpers =====

/**
 * Expect an error to be thrown
 */
export async function expectError(
  fn: () => Promise<unknown>,
  expectedMessage?: string,
): Promise<void> {
  try {
    await fn();
    throw new Error("Expected an error to be thrown");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (expectedMessage && !message.includes(expectedMessage)) {
      throw new Error(`Expected "${expectedMessage}" but got "${message}"`, { cause: err });
    }
  }
}

/**
 * Wait for a condition to be true
 */
export async function waitFor(
  fn: () => Promise<boolean>,
  timeoutMs = 5000,
  intervalMs = 100,
): Promise<void> {
  const start = Date.now();
  while (!(await fn())) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("Timeout waiting for condition");
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}
