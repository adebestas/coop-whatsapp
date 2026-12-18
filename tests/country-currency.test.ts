// tests/country-currency.test.ts
import { describe, it, expect, beforeEach } from "vitest";
import { currencyForCountry, countryForCurrency, countryFromPhone } from "../src/lib/currency.js";
import { createCooperative, clearMemberCache } from "../src/services/cooperative.js";
import { prisma, createTestCoop, createTestMember, cleanupDatabase } from "./setup.js";
import { handleAdminCommand } from "../src/services/admin.js";
import { postJournal } from "../src/services/journal.js";
import { buildApp } from "../src/app.js";
import { hashPin } from "../src/lib/security.js";
import { resetRateLimit } from "../src/lib/cache.js";
import { totpAt } from "../src/lib/totp.js";

process.env.ADMIN_JWT_SECRET ||= "test-platform-secret-0123456789";
const app = buildApp();
const TEST_TOTP_SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";

describe("country → currency", () => {
  it("maps countries to currencies", () => {
    expect(currencyForCountry("GH")).toBe("GHS");
    expect(currencyForCountry("gh")).toBe("GHS");
    expect(currencyForCountry("XX")).toBe("NGN");
  });

  it("maps currencies back to countries", () => {
    expect(countryForCurrency("KES")).toBe("KE");
    expect(countryForCurrency("XXX")).toBe("NG");
  });

  it("infers country from an E.164 phone (longest prefix wins)", () => {
    expect(countryFromPhone("+2348012345678")).toBe("NG");
    expect(countryFromPhone("+233201234567")).toBe("GH");
    expect(countryFromPhone("+254712345678")).toBe("KE");
    expect(countryFromPhone("+27821234567")).toBe("ZA");
    expect(countryFromPhone("08012345678")).toBeNull();
  });

  it("createCooperative infers country + currency from adminPhone", async () => {
    const coop = await createCooperative({
      name: "Accra Coop",
      code: `AC${Date.now()}`,
      adminPhone: "+233201234567",
    });
    expect(coop.country).toBe("GH");
    expect(coop.currency).toBe("GHS");
  });
});

describe("setconfig country guard", () => {
  beforeEach(async () => {
    clearMemberCache();
    await cleanupDatabase();
  });

  it("allows the country/currency change when no journal entry exists", async () => {
    const coop = await createTestCoop("CCY1");
    const admin = await createTestMember(coop.id, { phone: "2348000050001", role: "superadmin" });

    await handleAdminCommand(admin.phone, "setconfig", ["country", "GH"]);

    const after = await prisma.cooperative.findUnique({ where: { id: coop.id } });
    expect(after?.country).toBe("GH");
    expect(after?.currency).toBe("GHS");
  });

  it("blocks the country/currency change once any journal entry exists", async () => {
    const coop = await createTestCoop("CCY2");
    const admin = await createTestMember(coop.id, { phone: "2348000050011", role: "superadmin" });

    const posted = await postJournal({
      cooperativeId: coop.id,
      description: "Historical contribution",
      postings: [
        { account: "assets:bank", direction: "DEBIT", amount: 100000 },
        { account: "income:contribution", direction: "CREDIT", amount: 100000 },
      ],
    });
    expect(posted.posted).toBe(true);

    await handleAdminCommand(admin.phone, "setconfig", ["country", "GH"]);

    const after = await prisma.cooperative.findUnique({ where: { id: coop.id } });
    expect(after?.country).toBe("NG");
    expect(after?.currency).toBe("NGN");
  });

  it("normalizes country codes and rejects mismatched currency in createCooperative", async () => {
    const coop = await createCooperative({
      name: "Lowercase Country Coop",
      code: `LC${Date.now()}`,
      country: "gh",
    });
    expect(coop.country).toBe("GH");
    expect(coop.currency).toBe("GHS");

    await expect(
      createCooperative({
        name: "Mismatch Coop",
        code: `MM${Date.now()}`,
        country: "GH",
        currency: "NGN",
      }),
    ).rejects.toThrow(/does not match country/);
  });

  it("tells admin currency is set by country on setconfig currency", async () => {
    const coop = await createTestCoop("CCY3");
    const admin = await createTestMember(coop.id, { phone: "2348000050021", role: "superadmin" });

    await handleAdminCommand(admin.phone, "setconfig", ["currency", "GHS"]);

    const after = await prisma.cooperative.findUnique({ where: { id: coop.id } });
    expect(after?.country).toBe("NG");
    expect(after?.currency).toBe("NGN");
  });
});

describe("developer console currency-by-country enforcement", () => {
  let cookie: string;

  beforeEach(async () => {
    await prisma.platformAdmin.deleteMany();
    await resetRateLimit("devlogin:127.0.0.1");
    await prisma.platformAdmin.create({
      data: {
        name: "Dev",
        phone: "2348000060001",
        role: "developer",
        pin: hashPin("123456"),
        mustChangePin: false,
        totpSecret: TEST_TOTP_SECRET,
        totpEnabled: true,
      },
    });
    const login = await app.inject({
      method: "POST",
      url: "/api/developer/login",
      payload: { phone: "2348000060001", pin: "123456", totp: totpAt(TEST_TOTP_SECRET) },
    });
    expect(login.statusCode).toBe(200);
    cookie = (login.headers["set-cookie"] as string).split(";")[0];
  });

  it("derives currency from country on create and rejects mismatched currency or unknown country", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/developer/coops",
      headers: { cookie, "x-requested-with": "XMLHttpRequest" },
      payload: {
        name: "Accra Dev Coop",
        code: `AGH${Date.now()}`,
        country: "GH",
        superAdmin: { name: "Kwame", phone: "2348011112222" },
      },
    });
    expect(res.statusCode).toBe(200);
    const { cooperativeId } = JSON.parse(res.body);
    const created = await prisma.cooperative.findUnique({ where: { id: cooperativeId } });
    expect(created?.country).toBe("GH");
    expect(created?.currency).toBe("GHS");

    const badCountry = await app.inject({
      method: "POST",
      url: "/api/developer/coops",
      headers: { cookie, "x-requested-with": "XMLHttpRequest" },
      payload: {
        name: "Bad Country",
        code: `BC${Date.now()}`,
        country: "ZZ",
        superAdmin: { name: "Test", phone: "2348011112223" },
      },
    });
    expect(badCountry.statusCode).toBe(400);

    const mismatch = await app.inject({
      method: "POST",
      url: "/api/developer/coops",
      headers: { cookie, "x-requested-with": "XMLHttpRequest" },
      payload: {
        name: "Mismatch",
        code: `MC${Date.now()}`,
        country: "KE",
        currency: "NGN",
        superAdmin: { name: "Test", phone: "2348011112224" },
      },
    });
    expect(mismatch.statusCode).toBe(400);
  });

  it("updates currency automatically when changing country via config, and locks after ledger activity", async () => {
    const createdRes = await app.inject({
      method: "POST",
      url: "/api/developer/coops",
      headers: { cookie, "x-requested-with": "XMLHttpRequest" },
      payload: {
        name: "Kenya Switch Coop",
        code: `KS${Date.now()}`,
        country: "NG",
        superAdmin: { name: "Amina", phone: "2348011113333" },
      },
    });
    const { cooperativeId } = JSON.parse(createdRes.body);

    // Direct currency override without matching country must fail
    const badOverride = await app.inject({
      method: "PATCH",
      url: `/api/developer/coops/${cooperativeId}/config`,
      headers: { cookie, "x-requested-with": "XMLHttpRequest" },
      payload: { currency: "KES" },
    });
    expect(badOverride.statusCode).toBe(400);

    // Changing country updates currency automatically
    const switchRes = await app.inject({
      method: "PATCH",
      url: `/api/developer/coops/${cooperativeId}/config`,
      headers: { cookie, "x-requested-with": "XMLHttpRequest" },
      payload: { country: "KE" },
    });
    expect(switchRes.statusCode).toBe(200);
    expect(JSON.parse(switchRes.body).cooperative.country).toBe("KE");
    expect(JSON.parse(switchRes.body).cooperative.currency).toBe("KES");

    // Once money moves, country cannot be changed
    await postJournal({
      cooperativeId,
      description: "Opening deposit",
      postings: [
        { account: "assets:bank", direction: "DEBIT", amount: 50000 },
        { account: "income:contribution", direction: "CREDIT", amount: 50000 },
      ],
    });
    const lockedRes = await app.inject({
      method: "PATCH",
      url: `/api/developer/coops/${cooperativeId}/config`,
      headers: { cookie, "x-requested-with": "XMLHttpRequest" },
      payload: { country: "GH" },
    });
    expect(lockedRes.statusCode).toBe(400);
  });
});
