// Recaps: the FLR's TL;DR and Session Details, read from each new journal page.
//
// The FLR Projects end every recap with three sections:
//   ## Current Situation   (read by Obsidian's session prep)
//   ## TL;DR               (posted to Discord from the dashboard)
//   ## Session Details     (Session / Session date / Area, copied into the page's fields)
//
// Claude can't set fields on the Journals (they're Notion wikis), so the bot does it here
// the first time it reads a page that has no Session number yet.

import { CAMPAIGNS, type Campaign } from "./config";
import { clip, sendMessage, FOLLOW_UP_PREFIX, type Embed } from "./discord";
import type { Env } from "./env";
import { saveConversation, type Conversation } from "./conversation";
import { Budget, OutOfBudget, type Row } from "./notion";
import { getSettings } from "./settings";

const NOTION_VERSION = "2025-09-03";

export interface SessionDetails {
  session?: number;
  date?: string; // YYYY-MM-DD
  areas: string[];
}

export interface RecapParts {
  tldr?: string;
  details?: SessionDetails;
}

// Notion paragraphs arrive one per line; Discord needs a blank line between them.
export const paragraphs = (text: string) =>
  text
    .split(/\n+/)
    .map((l) => l.trim())
    .filter(Boolean)
    .join("\n\n");

const isHeading = (line: string) => /^#{1,3}\s/.test(line);
const headingText = (line: string) => line.replace(/^#{1,3}\s+/, "").trim().toLowerCase();

// The lines under a "## <name>" heading, up to the next heading.
function section(lines: string[], names: string[]): string[] | undefined {
  const at = lines.findIndex((l) => isHeading(l) && names.includes(headingText(l).replace(/[:.]$/, "")));
  if (at < 0) return undefined;
  const out: string[] = [];
  for (const l of lines.slice(at + 1)) {
    if (isHeading(l)) break;
    out.push(l);
  }
  return out;
}

export function recapParts(body: string): RecapParts {
  const lines = body.split("\n");
  const out: RecapParts = {};

  const tl = section(lines, ["tl;dr", "tldr", "tl; dr"]);
  if (tl) {
    const text = paragraphs(tl.join("\n"));
    if (text) out.tldr = text;
  }

  const sd = section(lines, ["session details"]);
  if (sd) {
    const field = (name: string) => {
      const l = sd.find((x) => new RegExp(`^\\s*${name}\\s*:`, "i").test(x));
      return l ? l.slice(l.indexOf(":") + 1).trim() : "";
    };
    const details: SessionDetails = { areas: [] };
    const n = parseInt(field("Session"), 10);
    if (Number.isFinite(n)) details.session = n;
    const d = field("Session date").match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (d) details.date = `${d[1]}-${d[2].padStart(2, "0")}-${d[3].padStart(2, "0")}`;
    const area = field("Area");
    if (area && !/^[—–-]+$/.test(area)) details.areas = area.split(",").map((s) => s.trim()).filter(Boolean);
    if (details.session !== undefined || details.date || details.areas.length) out.details = details;
  }
  return out;
}

// --- Stored recaps (for the dashboard and posting) ---

export interface PostedRecap {
  channelId: string;
  messageId: string;
  guildId?: string;
  at: number;
  test: boolean;
}

export interface StoredRecap {
  campaign: string;
  pageId: string; // without dashes
  title: string;
  session?: number;
  date?: string;
  tldr: string;
  url: string;
  audioUrl?: string; // the page's Audio Log field
  videoUrl?: string; // the page's YT Livestream field
  seenAt: number;
  posts: PostedRecap[];
}

const recapKey = (campaign: string, pageId: string) => `recap:${campaign}:${pageId.replace(/-/g, "")}`;
export const pageUrl = (pageId: string) => `https://www.notion.so/${pageId.replace(/-/g, "")}`;

export async function loadRecap(env: Env, campaign: string, pageId: string): Promise<StoredRecap | null> {
  return env.LORE.get<StoredRecap>(recapKey(campaign, pageId), "json");
}

async function saveRecap(env: Env, r: StoredRecap): Promise<void> {
  await env.LORE.put(recapKey(r.campaign, r.pageId), JSON.stringify(r));
}

export async function listRecaps(env: Env): Promise<StoredRecap[]> {
  const out: StoredRecap[] = [];
  let cursor: string | undefined;
  do {
    const res: any = await env.LORE.list({ prefix: "recap:", cursor });
    for (const k of res.keys || []) {
      const r = await env.LORE.get<StoredRecap>(k.name, "json");
      if (r) out.push(r);
    }
    cursor = res.list_complete ? undefined : res.cursor;
  } while (cursor);
  return out.sort((a, b) => (b.date || "").localeCompare(a.date || "") || b.seenAt - a.seenAt);
}

async function notionCall(env: Env, budget: Budget, path: string, method: string, body?: unknown): Promise<any> {
  if (!budget.take()) throw new OutOfBudget();
  const res = await fetch(`https://api.notion.com/v1${path}`, {
    method,
    headers: { Authorization: `Bearer ${env.NOTION_TOKEN}`, "Notion-Version": NOTION_VERSION, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Notion ${res.status} on ${path}: ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

// Copies Session Details into the page's fields, using only Area options that already exist.
// Returns a note for the sync log.
async function fillFields(env: Env, budget: Budget, c: Campaign, row: Row, d: SessionDetails): Promise<string> {
  const ds = await notionCall(env, budget, `/data_sources/${c.journalsDataSource}`, "GET");
  const schema: Record<string, any> = ds?.properties || {};
  const properties: Record<string, unknown> = {};
  if (d.session !== undefined && schema.Session?.type === "number") properties.Session = { number: d.session };
  if (d.date && schema["Session Date"]?.type === "date" && !row.props["Session Date"]) properties["Session Date"] = { date: { start: d.date } };
  const areaType = schema.Area?.type;
  if (d.areas.length && (areaType === "multi_select" || areaType === "select") && !row.props.Area) {
    const options: string[] = (schema.Area[areaType]?.options || []).map((o: any) => o.name);
    const lower = new Map(options.map((o) => [o.toLowerCase(), o]));
    const names = d.areas.map((a) => lower.get(a.toLowerCase())).filter((a): a is string => !!a);
    if (names.length) properties.Area = areaType === "multi_select" ? { multi_select: names.map((name) => ({ name })) } : { select: { name: names[0] } };
  }
  if (!Object.keys(properties).length) return "nothing to fill";
  await notionCall(env, budget, `/pages/${row.id}`, "PATCH", { properties });
  return `filled ${Object.keys(properties).join(", ")}`;
}

// Called by the sync for each journal page it reads. Never throws.
export async function noteRecap(env: Env, budget: Budget, c: Campaign, row: Row, body: string): Promise<string | undefined> {
  const parts = recapParts(body);
  if (!parts.tldr && !parts.details) return undefined;
  const notes: string[] = [];
  try {
    if (parts.details && row.session == null) notes.push(await fillFields(env, budget, c, row, parts.details));
  } catch (err) {
    if (err instanceof OutOfBudget) throw err;
    notes.push(`fields: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (parts.tldr) {
    const prev = await loadRecap(env, c.id, row.id);
    const next: StoredRecap = {
      campaign: c.id,
      pageId: row.id.replace(/-/g, ""),
      title: row.title,
      session: row.session ?? parts.details?.session,
      date: row.props["Session Date"] || parts.details?.date,
      tldr: parts.tldr,
      url: pageUrl(row.id),
      audioUrl: webUrl(row.props["Audio Log"]),
      videoUrl: webUrl(row.props["YT Livestream"] || row.props["YT Live Stream"]),
      seenAt: prev?.seenAt ?? Date.now(),
      posts: prev?.posts ?? [],
    };
    if (JSON.stringify(prev) !== JSON.stringify(next)) {
      await saveRecap(env, next);
      // Already posted? Keep the cards in step (a fixed typo, an audio link added later).
      if (prev && next.posts.length && cardChanged(prev, next)) notes.push(await refreshPosts(env, next));
    }
  }
  return notes.join("; ") || undefined;
}

// --- Posting ---

export const RECAP_COLOR = 0x7f77dd;

const webUrl = (u?: string) => (u && /^https?:\/\//i.test(u.trim()) ? u.trim() : undefined);

function cardChanged(a: StoredRecap, b: StoredRecap): boolean {
  const pick = (r: StoredRecap) => JSON.stringify([r.title, r.session, r.tldr, r.url, r.audioUrl, r.videoUrl]);
  return pick(a) !== pick(b);
}

async function refreshPosts(env: Env, r: StoredRecap): Promise<string> {
  let ok = 0;
  for (const p of r.posts) {
    const res = await fetch(`https://discord.com/api/v10/channels/${p.channelId}/messages/${p.messageId}`, {
      method: "PATCH",
      headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify(recapMessage(r)),
    }).catch(() => null);
    if (res?.ok) ok++;
  }
  return `updated ${ok} posted TL;DR card${ok === 1 ? "" : "s"}`;
}

export function recapLabel(r: Pick<StoredRecap, "session" | "title">): string {
  return r.session != null ? `Session ${r.session}: ${r.title}` : r.title;
}

export function recapConvId(r: StoredRecap): string {
  return `recap-${r.campaign}-${r.pageId}`;
}

// The conversation behind a TL;DR's "Ask about this" button: the TL;DR is its first turn,
// so follow-ups know which session they're about.
export function recapConversation(r: StoredRecap): Conversation {
  return {
    campaign: r.campaign,
    title: `About ${recapLabel(r)}`,
    turns: [{ q: `What happened in ${recapLabel(r)}?`, a: r.tldr }],
    about: { question: `TL;DR · ${recapLabel(r)}`, answer: r.tldr },
  };
}

// Rebuilds a TL;DR conversation that has expired from storage.
export async function conversationFromRecapId(env: Env, convId: string): Promise<Conversation | null> {
  const m = convId.match(/^recap-([a-z0-9]+)-([0-9a-f]{32})$/);
  if (!m) return null;
  const r = await loadRecap(env, m[1], m[2]);
  return r ? recapConversation(r) : null;
}

const SUPPRESS_EMBEDS = 1 << 2; // no link previews under the post

// A plain message (full width, like Arri's hand-posted TL;DRs): heading, paragraphs, a line of
// links, and the Ask button. Falls back to a card if it won't fit in one message.
export function recapMessage(r: StoredRecap, askLabel = "Ask about this") {
  const table = CAMPAIGNS.find((c) => c.id === r.campaign);
  const wiki = table?.playerWikiUrl;
  const audio = r.audioUrl || table?.podcastUrl;
  const links = [
    `📖 [Full recap](${r.url})`,
    wiki && `📚 [Notion wiki](${wiki})`,
    table?.notebookUrl && `🧠 [Notebook wiki](${table.notebookUrl})`,
    audio && `🎧 [${r.audioUrl ? "Session audio" : "Podcast"}](${audio})`,
    r.videoUrl && `📺 [Livestream](${r.videoUrl})`,
  ].filter(Boolean).join("  ·  ");
  const heading = `## TL;DR · ${recapLabel(r)}`.replace(/\n/g, " ");
  const components = [
    { type: 1, components: [{ type: 2, style: 1, label: askLabel, emoji: { name: "💬" }, custom_id: `${FOLLOW_UP_PREFIX}${recapConvId(r)}` }] },
  ];
  const content = `${heading}\n${paragraphs(r.tldr)}\n\n${links}`;
  if (content.length <= 2000) return { content, embeds: [] as Embed[], components, flags: SUPPRESS_EMBEDS };
  const embed: Embed = {
    title: clip(`TL;DR · ${recapLabel(r)}`, 256),
    description: clip(`${paragraphs(r.tldr)}\n\n${links}`, 4000),
    color: RECAP_COLOR,
  };
  return { content: "", embeds: [embed], components, flags: 0 };
}

// Where a table's TL;DR goes right now: its private test channel while testing.
export async function recapTarget(env: Env, campaignId: string): Promise<{ channelId: string; test: boolean } | null> {
  const s = await getSettings(env);
  const cs = s.campaigns[campaignId];
  if (s.recapTestMode) return s.recapTestChannelId ? { channelId: s.recapTestChannelId, test: true } : null;
  return cs?.recapChannelId ? { channelId: cs.recapChannelId, test: false } : null;
}

export async function postRecap(env: Env, campaignId: string, pageId: string): Promise<{ ok: true; post: PostedRecap } | { ok: false; error: string }> {
  const r = await loadRecap(env, campaignId, pageId);
  if (!r) return { ok: false, error: "That recap isn't loaded yet. Give it a few minutes after the page is saved." };
  const target = await recapTarget(env, campaignId);
  if (!target) return { ok: false, error: "No channel is set for this table's TL;DRs. Pick one above." };
  const messageId = await sendMessage(env.DISCORD_BOT_TOKEN, target.channelId, recapMessage(r));
  if (!messageId) return { ok: false, error: "Discord refused the post. The bot may be missing permission to send messages in that channel." };
  const conv = recapConversation(r);
  conv.cardMessageId = messageId;
  await saveConversation(env, recapConvId(r), conv);
  const guildId = guildFor(target.channelId, campaignId);
  const post: PostedRecap = { channelId: target.channelId, messageId, guildId, at: Date.now(), test: target.test };
  r.posts = [...r.posts, post];
  await saveRecap(env, r);
  return { ok: true, post };
}

// Best guess at the server, for "Open in Discord" links.
function guildFor(channelId: string, campaignId: string): string | undefined {
  const c = CAMPAIGNS.find((x) => x.id === campaignId);
  if (c?.recapChannelId === channelId || c?.triviaChannelId === channelId) return c?.guildId;
  return CAMPAIGNS.find((x) => x.recapChannelId === channelId || x.channelIds.includes(channelId))?.guildId;
}
