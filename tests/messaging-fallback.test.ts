import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma, cleanupDatabase } from "./setup.js";
import { sendText } from "../src/lib/messaging.js";
import {
  sendText as sendWhatsApp,
  sendTemplateMessage,
} from "../src/lib/whatsapp.js";

describe("WhatsApp 24h session window template & SMS fallback", () => {
  const phone = "2348099990001";
  const origTemplate = process.env.WHATSAPP_UTILITY_TEMPLATE_NAME;
  const origTermii = process.env.TERMII_API_KEY;
  const origFetch = globalThis.fetch;

  beforeEach(async () => {
    await cleanupDatabase();
    vi.clearAllMocks();
    delete process.env.WHATSAPP_UTILITY_TEMPLATE_NAME;
    delete process.env.TERMII_API_KEY;
  });

  afterEach(() => {
    if (origTemplate !== undefined) process.env.WHATSAPP_UTILITY_TEMPLATE_NAME = origTemplate;
    else delete process.env.WHATSAPP_UTILITY_TEMPLATE_NAME;
    if (origTermii !== undefined) process.env.TERMII_API_KEY = origTermii;
    else delete process.env.TERMII_API_KEY;
    globalThis.fetch = origFetch;
  });

  it("sends a Utility template when the 24h WhatsApp window has expired", async () => {
    await prisma.session.create({
      data: {
        phone,
        state: "idle",
        lastInboundAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
      },
    });
    process.env.WHATSAPP_UTILITY_TEMPLATE_NAME = "coop_utility_alert";

    const ok = await sendText({ to: phone, text: "Loan due tomorrow" });
    expect(ok).toBe(true);
    expect(vi.mocked(sendTemplateMessage)).toHaveBeenCalledWith({
      to: phone,
      templateName: "coop_utility_alert",
      bodyParams: ["Loan due tomorrow"],
    });
    expect(vi.mocked(sendWhatsApp)).not.toHaveBeenCalled();
  });

  it("falls back to Termii SMS when outside 24h and no template is configured", async () => {
    await prisma.session.create({
      data: {
        phone,
        state: "idle",
        lastInboundAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
      },
    });
    process.env.TERMII_API_KEY = "termii-test-key";
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const ok = await sendText({ to: phone, text: "*Contribution* due" });
    expect(ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("/api/sms/send");
    expect(JSON.parse(String(init.body))).toMatchObject({
      to: phone,
      sms: "Contribution due",
      api_key: "termii-test-key",
    });
    expect(vi.mocked(sendWhatsApp)).not.toHaveBeenCalled();
  });

  it("returns false cleanly without sending doomed free-form WhatsApp text if neither template nor SMS is configured", async () => {
    await prisma.session.create({
      data: {
        phone,
        state: "idle",
        lastInboundAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
      },
    });

    const ok = await sendText({ to: phone, text: "Reminder" });
    expect(ok).toBe(false);
    expect(vi.mocked(sendWhatsApp)).not.toHaveBeenCalled();
  });
});
