// Sender side of 1:1 DM guest invites: format the `buzz-host-invite` fence (v1
// payload) and deliver it in a Buzz DM. invite.js is the recipient side.
import {
  HEX64,
  INVITE_FENCE,
  TOKEN_RE,
  extractHost,
  normalizeWsUrl,
  parseInviteRoutes,
} from "./invite.js";

export function formatInviteMessage({
  url,
  token,
  label,
  ownerPubkey,
  routes,
}) {
  const cleanUrl = normalizeWsUrl(url);
  if (!cleanUrl)
    throw new Error("Guest invite requires a valid wss:// server URL.");
  const cleanToken = String(token ?? "").trim();
  if (!TOKEN_RE.test(cleanToken))
    throw new Error("Guest invite requires a valid access token.");
  const host = extractHost(cleanUrl);
  const payload = { v: 1, url: cleanUrl, token: cleanToken, host };
  const cleanLabel = String(label ?? "")
    .trim()
    .slice(0, 80);
  if (cleanLabel) payload.label = cleanLabel;
  const cleanPubkey = String(ownerPubkey ?? "")
    .trim()
    .toLowerCase();
  if (cleanPubkey) {
    if (!HEX64.test(cleanPubkey))
      throw new Error("ownerPubkey must be a 64-character hex pubkey.");
    payload.ownerPubkey = cleanPubkey;
  }
  // The machine's own iroh route (from `tokens.create`), so the guest's app
  // reaches it without the public URL. Old apps ignore the field.
  const irohRoute = parseInviteRoutes(routes, cleanUrl)[0];
  if (irohRoute)
    payload.routes = [
      { type: "iroh", endpointAddr: irohRoute.endpointAddr },
      { type: "wss", url: cleanUrl },
    ];
  return [
    `Self-hosted Agents invite — connect to hosted agents on \`${host}\``,
    "",
    `\`\`\`${INVITE_FENCE}`,
    JSON.stringify(payload),
    "```",
  ].join("\n");
}

export async function sendInviteDm(
  session,
  recipientPubkey,
  inviteMessage,
  signal,
) {
  const cleanKey = String(recipientPubkey ?? "")
    .trim()
    .toLowerCase();
  if (!HEX64.test(cleanKey))
    throw new Error("Choose a valid community member.");
  if (!session?.directMessages?.open || !session?.messages?.send) {
    throw new Error("Direct messages are unavailable on this connection.");
  }
  const activeSignal = signal ?? new AbortController().signal;
  const channelId = await session.directMessages.open([cleanKey], activeSignal);
  const eventId = session.messages.send(channelId, inviteMessage);
  if (eventId && typeof session.directMessages.delivered === "function") {
    await session.directMessages.delivered(eventId, channelId, activeSignal);
  }
  return { channelId, eventId };
}
