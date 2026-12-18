import { AsyncLocalStorage } from "node:async_hooks";
import {
  sendText as sendWhatsApp,
  sendFlowMessage,
  sendDocument as sendWhatsAppDocument,
  sendInteractiveButtons,
  sendTemplateMessage,
} from "./whatsapp.js";
import {
  sendTelegramMessage,
  sendTelegramKeyboard,
  buildPinKeyboard,
  sendTelegramDocument,
} from "./telegram.js";
import { config } from "../config.js";
import { prisma } from "./prisma.js";
import { enqueueDeferredSend } from "./deferred.js";

const WHATSAPP_SESSION_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Human pacing before a WhatsApp send. Skipped under NODE_ENV=test so the suite stays fast. */
const WHATSAPP_PACING_MS = process.env.NODE_ENV === "test" ? 0 : 1500;

export interface SimulatorMessage {
  to: string;
  type: "text" | "document" | "buttons" | "flow";
  text?: string;
  filename?: string;
  mimeType?: string;
  caption?: string;
  header?: string;
  footer?: string;
  buttons?: Array<{ id: string; title: string }>;
  timestamp: string;
}

interface SimulatorStore {
  phone: string;
  messages: SimulatorMessage[];
}

const simulatorStore = new AsyncLocalStorage<SimulatorStore>();

/**
 * Execute a conversation turn within an isolated simulator capture scope.
 * Every outbound message is recorded and returned without issuing real external
 * WhatsApp/Telegram network calls.
 */
export function runInSimulatorScope<T>(
  phone: string,
  fn: () => Promise<T>,
): Promise<{ result: T; messages: SimulatorMessage[] }> {
  const store: SimulatorStore = { phone, messages: [] };
  return simulatorStore.run(store, async () => {
    const result = await fn();
    return { result, messages: store.messages };
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Channel-aware message sender.
 *
 * User identifiers are channel-scoped:
 *   - WhatsApp: raw E.164 phone, e.g. "2348012345678"
 *   - Telegram: "tg:<chatId>", e.g. "tg:123456789"
 *
 * All bot services call sendText() and never need to know the channel.
 *
 * Inside a deferred-send scope (see src/lib/deferred.ts) the send is queued and
 * flushed after the surrounding transaction commits, so the transaction never
 * spans network I/O. Returns true optimistically in that case.
 */
export async function sendText(params: { to: string; text: string }): Promise<boolean> {
  if (enqueueDeferredSend(() => sendTextNow(params))) return true;
  return sendTextNow(params);
}

async function sendTextNow(params: { to: string; text: string }): Promise<boolean> {
  const { to, text } = params;

  // Simulator capture hook: capture in-memory and return immediately
  const sim = simulatorStore.getStore();
  if (sim) {
    sim.messages.push({
      to,
      type: "text",
      text,
      timestamp: new Date().toISOString(),
    });
    return true;
  }

  // WhatsApp 24-hour session window check: free-form messages outside 24h are
  // rejected by Meta, so use a pre-approved Utility template or SMS fallback.
  if (!to.startsWith("tg:")) {
    const session = await prisma.session.findUnique({ where: { phone: to } });
    if (session?.lastInboundAt) {
      const elapsed = Date.now() - session.lastInboundAt.getTime();
      if (elapsed > WHATSAPP_SESSION_WINDOW_MS) {
        const templateName = process.env.WHATSAPP_UTILITY_TEMPLATE_NAME?.trim();
        if (templateName) {
          const sentTemplate = await sendTemplateMessage({
            to,
            templateName,
            bodyParams: [text.slice(0, 1024)],
          });
          if (sentTemplate) return true;
        }
        if (await sendSmsFallback(to, text)) return true;
        console.warn(
          "[messaging] WhatsApp 24h window expired and no template or SMS fallback succeeded",
        );
        return false;
      }
    }
  }

  if (to.startsWith("tg:")) {
    return sendTelegramMessage(to.slice(3), text);
  }
  if (WHATSAPP_PACING_MS > 0) await sleep(WHATSAPP_PACING_MS);
  return sendWhatsApp({ to, text });
}

export interface SendDocumentParams {
  to: string;
  filename: string;
  mimeType: string;
  data: Buffer;
  caption?: string;
}

/**
 * Channel-aware document sender (deferred-send aware, like sendText).
 * WhatsApp: base64 document message. Telegram: multipart sendDocument.
 */
export async function sendDocument(params: SendDocumentParams): Promise<boolean> {
  if (enqueueDeferredSend(() => sendDocumentNow(params))) return true;
  return sendDocumentNow(params);
}

async function sendDocumentNow(params: SendDocumentParams): Promise<boolean> {
  const { to, filename, mimeType, data, caption } = params;
  const sim = simulatorStore.getStore();
  if (sim) {
    sim.messages.push({
      to,
      type: "document",
      filename,
      mimeType,
      caption,
      timestamp: new Date().toISOString(),
    });
    return true;
  }
  if (to.startsWith("tg:")) {
    return sendTelegramDocument({ chatId: to.slice(3), filename, data, caption });
  }
  return sendWhatsAppDocument({ to, filename, mimeType, data, caption });
}

/**
 * Channel-aware prompt for secrets (PIN / OTP).
 *
 * - Telegram: inline numeric keyboard — the PIN is tapped via callback queries
 *   and never rendered as chat text. The returned messageId tracks the card so
 *   the polling loop can update progress dots and tear it down on submit/cancel.
 * - WhatsApp: interactive Flow card with a masked passcode box when
 *   WHATSAPP_PIN_FLOW_ID is configured — the secret never renders in chat.
 *   Falls back to plain text if the card cannot be delivered.
 */
export async function sendSecurePrompt(params: {
  to: string;
  text: string;
  flowToken?: string;
}): Promise<{ sent: boolean; messageId?: number }> {
  const { to, text, flowToken } = params;

  const sim = simulatorStore.getStore();
  if (sim) {
    sim.messages.push({
      to,
      type: "flow",
      text,
      timestamp: new Date().toISOString(),
    });
    return { sent: true };
  }

  if (to.startsWith("tg:")) {
    const prompt = `${text}\n\nTap the digits below — your PIN is never typed as text. When done, press *✓ Done*.`;
    const messageId = await sendTelegramKeyboard(to.slice(3), prompt, buildPinKeyboard());
    return { sent: messageId !== null, messageId: messageId ?? undefined };
  }

  if (config.whatsapp.pinFlowId && flowToken) {
    const sent = await sendFlowMessage({
      to,
      flowId: config.whatsapp.pinFlowId,
      flowToken,
      cta: "Enter securely",
      body: text,
    });
    if (sent) return { sent: true };
    // Flow card failed (unpublished flow id, API hiccup) — degrade gracefully.
    // NOTE: Degrades to plaintext PIN prompt when the secure card isn't available.
  }
  return { sent: await sendText({ to, text }) };
}

/**
 * Channel-aware interactive button prompt (Xara style).
 * WhatsApp: native Interactive Buttons (up to 3 clickable buttons).
 * Telegram: inline keyboard callbacks.
 */
export async function sendButtonsPrompt(params: {
  to: string;
  text: string;
  buttons: { id: string; title: string }[];
  header?: string;
  footer?: string;
}): Promise<boolean> {
  const { to, text, buttons, header, footer } = params;

  const sim = simulatorStore.getStore();
  if (sim) {
    sim.messages.push({
      to,
      type: "buttons",
      text,
      header,
      footer,
      buttons,
      timestamp: new Date().toISOString(),
    });
    return true;
  }

  if (to.startsWith("tg:")) {
    const keyboard = [buttons.map((b) => ({ text: b.title, callback_data: b.id }))];
    return (await sendTelegramKeyboard(to.slice(3), text, keyboard)) !== null;
  }
  return sendInteractiveButtons({ to, body: text, buttons, header, footer });
}

/** Which platform does this channel id belong to? */
export function platformOf(channelId: string): "whatsapp" | "telegram" {
  return channelId.startsWith("tg:") ? "telegram" : "whatsapp";
}

/**
 * Deliver a NOTIFICATION to a member via their most-used platform — never
 * both, so nobody's phone gets the same alert twice. Falls back to the
 * primary chat when no alternate is linked. Interactive conversation replies
 * keep using sendText on the session's own channel.
 */
export async function notifyMember(
  member: {
    phone: string;
    altChannelId?: string | null;
    preferredChannel?: string | null;
    optedOut?: boolean | null;
  },
  text: string,
): Promise<boolean> {
  // Consent (NDPR): a member who answered NO must not receive outbound messages.
  // Inbound commands still work — the consent gate in conversation.ts only asks
  // un-asked members (consentAt === null && !optedOut).
  if (member.optedOut === true) return false;

  const preferred = member.preferredChannel ?? platformOf(member.phone);
  if (preferred !== platformOf(member.phone) && member.altChannelId) {
    return sendText({ to: member.altChannelId, text });
  }
  return sendText({ to: member.phone, text });
}

/**
 * Channel-aware template sender (WhatsApp only).
 * Telegram does not support template messages; falls back to plain text.
 */
export async function sendLongText(params: { to: string; text: string }): Promise<boolean> {
  const MAX_LEN = 3500;
  if (params.text.length <= MAX_LEN) return sendText(params);
  const parts = params.text.split("\n\n");
  let current = "";
  for (const part of parts) {
    if ((current + "\n\n" + part).length > MAX_LEN) {
      await sendText({ to: params.to, text: current.trim() });
      current = part;
    } else {
      current += (current ? "\n\n" : "") + part;
    }
  }
  if (current.trim()) await sendText({ to: params.to, text: current.trim() });
  return true;
}

/**
 * Fallback SMS delivery via Termii when a WhatsApp 24h session window has
 * expired and no WhatsApp Utility template is configured/delivered.
 */
export async function sendSmsFallback(to: string, text: string): Promise<boolean> {
  const apiKey = process.env.TERMII_API_KEY?.trim();
  if (!apiKey || to.startsWith("tg:")) return false;

  const baseUrl = (process.env.TERMII_BASE_URL ?? "https://api.ng.termii.com").replace(/\/$/, "");
  const sender = process.env.TERMII_SENDER_ID ?? "CoopApp";
  const smsText = text.replace(/[*_~`]/g, "").slice(0, 480);

  try {
    const res = await fetch(`${baseUrl}/api/sms/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        to,
        from: sender,
        sms: smsText,
        type: "plain",
        channel: "generic",
        api_key: apiKey,
      }),
    });
    if (!res.ok) {
      console.error(`[sms] Termii fallback failed (${res.status})`);
      return false;
    }
    return true;
  } catch (err) {
    console.error("[sms] Termii fallback error:", err);
    return false;
  }
}
