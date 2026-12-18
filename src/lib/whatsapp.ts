import { config } from "../config.js";

const API_BASE = "https://graph.facebook.com/v21.0";

export interface SendTextParams {
  to: string;
  text: string;
}

export interface SendDocumentParams {
  to: string;
  filename: string;
  mimeType: string;
  data: Buffer;
  caption?: string;
}

/**
 * Send a document (e.g. a PDF certificate) via the WhatsApp Cloud API.
 * The document is uploaded as a base64 media message.
 */
export async function sendDocument({
  to,
  filename,
  mimeType,
  data,
  caption,
}: SendDocumentParams): Promise<boolean> {
  const url = `${API_BASE}/${config.whatsapp.phoneNumberId}/messages`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.whatsapp.token}`,
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to,
      type: "document",
      document: {
        filename,
        mime_type: mimeType,
        caption: caption ?? "",
        data: data.toString("base64"),
      },
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    console.error(`[whatsapp] document send failed (${res.status}): ${body}`);
    return false;
  }
  return true;
}

export async function sendText({ to, text }: SendTextParams): Promise<boolean> {
  if (text.length > 4096) {
    text = text.substring(0, 4093) + "...";
  }
  const url = `${API_BASE}/${config.whatsapp.phoneNumberId}/messages`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.whatsapp.token}`,
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to,
      type: "text",
      text: { body: text },
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    console.error(`[whatsapp] send failed (${res.status}): ${body}`);
    return false;
  }
  return true;
}

export interface SendFlowParams {
  to: string;
  flowId: string;
  /** One-time token we generate; echoed back in the webhook response_json. */
  flowToken: string;
  cta: string;
  body: string;
}

/**
 * Send an interactive Flow card (e.g. the masked PIN entry form).
 * The user's input arrives later as a "nfm_reply" webhook, NOT as chat text,
 * so it never shows up in the conversation history.
 */
export async function sendFlowMessage({
  to,
  flowId,
  flowToken,
  cta,
  body,
}: SendFlowParams): Promise<boolean> {
  const url = `${API_BASE}/${config.whatsapp.phoneNumberId}/messages`;
  const parameters: Record<string, unknown> = {
    flow_message_version: "3",
    flow_token: flowToken,
    flow_id: flowId,
    flow_cta: cta,
    flow_action: "navigate",
    flow_action_payload: { screen: "SECURE_INPUT" },
  };
  if (config.whatsapp.pinFlowMode === "draft") {
    // Unpublished flows can only be sent in draft mode (testing).
    parameters.mode = "draft";
  }
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.whatsapp.token}`,
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to,
      type: "interactive",
      interactive: {
        type: "flow",
        body: { text: body },
        action: { name: "flow", parameters },
      },
    }),
  });

  if (!res.ok) {
    const errBody = await res.text();
    console.error(`[whatsapp] flow send failed (${res.status}): ${errBody}`);
    return false;
  }
  return true;
}

export interface InteractiveButton {
  id: string;
  title: string;
}

export interface SendButtonsParams {
  to: string;
  body: string;
  buttons: InteractiveButton[];
  header?: string;
  footer?: string;
}

/**
 * Send an interactive quick-reply button message (up to 3 buttons) via WhatsApp.
 * Clicking a button immediately returns its id/title to the inbound webhook.
 */
export async function sendInteractiveButtons({
  to,
  body,
  buttons,
  header,
  footer,
}: SendButtonsParams): Promise<boolean> {
  const url = `${API_BASE}/${config.whatsapp.phoneNumberId}/messages`;
  const formattedButtons = buttons.slice(0, 3).map((btn) => ({
    type: "reply",
    reply: {
      id: btn.id.slice(0, 256),
      title: btn.title.slice(0, 20),
    },
  }));

  const interactivePayload: Record<string, unknown> = {
    type: "button",
    body: { text: body },
    action: { buttons: formattedButtons },
  };
  if (header) {
    interactivePayload.header = { type: "text", text: header };
  }
  if (footer) {
    interactivePayload.footer = { text: footer };
  }

  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.whatsapp.token}`,
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to,
      type: "interactive",
      interactive: interactivePayload,
    }),
  });

  if (!res.ok) {
    const errBody = await res.text();
    console.error(`[whatsapp] button send failed (${res.status}): ${errBody}`);
    return false;
  }
  return true;
}

export interface SendTemplateParams {
  to: string;
  templateName: string;
  languageCode?: string;
  bodyParams?: string[];
}

/**
 * Send a pre-approved WhatsApp Utility/HSM template message.
 * Required by Meta when messaging members outside the 24-hour session window.
 */
export async function sendTemplateMessage({
  to,
  templateName,
  languageCode = "en",
  bodyParams = [],
}: SendTemplateParams): Promise<boolean> {
  const url = `${API_BASE}/${config.whatsapp.phoneNumberId}/messages`;
  const components =
    bodyParams.length > 0
      ? [
          {
            type: "body",
            parameters: bodyParams.map((text) => ({ type: "text", text: text.slice(0, 1024) })),
          },
        ]
      : undefined;

  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.whatsapp.token}`,
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to,
      type: "template",
      template: {
        name: templateName,
        language: { code: languageCode },
        ...(components ? { components } : {}),
      },
    }),
  });

  if (!res.ok) {
    const errBody = await res.text();
    console.error(`[whatsapp] template send failed (${res.status}): ${errBody}`);
    return false;
  }
  return true;
}
