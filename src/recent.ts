// Remembers answers posted in a channel for a few hours, so a repeat question
// ("Who's Ireena?" twenty minutes after "Who is Ireena?") gets a private pointer
// to the existing answer instead of a second card.

import type { Campaign } from "./config";
import type { Env } from "./env";
import { personAskedAbout, type Person } from "./portrait";

export const RECENT_HOURS = 6; // about one game night
const KEEP = 30;

export interface RecentAnswer {
  key: string; // the question, normalized
  person?: string; // wiki page id when the question was "who is <someone>"
  messageId: string;
  channelId: string;
  guildId?: string;
  convId: string;
  at: number; // ms
  stamp: string; // journal version when answered
  embed?: unknown; // the answer card, shown again privately to whoever repeats the question
}

const recentKey = (channelId: string) => `recent:${channelId}`;

const FILLER = new Set("the a an again please exactly um uh so hey lore master bot".split(" "));

// "Who's Ireena??" and "who is ireena" become the same key.
export function questionKey(q: string): string {
  return q
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .replace(/\b(who|what|where|when|how)'s\b/g, "$1 is")
    .replace(/\b(who|what|where|when|how)'re\b/g, "$1 are")
    .replace(/[^a-z0-9' ]+/g, " ")
    .split(/\s+/)
    .filter((w) => w && !FILLER.has(w))
    .join(" ");
}

// Changes whenever the journal for this campaign gains, loses or re-reads a page.
export async function journalStamp(env: Env, c: Campaign): Promise<string> {
  const state = await env.LORE.get<{ pages: Record<string, { edited: string }> }>(`state:${c.id}`, "json").catch(() => null);
  if (!state) return "none";
  const edits = Object.values(state.pages).map((p) => p.edited || "");
  return `${edits.length}:${edits.sort().pop() || ""}`;
}

export async function findRecentAnswer(
  env: Env,
  channelId: string,
  question: string,
  people: Person[] | undefined,
  stamp: string,
  now = Date.now(),
): Promise<RecentAnswer | undefined> {
  const list = (await env.LORE.get<RecentAnswer[]>(recentKey(channelId), "json").catch(() => null)) || [];
  const key = questionKey(question);
  const person = personAskedAbout(question, people)?.pageId;
  return list
    .filter((r) => now - r.at < RECENT_HOURS * 3600_000 && r.stamp === stamp)
    .reverse()
    .find((r) => r.key === key || (person && r.person === person));
}

export async function rememberAnswer(env: Env, channelId: string, entry: RecentAnswer, now = Date.now()): Promise<void> {
  const list = (await env.LORE.get<RecentAnswer[]>(recentKey(channelId), "json").catch(() => null)) || [];
  const fresh = list.filter((r) => now - r.at < RECENT_HOURS * 3600_000 && r.messageId !== entry.messageId);
  fresh.push(entry);
  await env.LORE.put(recentKey(channelId), JSON.stringify(fresh.slice(-KEEP)), { expirationTtl: RECENT_HOURS * 3600 });
}

export function answerLink(r: RecentAnswer): string {
  return `https://discord.com/channels/${r.guildId || "@me"}/${r.channelId}/${r.messageId}`;
}
