// Game-night trivia.
//
// Claude drafts each trivia question into the Notion "Trivia Queue". When Arri approves
// a draft (Status = Approved), the schedule posts it in that table's game channel with
// answer buttons (A-D), attendance buttons and a "My d6" button, and opens a thread on it.
//
// - Answers are private and the first tap is final. A right answer earns a 1d6: the player
//   gets a private card with a "Mark as used" button, the thread notes it quietly (names
//   show but nobody is pinged), and a checkbox is added to their character's wiki page.
// - The correct letter never appears in Discord.
// - 30 minutes before the game, answers close and the thread pings everyone who's in.
// - A day before the game, the thread pings the players on that table's roster who haven't
//   answered yet, once. The roster and the on/off switch are on the dashboard.
//   Apart from those two, only Arri's own changes (a new time, a cancellation) ping; see manage.ts.

import { CAMPAIGNS, SEED_D6S, type Campaign } from "./config";
import { DEFAULT_TEXT, fill, getSettings, liveCampaigns, type Settings, type TriviaText } from "./settings";
import { EPHEMERAL, ResponseType, clip, json, startThread } from "./discord";
import type { Env } from "./env";
import { Budget, pageText, propValue, richText, toRow } from "./notion";
import { dayBeforeAt, nyHour } from "./when";
import { loadRecap, noteRecap, postRecap, recapParts, type PostedRecap } from "./recaps";

// Cloudflare's log view drops an Error's message, so log it as text.
const why = (err: unknown) => (err instanceof Error ? err.message : String(err));

const NOTION_API = "https://api.notion.com/v1";
const NOTION_VERSION = "2025-09-03";
const DISCORD_API = "https://discord.com/api/v10";
const TIME_ZONE = "America/New_York";

export const TRIVIA_PREFIX = "tv:";
const KEEP_SECONDS = 90 * 24 * 60 * 60;
const FORGET_AFTER_MS = 12 * 60 * 60 * 1000; // stop watching a game 12 hours after it starts
const LETTERS = ["A", "B", "C", "D"] as const;
// Raise this when the buttons change, so posts that are already up get redrawn once.
const POST_LAYOUT = 3;

// --- Storage ---

export interface Game {
  id: string; // the Notion queue page id, without dashes
  campaign: string;
  channelId: string;
  messageId: string;
  threadId?: string;
  start: string; // ISO time the game starts
  answer: string; // correct letter
  label: string; // "Thu Dec 17"
  body: string; // the trivia text, without the attendance line
  pinged?: boolean;
  renderedAt?: number;
  layout?: number; // the POST_LAYOUT the post was last drawn with
  pingedStart?: string; // the start time that was pinged for, so a moved game pings again
  note?: string; // a line from Arri to the players
  off?: boolean; // cancelled
  why?: string; // the message shown with a cancellation
}

// What Arri changed after posting. Kept under its own key and laid over the game on every
// read, so the schedule saving an older copy of the game can never undo an edit.
export type GameEdit = Partial<Pick<Game, "body" | "start" | "note" | "off" | "why">>;

export interface Rsvp {
  s: "in" | "out";
  n: string; // display name
}

export interface D6 {
  id: string; // the game it was won in
  label: string;
  used: boolean;
  usedAt?: number;
  blockId?: string; // the checkbox on the character page
}

const OPEN = "trivia:open";
const gameKey = (id: string) => `trivia:game:${id}`;
const editKey = (id: string) => `trivia:edit:${id}`;
const answerKey = (id: string, user: string) => `trivia:ans:${id}:${user}`;
const rsvpPrefix = (id: string) => `trivia:rsvp:${id}:`;
const touchKey = (id: string) => `trivia:touch:${id}`;
const postedKey = (pageId: string) => `trivia:posted:${pageId}`;
const d6Key = (campaign: string, user: string) => `trivia:d6:${campaign}:${user}`;
const charKey = (campaign: string, user: string) => `trivia:char:${campaign}:${user}`;
const nudgedKey = (id: string) => `trivia:nudged:${id}`;
const seededKey = (id: string) => `trivia:seeded:${id}`;
const playerKey = (campaign: string, user: string) => `trivia:player:${campaign}:${user}`;
export const PENDING = "trivia:pending";

export const closeAt = (g: Pick<Game, "start">, minutes = 30) => Date.parse(g.start) - minutes * 60_000;

export async function getGame(env: Env, id: string): Promise<Game | null> {
  const g = await env.LORE.get<Game>(gameKey(id), "json").catch(() => null);
  return g && { ...g, ...(await env.LORE.get<GameEdit>(editKey(id), "json")) };
}
export async function editGame(env: Env, g: Game, change: GameEdit): Promise<Game> {
  const edit = { ...(await env.LORE.get<GameEdit>(editKey(g.id), "json")), ...change };
  await env.LORE.put(editKey(g.id), JSON.stringify(edit), { expirationTtl: KEEP_SECONDS });
  // Have the schedule redraw the post for a few minutes, in case a click in between used the old copy.
  await env.LORE.put(touchKey(g.id), String(Date.now()), { expirationTtl: KEEP_SECONDS });
  const open = await getOpen(env);
  if (!open.includes(g.id)) await setOpen(env, [...open, g.id]);
  return { ...g, ...edit };
}
export const touchedAt = async (env: Env, id: string) => Number((await env.LORE.get(touchKey(id))) || 0);
async function saveGame(env: Env, g: Game) {
  await env.LORE.put(gameKey(g.id), JSON.stringify(g), { expirationTtl: KEEP_SECONDS });
}
export async function getOpen(env: Env): Promise<string[]> {
  return (await env.LORE.get<string[]>(OPEN, "json").catch(() => null)) ?? [];
}
async function setOpen(env: Env, ids: string[]) {
  await env.LORE.put(OPEN, JSON.stringify(ids));
}
export async function loadD6s(env: Env, campaign: string, user: string): Promise<D6[]> {
  return (await env.LORE.get<D6[]>(d6Key(campaign, user), "json").catch(() => null)) ?? [];
}
export async function saveD6s(env: Env, campaign: string, user: string, d6s: D6[]) {
  await env.LORE.put(d6Key(campaign, user), JSON.stringify(d6s));
}

// Everyone's attendance, from one storage listing. `mine` covers the click being handled,
// in case the listing hasn't caught up with it yet.
export async function loadRsvps(env: Env, gameId: string, mine?: { userId: string; rsvp: Rsvp }): Promise<Record<string, Rsvp>> {
  const out: Record<string, Rsvp> = {};
  const prefix = rsvpPrefix(gameId);
  let cursor: string | undefined;
  do {
    const res: any = await env.LORE.list({ prefix, cursor });
    for (const k of res.keys || []) if (k.metadata) out[k.name.slice(prefix.length)] = k.metadata as Rsvp;
    cursor = res.list_complete ? undefined : res.cursor;
  } while (cursor);
  if (mine) out[mine.userId] = mine.rsvp;
  return out;
}

// --- Message text and buttons ---

const escapeName = (s: string) => s.replace(/([*_~`|>\\])/g, "\\$1");

// The queue's code block is the message Arri used to paste. Buttons replace its
// "Lmk who's playing" and "DM your answer" lines.
export function cleanMessage(text: string, tapLine = DEFAULT_TEXT.tapLine): string {
  const lines = text
    .replace(/\r/g, "")
    .split("\n")
    .filter((l) => !/lmk who.?s playing/i.test(l) && !/dm (me )?your answer/i.test(l));
  while (lines.length && /^\s*(\*{3,}|-{3,}|_{3,})?\s*$/.test(lines[lines.length - 1])) lines.pop();
  let body = lines.join("\n").trim();
  if (!/tap your answer/i.test(body) && !body.includes(tapLine)) body += `\n\n${tapLine}`;
  return clip(body, 1700);
}

export function rosterText(rsvps: Record<string, Rsvp>, closed: boolean, t: TriviaText = DEFAULT_TEXT): string {
  const names = (s: Rsvp["s"]) =>
    Object.values(rsvps)
      .filter((r) => r.s === s)
      .map((r) => escapeName(r.n))
      .sort((a, b) => a.localeCompare(b));
  const playing = names("in");
  const parts = [`**${t.playing}:** ${playing.length ? playing.join(", ") : t.nobodyYet}`];
  const out = names("out");
  if (out.length) parts.push(`**${t.cantMake}:** ${out.join(", ")}`);
  return parts.join(" · ") + (closed ? `\n*${t.answersClosed}*` : "");
}

// Discord shows this in each reader's own time zone.
export const whenTag = (start: string) => `<t:${Math.floor(Date.parse(start) / 1000)}:F>`;

type Shown = Pick<Game, "body"> & Partial<Pick<Game, "start" | "note" | "off" | "why">>;
export function postContent(g: Shown, rsvps: Record<string, Rsvp>, closed: boolean, t: TriviaText = DEFAULT_TEXT): string {
  const top: string[] = [];
  if (g.off) top.push(`## ❌ This game is cancelled${g.why ? `\n${g.why}` : ""}`);
  if (g.start) top.push(g.off ? `🗓️ ~~${whenTag(g.start)}~~` : `🗓️ **${whenTag(g.start)}**`);
  if (g.note) top.push(`📝 ${g.note}`);
  const head = top.length ? `${top.join("\n")}\n\n` : "";
  // A cancelled game keeps its trivia but not its attendance list.
  const tail = g.off ? (closed ? `\n\n*${t.answersClosed}*` : "") : `\n\n${rosterText(rsvps, closed, t)}`;
  return clip(head + clip(g.body, Math.max(200, 2000 - head.length - tail.length)) + tail, 2000);
}

export function postButtons(gameId: string, campaignId: string, t: TriviaText = DEFAULT_TEXT, off = false): unknown[] {
  const button = (label: string, id: string, emoji?: string, style = 2) => ({
    type: 2,
    style,
    label,
    custom_id: `${TRIVIA_PREFIX}${id}`,
    ...(emoji ? { emoji: { name: emoji } } : {}),
  });
  return [
    { type: 1, components: LETTERS.map((l) => button(l, `a:${gameId}:${l}`)) },
    {
      type: 1,
      components: [
        ...(off ? [] : [button(t.buttonIn, `r:${gameId}:in`, "💻"), button(t.buttonOut, `r:${gameId}:out`, "❌")]),
        button(t.buttonMyD6, `d:${campaignId}`, "🎲", 1),
      ],
    },
  ];
}

// A player's private d6 card (sent with the private flag; updates keep it private): unused d6s, plus ones used in the last day (so Undo is there).
export function d6Card(campaignId: string, d6s: D6[], headline?: string, t: TriviaText = DEFAULT_TEXT, now = Date.now()) {
  const shown = d6s.filter((d) => !d.used || now - (d.usedAt ?? 0) < 24 * 60 * 60 * 1000).slice(-20);
  const lines = shown.map((d) => (d.used ? `✅ ~~1d6 from ${d.label}~~ used` : `🎲 **1d6** from ${d.label}`));
  let content = headline ? `${headline}\n\n` : "";
  if (shown.length) {
    content += `**Your d6s**\n${lines.join("\n")}`;
    if (shown.some((d) => !d.used)) content += `\n\n${t.markHint}`;
  } else content += t.noD6;
  const buttons = shown.map((d) => ({
    type: 2,
    style: 2,
    label: clip(d.used ? `Undo: ${d.label}` : `Mark as used: ${d.label}`, 80),
    custom_id: `${TRIVIA_PREFIX}u:${campaignId}:${d.id}`,
  }));
  const rows: unknown[] = [];
  for (let i = 0; i < buttons.length; i += 5) rows.push({ type: 1, components: buttons.slice(i, i + 5) });
  return { content, components: rows, allowed_mentions: { parse: [] } };
}

export const privately = (content: string) =>
  json({ type: ResponseType.MESSAGE, data: { flags: EPHEMERAL, content, allowed_mentions: { parse: [] } } });

// --- Outside calls ---

export async function notion(env: Env, path: string, method = "GET", body?: unknown): Promise<any> {
  const res = await fetch(NOTION_API + path, {
    method,
    headers: { Authorization: `Bearer ${env.NOTION_TOKEN}`, "Notion-Version": NOTION_VERSION, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Notion ${res.status} on ${path}: ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

export async function discord(env: Env, path: string, method: string, body?: unknown): Promise<any> {
  const res = await fetch(DISCORD_API + path, {
    method,
    headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Discord ${res.status} on ${path}: ${(await res.text()).slice(0, 200)}`);
  return res.status === 204 ? null : res.json();
}

const text = (s: string) => [{ type: "text", text: { content: s.slice(0, 2000) } }];

export async function setQueueStatus(env: Env, pageId: string, status: string, note: string, url?: string) {
  const properties: Record<string, unknown> = { Status: { select: { name: status } }, "Bot note": { rich_text: text(note) } };
  if (url) properties["Posted message"] = { url };
  await notion(env, `/pages/${pageId}`, "PATCH", { properties });
}

// --- Posting approved drafts ---

export interface QueueRow {
  id: string;
  table: string;
  start: string;
  answer: string;
}

export function toQueueRow(page: any): QueueRow {
  const p = page.properties || {};
  return {
    id: String(page.id).replace(/-/g, ""),
    table: propValue(p.Table),
    start: p["Game start"]?.date?.start ?? "",
    answer: propValue(p.Answer).trim().toUpperCase(),
  };
}

export function dateLabel(iso: string, opts: Intl.DateTimeFormatOptions) {
  return new Intl.DateTimeFormat("en-US", { timeZone: TIME_ZONE, ...opts }).format(new Date(iso)).replace(/,/g, "");
}

export async function firstCodeBlock(env: Env, pageId: string): Promise<string | undefined> {
  const res = await notion(env, `/blocks/${pageId}/children?page_size=100`);
  const block = (res.results || []).find((b: any) => b.type === "code");
  return block ? richText(block.code?.rich_text) : undefined;
}

// Posts one approved draft. Returns the number of outside calls made.
async function postDraft(env: Env, page: any, settings: Settings): Promise<number> {
  const t = settings.text;
  const row = toQueueRow(page);
  let calls = 0;
  const fail = async (status: string, note: string) => {
    calls++;
    await setQueueStatus(env, row.id, status, note);
    return calls;
  };

  // Already posted (the status update failed last time)? Just fix the status.
  const already = await env.LORE.get(postedKey(row.id));
  if (already) {
    calls++;
    await setQueueStatus(env, row.id, "Posted", "Posted.", already);
    return calls;
  }

  const campaign = liveCampaigns(settings).find((c) => c.triviaTable === row.table);
  if (!campaign) return fail("Failed", `Unknown table "${row.table}".`);
  if (!campaign.triviaChannelId) return fail("Not live", "This table isn't set up for trivia on Shadow Broker yet. Paste the message by hand.");
  if (!(LETTERS as readonly string[]).includes(row.answer)) return fail("Failed", "Set Answer to A, B, C or D, then approve again.");
  if (!row.start.includes("T") || Number.isNaN(Date.parse(row.start))) {
    return fail("Failed", "Game start needs a date and a time, then approve again.");
  }

  calls++;
  const raw = await firstCodeBlock(env, row.id);
  if (!raw?.trim()) return fail("Failed", "No code block with the Discord message on this page.");

  const game: Game = {
    id: row.id,
    campaign: campaign.id,
    channelId: campaign.triviaChannelId,
    messageId: "",
    start: new Date(Date.parse(row.start)).toISOString(),
    answer: row.answer,
    label: dateLabel(row.start, { weekday: "short", month: "short", day: "numeric" }),
    body: cleanMessage(raw, t.tapLine),
  };

  calls++;
  let posted: any;
  try {
    posted = await discord(env, `/channels/${game.channelId}/messages`, "POST", {
      content: postContent(game, {}, Date.now() >= closeAt(game, settings.closeBeforeMinutes), t),
      components: postButtons(game.id, campaign.id, t),
      allowed_mentions: { parse: [] },
    });
  } catch (err) {
    console.error("trivia post failed", why(err));
    return fail("Failed", "Couldn't post in the game channel. Shadow Broker may be missing permission to send messages there.");
  }
  game.messageId = posted.id;
  game.renderedAt = Date.now();
  game.layout = POST_LAYOUT;

  calls++;
  try {
    game.threadId = await startThread(env.DISCORD_BOT_TOKEN, game.channelId, game.messageId, fill(t.threadName, { weekday: dateLabel(row.start, { weekday: "long" }) }));
  } catch (err) {
    console.error("trivia thread failed", why(err)); // the pre-game step tries again
  }

  // Message replies don't carry the server id, so look it up from the channel for the link.
  let guildId: string | undefined = posted.guild_id ?? campaign.guildId;
  if (!guildId) {
    calls++;
    guildId = await discord(env, `/channels/${game.channelId}`, "GET")
      .then((ch: any) => ch?.guild_id)
      .catch(() => undefined);
  }
  const url = `https://discord.com/channels/${guildId ?? "@me"}/${game.channelId}/${game.messageId}`;
  await env.LORE.put(postedKey(row.id), url, { expirationTtl: KEEP_SECONDS });
  await saveGame(env, game);
  await setOpen(env, [...(await getOpen(env)).filter((id) => id !== game.id), game.id]);
  calls++;
  await setQueueStatus(env, row.id, "Posted", `Posted in Discord at ${dateLabel(new Date().toISOString(), { hour: "numeric", minute: "2-digit" })}.`, url);
  return calls;
}

// The same queue carries TL;DRs: a row with a Recap link posts that recap's TL;DR instead of trivia.
// The recap page is read fresh, so edits made just before approval are what gets posted.
export const recapPageId = (page: any): string | undefined => {
  const url: string = page?.properties?.Recap?.url ?? "";
  return url.split(/[?#]/)[0].replace(/-/g, "").match(/([0-9a-f]{32})\/?$/i)?.[1].toLowerCase();
};
const isRecapRow = (page: any) => !!page?.properties?.Recap?.url;

async function postApprovedRecap(env: Env, page: any): Promise<number> {
  const row = toQueueRow(page);
  const budget = new Budget(25);
  let calls = 0;
  const done = async (status: string, note: string, url?: string) => {
    calls++;
    await setQueueStatus(env, row.id, status, note, url);
    return calls + budget.used;
  };
  const already = await env.LORE.get(postedKey(row.id));
  if (already) return done("Posted", "Posted.", already);

  const campaign = CAMPAIGNS.find((c) => c.triviaTable === row.table);
  if (!campaign) return done("Failed", `Unknown table "${row.table}".`);
  const pageId = recapPageId(page);
  if (!pageId) return done("Failed", "The Recap link isn't a Notion page link. Fix it, then approve again.");

  calls++;
  const recap = await notion(env, `/pages/${pageId}`).catch(() => undefined);
  if (!recap || recap.in_trash) return done("Failed", "That recap page can't be opened. It may have been deleted.");
  // Only this table's own recaps may go to its players.
  const source = String(recap.parent?.data_source_id ?? "").replace(/-/g, "");
  if (source !== campaign.journalsDataSource.replace(/-/g, "")) {
    const synced = await env.LORE.get<{ pages: Record<string, unknown> }>(`state:${campaign.id}`, "json");
    const known = Object.keys(synced?.pages ?? {}).some((id) => id.replace(/-/g, "") === pageId);
    if (!known) {
      // A brand-new page may not have been synced yet: leave it Approved and look again next minute.
      if (!source && Date.now() - Date.parse(recap.created_time) < 30 * 60_000) return calls;
      return done("Failed", `That recap page isn't in ${campaign.name}'s journals.`);
    }
  }
  const body = await pageText(env.NOTION_TOKEN, budget, pageId);
  if (!recapParts(body).tldr) return done("Failed", "The recap page has no TL;DR section.");
  await noteRecap(env, budget, campaign, toRow(recap), body);

  const link = (p: PostedRecap) => `https://discord.com/channels/${p.guildId ?? "@me"}/${p.channelId}/${p.messageId}`;
  const earlier = (await loadRecap(env, campaign.id, pageId))?.posts.find((p) => !p.test);
  if (earlier) return done("Posted", "This TL;DR was already posted, so it wasn't posted again.", link(earlier));

  calls++;
  const res = await postRecap(env, campaign.id, pageId);
  if (!res.ok) return done("Failed", res.error);
  const url = link(res.post);
  await env.LORE.put(postedKey(row.id), url, { expirationTtl: KEEP_SECONDS });
  return done("Posted", `${res.post.test ? "Posted in the test channel" : "Posted in Discord"} at ${dateLabel(new Date().toISOString(), { hour: "numeric", minute: "2-digit" })}.`, url);
}

export async function editPost(env: Env, g: Game, rsvps: Record<string, Rsvp>, closed: boolean, t: TriviaText = DEFAULT_TEXT) {
  await discord(env, `/channels/${g.channelId}/messages/${g.messageId}`, "PATCH", {
    content: postContent(g, rsvps, closed, t),
    components: postButtons(g.id, g.campaign, t, g.off),
    allowed_mentions: { parse: [] },
  });
}

// The game's thread, opened now if it couldn't be when the post went up.
export async function ensureThread(env: Env, g: Game, t: TriviaText): Promise<string | undefined> {
  if (!g.threadId) {
    g.threadId = await startThread(env.DISCORD_BOT_TOKEN, g.channelId, g.messageId, threadName(g, t)).catch(() => undefined);
    if (g.threadId) await saveGame(env, g);
  }
  return g.threadId;
}
export const threadName = (g: Pick<Game, "start">, t: TriviaText) => fill(t.threadName, { weekday: dateLabel(g.start, { weekday: "long" }) });

// --- The day-before nudge ---

const DAY_MS = 24 * 60 * 60 * 1000;
const NUDGE_AT_HOUR = 11; // New York time, the day before the game
const NUDGE_FROM_HOUR = 10; // New York time, so nobody is pinged at night
const NUDGE_TO_HOUR = 22;
// Also remembered here, in case storage hasn't caught up by the next minute's run.
const nudged = new WeakMap<object, Map<string, string>>();

// When a Discord message was sent is part of its ID.
const sentAt = (messageId: string) => (/^\d{15,22}$/.test(messageId) ? Number(BigInt(messageId) >> 22n) + 1420070400000 : 0);

// At 11 AM the day before the game, pings the roster players who have answered neither way. Once per
// game, or once more if it moves by a day or more. Returns the number of outside calls made.
async function nudgeTick(env: Env, g: Game, settings: Settings, now: number): Promise<number> {
  const roster = settings.campaigns[g.campaign]?.players ?? [];
  if (!settings.nudge || g.off || !roster.length) return 0;
  // A post that went up late gets 6 hours before anyone is nudged.
  if (now < Math.max(dayBeforeAt(g.start, NUDGE_AT_HOUR), sentAt(g.messageId) + 6 * 60 * 60 * 1000)) return 0;
  const hour = nyHour(now);
  if (hour < NUDGE_FROM_HOUR || hour >= NUDGE_TO_HOUR) return 0;
  const seen = nudged.get(env.LORE as object) ?? new Map<string, string>();
  nudged.set(env.LORE as object, seen);
  const before = seen.get(g.id) ?? (await env.LORE.get(nudgedKey(g.id)));
  if (before && Date.parse(g.start) - Date.parse(before) < DAY_MS) return 0;
  // Someone just tapped: wait until the attendance list has surely caught up.
  if (now - (await touchedAt(env, g.id)) < 2 * 60_000) return 0;

  const rsvps = await loadRsvps(env, g.id);
  const waiting = roster.map((p) => p.id).filter((id) => !rsvps[id]);
  const thread = waiting.length ? await ensureThread(env, g, settings.text) : undefined;
  if (waiting.length && !thread) return 1;
  // Marked first, so a problem afterwards can't ping twice.
  seen.set(g.id, g.start);
  await env.LORE.put(nudgedKey(g.id), g.start, { expirationTtl: KEEP_SECONDS });
  if (!waiting.length) return 0;
  const guild = CAMPAIGNS.find((c) => c.id === g.campaign)?.guildId ?? "@me";
  await discord(env, `/channels/${thread}/messages`, "POST", {
    content: clip(
      fill(settings.text.nudge, {
        mentions: waiting.map((id) => `<@${id}>`).join(" "),
        when: whenTag(g.start),
        link: `https://discord.com/channels/${guild}/${g.channelId}/${g.messageId}`,
      }),
      2000,
    ),
    allowed_mentions: { users: waiting },
  });
  return 2;
}

// Runs every minute. Posts approved drafts, refreshes attendance lists, and pings
// players 30 minutes before each game. Returns the number of outside calls made,
// so the journal sync can stay within the per-run limit.
export async function triviaTick(env: Env, now = Date.now()): Promise<number> {
  if (!env.TRIVIA_DATA_SOURCE || !env.NOTION_TOKEN || !env.DISCORD_BOT_TOKEN) return 0;
  const settings = await getSettings(env);
  const t = settings.text;
  const minutes = settings.closeBeforeMinutes;
  let calls = 1;
  const res = await notion(env, `/data_sources/${env.TRIVIA_DATA_SOURCE}/query`, "POST", {
    filter: { property: "Status", select: { equals: "Approved" } },
    page_size: 5,
  });
  for (const page of (res.results || []).slice(0, 2)) {
    try {
      calls += isRecapRow(page) ? await postApprovedRecap(env, page) : await postDraft(env, page, settings);
    } catch (err) {
      console.error("trivia draft failed", why(err));
    }
  }

  const open = await getOpen(env);
  const keep: string[] = [];
  for (const id of open) {
    const g = await getGame(env, id);
    if (!g) continue;
    const start = Date.parse(g.start);
    if (now > start + FORGET_AFTER_MS) continue;
    keep.push(id);
    try {
      if (now >= closeAt(g, minutes) && !(g.pinged && (g.pingedStart ?? g.start) === g.start)) {
        const rsvps = await loadRsvps(env, id);
        const going = Object.keys(rsvps).filter((u) => rsvps[u].s === "in");
        if (!g.off && !g.threadId) {
          calls++;
          await ensureThread(env, g, t);
        }
        if (!g.off && g.threadId && going.length) {
          calls++;
          await discord(env, `/channels/${g.threadId}/messages`, "POST", {
            content: clip(fill(t.ping, { mentions: going.map((u) => `<@${u}>`).join(" "), minutes }), 2000),
            allowed_mentions: { users: going.slice(0, 100) },
          });
        }
        calls++;
        await editPost(env, g, rsvps, true, t);
        g.pinged = true;
        g.pingedStart = g.start;
        g.renderedAt = now;
        g.layout = POST_LAYOUT;
        await saveGame(env, g);
        continue;
      }
      if (now < closeAt(g, minutes)) calls += await nudgeTick(env, g, settings, now);
      // Re-draw the attendance list for a few minutes after clicks, so it catches up
      // with clicks the instant update missed.
      const touched = Number((await env.LORE.get(touchKey(id))) || 0);
      const clicked = touched && now - touched < 3 * 60_000 && now - (g.renderedAt ?? 0) > 50_000;
      if (clicked || g.layout !== POST_LAYOUT) {
        calls++;
        await editPost(env, g, await loadRsvps(env, id), now >= closeAt(g, minutes), t);
        g.renderedAt = now;
        g.layout = POST_LAYOUT;
        await saveGame(env, g);
      }
    } catch (err) {
      console.error("trivia game step failed", id, why(err));
    }
  }
  if (keep.length !== open.length) await setOpen(env, keep);
  return calls;
}

// --- Character pages ---

export async function findCharacterPage(env: Env, campaign: Campaign, userId: string, names: string[]): Promise<string | undefined> {
  if (!campaign.wikiDataSource || !env.NOTION_TOKEN) return undefined;
  const cached = await env.LORE.get(charKey(campaign.id, userId));
  if (cached) return cached === "none" ? undefined : cached;
  const wanted = new Set(names.filter(Boolean).map((n) => n.trim().toLowerCase()));
  let found: string | undefined;
  let cursor: string | undefined;
  do {
    const res = await notion(env, `/data_sources/${campaign.wikiDataSource}/query`, "POST", {
      filter: { property: "Tags", multi_select: { contains: "Player" } },
      page_size: 100,
      ...(cursor ? { start_cursor: cursor } : {}),
    });
    for (const page of res.results || []) {
      const discordNames = propValue(page.properties?.Discord)
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      if (discordNames.some((n) => wanted.has(n))) found = page.id;
    }
    cursor = res.has_more && !found ? res.next_cursor : undefined;
  } while (cursor);
  await env.LORE.put(charKey(campaign.id, userId), found ?? "none", { expirationTtl: found ? 24 * 60 * 60 : 10 * 60 });
  return found;
}

async function addCheckbox(env: Env, pageId: string, label: string): Promise<string | undefined> {
  const want = `Trivia d6 (${label})`;
  // Reuse a checkbox that's already there (e.g. one added by hand), so there are no doubles.
  const existing = await notion(env, `/blocks/${pageId}/children?page_size=100`);
  const blocks: any[] = existing.results || [];
  const found = blocks.find((b) => b.type === "to_do" && richText(b.to_do?.rich_text).trim() === want);
  if (found) return found.id;
  const hasHeading = blocks.some((b) => /^heading_/.test(b.type ?? "") && /trivia d6s/i.test(richText(b[b.type]?.rich_text)));
  const children: unknown[] = [];
  if (!hasHeading) children.push({ object: "block", type: "heading_3", heading_3: { rich_text: text("Trivia d6s") } });
  children.push({ object: "block", type: "to_do", to_do: { rich_text: text(want), checked: false } });
  const res = await notion(env, `/blocks/${pageId}/children`, "PATCH", { children });
  const results = res.results || [];
  return results[results.length - 1]?.id;
}

// Hands out d6s won before the bot ran trivia (SEED_D6S in config.ts), once each.
export interface PendingD6 {
  id: string;
  campaign: string;
  names: string[]; // Discord names to match, lowercase
  label: string;
  addedAt: number;
}

export interface Player {
  n: string; // display name
  names: string[]; // nickname, display name, username
}

export async function loadPending(env: Env): Promise<PendingD6[]> {
  return (await env.LORE.get<PendingD6[]>(PENDING, "json").catch(() => null)) ?? [];
}
export async function savePending(env: Env, list: PendingD6[]) {
  await env.LORE.put(PENDING, JSON.stringify(list));
}
export async function loadPlayer(env: Env, campaign: string, userId: string): Promise<Player | null> {
  return env.LORE.get<Player>(playerKey(campaign, userId), "json").catch(() => null);
}

// Remembers who a player is, so the dashboard can show names. Writes only on a change.
async function rememberPlayer(env: Env, campaign: string, who: { userId: string; name: string; names: string[] }) {
  const before = await loadPlayer(env, campaign, who.userId);
  const next: Player = { n: who.name, names: who.names };
  if (before && before.n === next.n && before.names.join("|") === next.names.join("|")) return;
  await env.LORE.put(playerKey(campaign, who.userId), JSON.stringify(next));
}

// Hands out d6s won outside the bot, once each: the ones in SEED_D6S (config.ts) and
// the ones Arri adds by Discord name on the dashboard.
async function applySeeds(env: Env, campaignId: string, who: { userId: string; name: string; names: string[] }, ctx: ExecutionContext) {
  await rememberPlayer(env, campaignId, who).catch((err) => console.error("trivia player save failed", why(err)));
  const lower = who.names.map((n) => n.trim().toLowerCase());
  const matches = (names: string[]) => names.some((n) => lower.includes(n.toLowerCase()));
  const seeds = SEED_D6S.filter((x) => x.campaign === campaignId && matches(x.names));
  const pending = await loadPending(env);
  const mine = pending.filter((x) => x.campaign === campaignId && matches(x.names));
  const fresh: { id: string; label: string }[] = [];
  for (const x of seeds) if (!(await env.LORE.get(seededKey(x.id)))) fresh.push(x);
  fresh.push(...mine);
  if (!fresh.length) return;
  const d6s = await loadD6s(env, campaignId, who.userId);
  for (const x of fresh) if (!d6s.some((d) => d.id === x.id)) d6s.push({ id: x.id, label: x.label, used: false });
  await saveD6s(env, campaignId, who.userId, d6s);
  for (const x of seeds) await env.LORE.put(seededKey(x.id), who.userId);
  if (mine.length) await savePending(env, pending.filter((x) => !mine.includes(x)));
  const campaign = CAMPAIGNS.find((c) => c.id === campaignId);
  if (campaign) ctx.waitUntil(linkCheckboxes(env, campaign, who.userId, who.names, fresh.map((x) => x.id)));
}

// Finds or adds the character-page checkbox for each of these d6s.
export async function linkCheckboxes(env: Env, campaign: Campaign, userId: string, names: string[], ids: string[]) {
  try {
    const pageId = await findCharacterPage(env, campaign, userId, names);
    if (!pageId) return console.log("trivia: no character page for", userId, names.join(" / "));
    for (const id of ids) {
      const d6s = await loadD6s(env, campaign.id, userId);
      const d = d6s.find((x) => x.id === id);
      if (!d || d.blockId) continue;
      const blockId = await addCheckbox(env, pageId, d.label);
      if (!blockId) continue;
      const latest = await loadD6s(env, campaign.id, userId);
      const e = latest.find((x) => x.id === id);
      if (!e) continue;
      e.blockId = blockId;
      await saveD6s(env, campaign.id, userId, latest);
      if (e.used) await setCheckbox(env, blockId, true); // marked used before the checkbox was linked
    }
  } catch (err) {
    console.error("trivia checkbox failed", why(err));
  }
}

export async function setCheckbox(env: Env, blockId: string, checked: boolean) {
  await notion(env, `/blocks/${blockId}`, "PATCH", { to_do: { checked } });
}

// Flips a d6 between used and unused, and its checkbox with it. Returns the new list.
export async function toggleD6(env: Env, campaignId: string, userId: string, d6Id: string, ctx: ExecutionContext): Promise<D6[]> {
  const d6s = await loadD6s(env, campaignId, userId);
  const d = d6s.find((x) => x.id === d6Id);
  if (d) {
    d.used = !d.used;
    d.usedAt = d.used ? Date.now() : undefined;
    await saveD6s(env, campaignId, userId, d6s);
    if (d.blockId) ctx.waitUntil(setCheckbox(env, d.blockId, d.used).catch((err) => console.error("trivia checkbox update failed", why(err))));
  }
  return d6s;
}

// After a right answer: note it in the thread (no ping) and add the checkbox.
async function afterWin(env: Env, g: Game, campaign: Campaign, userId: string, names: string[], t: TriviaText) {
  if (g.threadId) {
    await discord(env, `/channels/${g.threadId}/messages`, "POST", {
      content: clip(fill(t.earnedNote, { player: `<@${userId}>` }), 2000),
      allowed_mentions: { parse: [] },
    }).catch((err) => console.error("trivia thread note failed", why(err)));
  }
  await linkCheckboxes(env, campaign, userId, names, [g.id]);
}

// --- Button clicks ---

function clicker(interaction: any) {
  const user = interaction.member?.user ?? interaction.user ?? {};
  const name = interaction.member?.nick || user.global_name || user.username || "Someone";
  return { userId: String(user.id ?? ""), name, names: [interaction.member?.nick, user.global_name, user.username].filter(Boolean) as string[] };
}

export async function handleTriviaComponent(interaction: any, env: Env, ctx: ExecutionContext): Promise<Response> {
  const [kind, a, b] = String(interaction.data?.custom_id ?? "")
    .slice(TRIVIA_PREFIX.length)
    .split(":");
  const who = clicker(interaction);
  if (!who.userId) return privately("Couldn't tell who clicked. Try again.");
  const settings = await getSettings(env);
  const t = settings.text;
  const minutes = settings.closeBeforeMinutes;

  // Answer button: tv:a:<game>:<letter>
  if (kind === "a") {
    const g = await getGame(env, a);
    if (!g) return privately("This trivia isn't active anymore.");
    if (Date.now() >= closeAt(g, minutes)) return privately(t.closed);
    await applySeeds(env, g.campaign, who, ctx);
    if (await env.LORE.get(answerKey(g.id, who.userId))) return privately(t.already);
    await env.LORE.put(answerKey(g.id, who.userId), b, { expirationTtl: KEEP_SECONDS });
    if (b !== g.answer) return privately(t.wrong);
    const d6s = await loadD6s(env, g.campaign, who.userId);
    if (!d6s.some((d) => d.id === g.id)) d6s.push({ id: g.id, label: g.label, used: false });
    await saveD6s(env, g.campaign, who.userId, d6s);
    const campaign = CAMPAIGNS.find((c) => c.id === g.campaign);
    if (campaign) ctx.waitUntil(afterWin(env, g, campaign, who.userId, who.names, t));
    return json({ type: ResponseType.MESSAGE, data: { flags: EPHEMERAL, ...d6Card(g.campaign, d6s, t.correct, t) } });
  }

  // Attendance button: tv:r:<game>:<in|out>
  if (kind === "r") {
    const g = await getGame(env, a);
    if (!g) return privately("This game isn't active anymore.");
    await applySeeds(env, g.campaign, who, ctx);
    if (g.off) return privately("This game is cancelled. You can still answer the trivia.");
    if (b !== "in" && b !== "out") return privately("That button was removed. Tap **I'm in** or **Can't make it** instead.");
    const rsvp: Rsvp = { s: b, n: who.name };
    await env.LORE.put(`${rsvpPrefix(g.id)}${who.userId}`, "1", { expirationTtl: KEEP_SECONDS, metadata: rsvp });
    await env.LORE.put(touchKey(g.id), String(Date.now()), { expirationTtl: KEEP_SECONDS });
    const rsvps = await loadRsvps(env, g.id, { userId: who.userId, rsvp });
    return json({
      type: ResponseType.UPDATE_MESSAGE,
      data: {
        content: postContent(g, rsvps, Date.now() >= closeAt(g, minutes), t),
        components: postButtons(g.id, g.campaign, t, g.off),
        allowed_mentions: { parse: [] },
      },
    });
  }

  // My d6: tv:d:<campaign>
  if (kind === "d") {
    await applySeeds(env, a, who, ctx);
    return json({ type: ResponseType.MESSAGE, data: { flags: EPHEMERAL, ...d6Card(a, await loadD6s(env, a, who.userId), undefined, t) } });
  }

  // Mark as used / Undo on the private card: tv:u:<campaign>:<game>
  if (kind === "u") {
    const d6s = await toggleD6(env, a, who.userId, b, ctx);
    return json({ type: ResponseType.UPDATE_MESSAGE, data: d6Card(a, d6s, undefined, t) });
  }

  return privately("Unknown button.");
}
