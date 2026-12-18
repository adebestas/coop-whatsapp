/**
 * tests/coop-logo.test.ts
 *
 * Tests for cooperative logo upload, removal, branding lookup, PDF logo
 * embedding, and developer console / admin API endpoints.
 *
 * S3 is mocked (vi.mock on ../src/lib/s3.js) so tests run offline without
 * network access or real credentials. DB reads/writes use the real local SQLite DB.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { prisma, createTestCoop, createTestMember } from "./setup.js";
import { buildApp } from "../src/app.js";
import { hashPin } from "../src/lib/security.js";
import { resetRateLimit } from "../src/lib/cache.js";
import { totpAt } from "../src/lib/totp.js";
import { uploadBufferToS3 } from "../src/lib/s3.js";
import { uploadCoopLogo, removeCoopLogo } from "../src/services/platform-coops.js";
import { getBranding, resolveCoopLogoBuffer } from "../src/services/coop-config.js";
import { generateReceiptPdf } from "../src/services/receipt.js";
import { generateEStatementPdf } from "../src/services/estatement.js";
import { renderCertificatePdf } from "../src/services/literacy-certificate.js";

const mockUpload = vi.mocked(uploadBufferToS3);

process.env.ADMIN_JWT_SECRET ||= "test-platform-secret-0123456789";
const app = buildApp();
const TEST_TOTP_SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";

const pngBase64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const pngPixel = Buffer.from(pngBase64, "base64");

async function loginDev(
  phone: string,
  role: "owner" | "developer" | "support" = "developer",
): Promise<string> {
  await prisma.platformAdmin.create({
    data: {
      name: role,
      phone,
      role,
      pin: hashPin("123456"),
      mustChangePin: false,
      totpSecret: role === "support" ? null : TEST_TOTP_SECRET,
      totpEnabled: role !== "support",
    },
  });
  await resetRateLimit("devlogin:127.0.0.1");
  const res = await app.inject({
    method: "POST",
    url: "/api/developer/login",
    payload: {
      phone,
      pin: "123456",
      totp: role === "support" ? undefined : totpAt(TEST_TOTP_SECRET),
    },
  });
  expect(res.statusCode).toBe(200);
  return (res.headers["set-cookie"] as string).split(";")[0];
}

describe("uploadCoopLogo & branding", () => {
  let coopId: string;

  beforeEach(async () => {
    mockUpload.mockReset();
    mockUpload.mockResolvedValue(false);
    await prisma.platformAdmin.deleteMany();
    const coop = await createTestCoop(`LOGO${Math.floor(Math.random() * 9000 + 1000)}`);
    coopId = coop.id;
  });

  afterEach(() => {
    delete process.env.BACKUP_BUCKET;
    delete process.env.BACKUP_ENDPOINT;
    delete process.env.BACKUP_REGION;
  });

  it("stores a data-URI on BrandingConfig when S3 is not configured", async () => {
    const result = await uploadCoopLogo(coopId, pngPixel, "logo.png");

    expect(result.ok).toBe(true);
    expect(result.stored).toBe(false);
    expect(result.logoUrl).toMatch(/^data:image\/png;base64,/);

    const row = await prisma.brandingConfig.findUnique({
      where: { cooperativeId: coopId },
      select: { logoUrl: true },
    });
    expect(row?.logoUrl).toBe(result.logoUrl);

    const branding = await getBranding(coopId);
    expect(branding.logoUrl).toBe(result.logoUrl);
  });

  it("stores an S3 URL on BrandingConfig when upload succeeds", async () => {
    process.env.BACKUP_BUCKET = "test-bucket";
    process.env.BACKUP_REGION = "eu-west-1";
    delete process.env.BACKUP_ENDPOINT;
    mockUpload.mockResolvedValue(true);

    const result = await uploadCoopLogo(coopId, pngPixel, "logo.png");

    expect(result.ok).toBe(true);
    expect(result.stored).toBe(true);
    expect(result.logoUrl).toMatch(/^https:\/\/test-bucket\.s3\.eu-west-1\.amazonaws\.com\/logos\//);
    expect(result.logoUrl).toContain(coopId);

    const row = await prisma.brandingConfig.findUnique({
      where: { cooperativeId: coopId },
      select: { logoUrl: true },
    });
    expect(row?.logoUrl).toBe(result.logoUrl);
  });

  it("uses BACKUP_ENDPOINT when set", async () => {
    process.env.BACKUP_BUCKET = "mybucket";
    process.env.BACKUP_ENDPOINT = "https://s3.example.com";
    mockUpload.mockResolvedValue(true);

    const result = await uploadCoopLogo(coopId, pngPixel, "logo.png");

    expect(result.logoUrl).toMatch(/^https:\/\/s3\.example\.com\/mybucket\/logos\//);
  });

  it("rejects unsupported file extensions and empty files", async () => {
    await expect(uploadCoopLogo(coopId, pngPixel, "logo.bmp")).rejects.toThrow(
      /Unsupported logo format/,
    );
    await expect(uploadCoopLogo(coopId, Buffer.alloc(0), "logo.png")).rejects.toThrow(
      /empty/i,
    );
  });

  it("rejects files larger than 2 MB", async () => {
    const tooBig = Buffer.alloc(2 * 1024 * 1024 + 1);
    await expect(uploadCoopLogo(coopId, tooBig, "logo.png")).rejects.toThrow(/too large/);
  });

  it("rejects unknown cooperative id", async () => {
    await expect(uploadCoopLogo("nonexistent-id", pngPixel, "logo.png")).rejects.toThrow(
      /cooperative not found/,
    );
  });

  it("sets correct content-type for svg", async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>');
    const result = await uploadCoopLogo(coopId, svg, "logo.svg");
    expect(result.logoUrl).toMatch(/^data:image\/svg\+xml;base64,/);
  });

  it("overwrites the previous logo (idempotent key) and removes cleanly", async () => {
    mockUpload.mockResolvedValue(true);
    process.env.BACKUP_BUCKET = "test-bucket";
    process.env.BACKUP_REGION = "eu-west-1";
    delete process.env.BACKUP_ENDPOINT;

    await uploadCoopLogo(coopId, pngPixel, "logo.png");
    const result2 = await uploadCoopLogo(coopId, pngPixel, "logo.png");
    expect(result2.logoUrl).toMatch(/logos\/.+\/logo\.png$/);
    expect(mockUpload).toHaveBeenCalledTimes(2);

    const removed = await removeCoopLogo(coopId);
    expect(removed.ok).toBe(true);
    const branding = await getBranding(coopId);
    expect(branding.logoUrl).toBeNull();
  });

  it("decodes PNG data-URI for PDFKit documents (receipt, e-statement, certificate)", async () => {
    const uploaded = await uploadCoopLogo(coopId, pngPixel, "logo.png");
    const buf = await resolveCoopLogoBuffer(uploaded.logoUrl);
    expect(buf).not.toBeNull();
    expect(buf!.equals(pngPixel)).toBe(true);

    const receiptPdf = await generateReceiptPdf({
      reference: "RCP-1",
      type: "deposit",
      amount: 100000,
      currency: "GHS",
      cooperativeName: "Ghana Teachers Coop",
      logoBuffer: buf,
      memberName: "Ama Mensah",
      memberPhone: "2348000000001",
      date: new Date("2026-01-15T10:00:00Z"),
    });
    expect(receiptPdf.subarray(0, 4).toString()).toBe("%PDF");

    const stmtPdf = await generateEStatementPdf({
      cooperativeName: "Ghana Teachers Coop",
      currency: "GHS",
      logoBuffer: buf,
      memberName: "Ama Mensah",
      memberCode: "GTC/026/001",
      memberPhone: "2348000000001",
      periodLabel: "January 2026",
      generatedAt: new Date("2026-01-31T10:00:00Z"),
      openingBalance: 10000,
      closingBalance: 20000,
      totalCredit: 10000,
      totalDebit: 0,
      transactions: [],
    });
    expect(stmtPdf.subarray(0, 4).toString()).toBe("%PDF");

    const certPdf = await renderCertificatePdf(
      {
        referenceCode: "CERT-123456",
        score: 5,
        totalQuestions: 6,
        issuedAt: new Date("2026-01-15T10:00:00Z"),
      },
      { name: "Ama Mensah", code: "GTC/026/001" },
      { displayName: "Ghana Teachers Coop", logoBuffer: buf },
    );
    expect(certPdf.subarray(0, 4).toString()).toBe("%PDF");
  });

  it("supports Developer Console upload/detail/delete HTTP routes and surfaces logo in admin overview", async () => {
    const cookie = await loginDev("2348099900001", "developer");

    // Upload using a full browser FileReader data URL
    const uploadRes = await app.inject({
      method: "POST",
      url: `/api/developer/coops/${coopId}/logo`,
      headers: { cookie, "x-requested-with": "XMLHttpRequest" },
      payload: { filename: "coop.png", data: `data:image/png;base64,${pngBase64}` },
    });
    expect(uploadRes.statusCode).toBe(200);
    const uploadedBody = JSON.parse(uploadRes.body);
    expect(uploadedBody.ok).toBe(true);
    expect(uploadedBody.logoUrl).toMatch(/^data:image\/png;base64,/);

    // Developer GET detail includes branding.logoUrl
    const detailRes = await app.inject({
      method: "GET",
      url: `/api/developer/coops/${coopId}`,
      headers: { cookie },
    });
    expect(detailRes.statusCode).toBe(200);
    const detailBody = JSON.parse(detailRes.body);
    expect(detailBody.branding?.logoUrl).toBe(uploadedBody.logoUrl);

    // Admin overview surfaces branding.logoUrl for this cooperative
    const admin = await createTestMember(coopId, {
      phone: "2348099900099",
      role: "superadmin",
      pin: "4321",
    });
    await resetRateLimit(`login:acct:${admin.phone}`);
    await resetRateLimit("login:ip:127.0.0.1");
    const adminLogin = await app.inject({
      method: "POST",
      url: "/api/admin/login",
      payload: { phone: admin.phone, pin: "4321" },
    });
    expect(adminLogin.statusCode).toBe(200);
    const adminBody = JSON.parse(adminLogin.body);
    expect(adminBody.member.cooperative.logoUrl).toBe(uploadedBody.logoUrl);
    const adminCookie = (adminLogin.headers["set-cookie"] as string).split(";")[0];

    const overviewRes = await app.inject({
      method: "GET",
      url: "/api/admin/overview",
      headers: { cookie: adminCookie },
    });
    expect(overviewRes.statusCode).toBe(200);
    expect(JSON.parse(overviewRes.body).branding?.logoUrl).toBe(uploadedBody.logoUrl);

    // Support role cannot upload or delete logo
    const supportCookie = await loginDev("2348099900002", "support");
    const forbiddenUpload = await app.inject({
      method: "POST",
      url: `/api/developer/coops/${coopId}/logo`,
      headers: { cookie: supportCookie, "x-requested-with": "XMLHttpRequest" },
      payload: { filename: "coop.png", data: pngBase64 },
    });
    expect(forbiddenUpload.statusCode).toBe(403);

    // Delete logo
    const delRes = await app.inject({
      method: "DELETE",
      url: `/api/developer/coops/${coopId}/logo`,
      headers: { cookie, "x-requested-with": "XMLHttpRequest" },
    });
    expect(delRes.statusCode).toBe(200);
    expect((await getBranding(coopId)).logoUrl).toBeNull();
  });
});
