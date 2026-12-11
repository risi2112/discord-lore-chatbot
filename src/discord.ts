// Discord request checks, replies and command registration.

const DISCORD_API = "https://discord.com/api/v10";

export const InteractionType = { PING: 1, APPLICATION_COMMAND: 2 } as const;
export const ResponseType = { PONG: 1, MESSAGE: 4, DEFERRED_MESSAGE: 5 } as const;
export const EPHEMERAL = 1 << 6;

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim();
  if (clean.length % 2 || /[^0-9a-f]/i.test(clean)) throw new Error("bad hex");
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

// Discord signs every request; reject anything that doesn't verify.
export async function verifyDiscordRequest(publicKeyHex: string, signatureHex: string | null, timestamp: string | null, body: string): Promise<boolean> {
  if (!signatureHex || !timestamp) return false;
  try {
    const key = await crypto.subtle.importKey("raw", hexToBytes(publicKeyHex), { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify("Ed25519", key, hexToBytes(signatureHex), new TextEncoder().encode(timestamp + body));
  } catch {
    return false;
  }
}

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

export function clip(text: string, max = 2000): string {
  return text.length <= max ? text : text.slice(0, max - 1) + "…";
}

export interface Embed {
  author?: { name: string };
  title?: string;
  url?: string; // makes the title a link
  description?: string;
  color?: number;
  footer?: { text: string };
  thumbnail?: { url: string };
}

export async function editOriginal(applicationId: string, token: string, message: { content?: string; embeds?: Embed[] }): Promise<void> {
  const body: Record<string, unknown> = { allowed_mentions: { parse: [] } };
  if (message.content !== undefined) body.content = clip(message.content);
  if (message.embeds) body.embeds = message.embeds;
  const res = await fetch(`${DISCORD_API}/webhooks/${applicationId}/${token}/messages/@original`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) console.error("Discord edit failed", res.status, await res.text());
}

// Edits never notify anyone, so the finished answer goes out as a new message that
// @mentions the asker (a real ping), and the "Checking the journal..." placeholder is
// removed. The placeholder must be a normal message, not a deferred "thinking" one:
// after a deferred reply, Discord turns the first follow-up into an edit of the
// placeholder, and deleting the placeholder would then delete the answer too.
// If the new message can't be sent, the placeholder is edited instead.
export async function postAnswerWithPing(
  applicationId: string,
  token: string,
  userId: string | undefined,
  embeds: Embed[],
): Promise<void> {
  if (userId) {
    const res = await fetch(`${DISCORD_API}/webhooks/${applicationId}/${token}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: `<@${userId}>`, embeds, allowed_mentions: { users: [userId] } }),
    });
    if (res.ok) {
      const del = await fetch(`${DISCORD_API}/webhooks/${applicationId}/${token}/messages/@original`, { method: "DELETE" });
      if (!del.ok) console.error("Discord delete placeholder failed", del.status, await del.text());
      return;
    }
    console.error("Discord follow-up failed", res.status, await res.text());
  }
  await editOriginal(applicationId, token, { embeds });
}

// Three names for the same command, so players find it however they type.
export const COMMAND_NAMES = ["ask", "q", "helper"] as const;

export const COMMANDS = COMMAND_NAMES.map((name) => ({
  name,
  description: "Ask the party journal a question",
  type: 1,
  integration_types: [0], // server installs only (avoids a second copy from a personal install)
  contexts: [0], // server channels only
  options: [
    {
      type: 3, // string
      name: "question",
      description: "What do you want to know?",
      required: true,
      max_length: 300,
    },
  ],
}));

export async function registerCommands(applicationId: string, botToken: string): Promise<Response> {
  return fetch(`${DISCORD_API}/applications/${applicationId}/commands`, {
    method: "PUT",
    headers: { Authorization: `Bot ${botToken}`, "content-type": "application/json" },
    body: JSON.stringify(COMMANDS),
  });
}

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

// Sets the bot's profile picture and the app icon (the dot in the command menu).
export async function setBotPicture(botToken: string, png: Uint8Array): Promise<string[]> {
  const image = `data:image/png;base64,${toBase64(png)}`;
  const headers = { Authorization: `Bot ${botToken}`, "content-type": "application/json" };
  const problems: string[] = [];
  const user = await fetch(`${DISCORD_API}/users/@me`, { method: "PATCH", headers, body: JSON.stringify({ avatar: image }) });
  if (!user.ok) problems.push(`profile picture: ${user.status} ${(await user.text()).slice(0, 200)}`);
  const app = await fetch(`${DISCORD_API}/applications/@me`, { method: "PATCH", headers, body: JSON.stringify({ icon: image }) });
  if (!app.ok) problems.push(`app icon: ${app.status} ${(await app.text()).slice(0, 200)}`);
  return problems;
}
