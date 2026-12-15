// Settings Arri can change from the dashboard. They live in KV under "settings";
// anything not set there falls back to the defaults in config.ts and wrangler.jsonc,
// so the bot works the same before anything is saved.

import { CAMPAIGNS, PERSONA, RECAP_TEST_CHANNEL_ID, type Campaign } from "./config";
import type { Env } from "./env";

export interface CampaignSettings {
  askChannelIds: string[]; // channels where /ask answers from this campaign
  triviaChannelId: string; // where approved trivia posts; "" = not live
  recapChannelId: string; // where TL;DRs post once testing is off; "" = none
  players: RosterPlayer[]; // who gets the day-before nudge. Set on the dashboard only: this repo is public.
}

export interface RosterPlayer {
  id: string; // Discord user ID
  n: string; // name, for Arri's reference
}

// Every message the trivia feature sends. {braces} are filled in by the bot.
export interface TriviaText {
  tapLine: string;
  correct: string;
  wrong: string;
  already: string;
  closed: string;
  noD6: string;
  markHint: string;
  earnedNote: string; // {player}
  ping: string; // {mentions} {minutes}
  nudge: string; // {mentions} {when} {link}
  threadName: string; // {weekday}
  playing: string;
  cantMake: string;
  nobodyYet: string;
  answersClosed: string;
  buttonIn: string;
  buttonOut: string;
  buttonMyD6: string;
}

export interface Settings {
  persona: string;
  answerModel: "claude" | "workers-ai";
  closeBeforeMinutes: number;
  nudge: boolean; // a day before, ping players who haven't answered
  campaigns: Record<string, CampaignSettings>;
  text: TriviaText;
  recapTestMode: boolean; // true = every TL;DR goes to recapTestChannelId
  recapTestChannelId: string;
}

export const DEFAULT_TEXT: TriviaText = {
  tapLine: "Tap your answer below to win **1d6**! 🎲",
  correct: "🎲 **Correct!** You earned a **1d6** to add to any roll.",
  wrong: "Not this time. Better luck next week!",
  already: "You already answered. Tap **My d6** to see your d6s.",
  closed: "Answers are closed for this game.",
  noD6: "You don't have any d6s right now. Answer the trivia to try for one!",
  markHint: "Tap **Mark as used** once you've rolled it.",
  earnedNote: "{player} earned a d6 🎲",
  ping: "{mentions} game starts in {minutes} minutes! 🎲",
  nudge: "{mentions} are you in for {when}? Tap **I'm in** or **Can't make it** here: {link}",
  threadName: "{weekday} game night",
  playing: "Playing",
  cantMake: "Can't make it",
  nobodyYet: "nobody yet",
  answersClosed: "Answers are closed.",
  buttonIn: "I'm in",
  buttonOut: "Can't make it",
  buttonMyD6: "My d6",
};

export const TEXT_LIMITS: Record<keyof TriviaText, number> = {
  tapLine: 300,
  correct: 500,
  wrong: 500,
  already: 500,
  closed: 500,
  noD6: 500,
  markHint: 300,
  earnedNote: 300,
  ping: 500,
  nudge: 500,
  threadName: 90,
  playing: 40,
  cantMake: 40,
  nobodyYet: 40,
  answersClosed: 200,
  buttonIn: 70,
  buttonOut: 70,
  buttonMyD6: 70,
};

export function defaultSettings(env: Pick<Env, "ANSWER_MODEL">): Settings {
  const campaigns: Record<string, CampaignSettings> = {};
  for (const c of CAMPAIGNS)
    campaigns[c.id] = { askChannelIds: [...c.channelIds], triviaChannelId: c.triviaChannelId ?? "", recapChannelId: c.recapChannelId ?? "", players: [] };
  return {
    persona: PERSONA,
    answerModel: env.ANSWER_MODEL === "claude" ? "claude" : "workers-ai",
    closeBeforeMinutes: 30,
    nudge: true,
    campaigns,
    text: { ...DEFAULT_TEXT },
    recapTestMode: true,
    recapTestChannelId: RECAP_TEST_CHANNEL_ID,
  };
}

const KEY = "settings";
const CACHE_MS = 20_000;
const cache = new WeakMap<object, { at: number; value: Settings }>();

function merge(base: Settings, saved: Partial<Settings> | null): Settings {
  if (!saved) return base;
  const out: Settings = { ...base, text: { ...base.text }, campaigns: { ...base.campaigns } };
  // The bot was renamed from Lore Master to Shadow Broker; carry a saved persona over.
  if (typeof saved.persona === "string" && saved.persona.trim()) out.persona = saved.persona.replace(/\bLore Master\b/g, "Shadow Broker");
  if (typeof saved.recapTestMode === "boolean") out.recapTestMode = saved.recapTestMode;
  if (typeof saved.recapTestChannelId === "string") out.recapTestChannelId = saved.recapTestChannelId;
  if (saved.answerModel === "claude" || saved.answerModel === "workers-ai") out.answerModel = saved.answerModel;
  if (Number.isFinite(saved.closeBeforeMinutes)) out.closeBeforeMinutes = Number(saved.closeBeforeMinutes);
  if (typeof saved.nudge === "boolean") out.nudge = saved.nudge;
  for (const [k, v] of Object.entries(saved.text ?? {})) {
    if (k in out.text && typeof v === "string" && v.trim()) (out.text as any)[k] = v;
  }
  for (const [id, c] of Object.entries(saved.campaigns ?? {})) {
    if (!out.campaigns[id] || !c) continue;
    out.campaigns[id] = {
      askChannelIds: Array.isArray(c.askChannelIds) ? c.askChannelIds.map(String) : out.campaigns[id].askChannelIds,
      triviaChannelId: typeof c.triviaChannelId === "string" ? c.triviaChannelId : out.campaigns[id].triviaChannelId,
      recapChannelId: typeof c.recapChannelId === "string" ? c.recapChannelId : out.campaigns[id].recapChannelId,
      players: Array.isArray(c.players) ? c.players : out.campaigns[id].players,
    };
  }
  return out;
}

export async function getSettings(env: Env): Promise<Settings> {
  if (!env.LORE) return defaultSettings(env);
  const hit = cache.get(env.LORE as object);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const saved = await env.LORE.get<Partial<Settings>>(KEY, "json").catch(() => null);
  const value = merge(defaultSettings(env), saved);
  cache.set(env.LORE as object, { at: Date.now(), value });
  return value;
}

const snowflake = (s: string) => /^\d{15,22}$/.test(s);

// Checks a settings update from the dashboard. Returns the problems, or saves it.
export async function saveSettings(env: Env, input: any): Promise<{ ok: true; settings: Settings } | { ok: false; errors: string[] }> {
  const errors: string[] = [];
  const current = await getSettings(env);
  const next: Settings = structuredClone(current); // a refused save must not change the cached copy

  if (input.persona !== undefined) {
    if (typeof input.persona !== "string" || !input.persona.trim()) errors.push("The persona can't be empty.");
    else if (input.persona.length > 2000) errors.push("The persona is too long (2,000 characters max).");
    else next.persona = input.persona.trim();
  }
  if (input.answerModel !== undefined) {
    if (input.answerModel !== "claude" && input.answerModel !== "workers-ai") errors.push("Unknown answer model.");
    else next.answerModel = input.answerModel;
  }
  if (input.closeBeforeMinutes !== undefined) {
    const n = Number(input.closeBeforeMinutes);
    if (!Number.isInteger(n) || n < 0 || n > 24 * 60) errors.push("Close-and-ping time must be a whole number of minutes, 0 to 1440.");
    else next.closeBeforeMinutes = n;
  }
  if (input.nudge !== undefined) next.nudge = !!input.nudge;
  if (input.recapTestMode !== undefined) next.recapTestMode = !!input.recapTestMode;
  if (input.recapTestChannelId !== undefined) {
    const v = String(input.recapTestChannelId ?? "").trim();
    if (v && !snowflake(v)) errors.push("The TL;DR test channel isn't a valid Discord channel.");
    else next.recapTestChannelId = v;
  }
  if (input.text !== undefined) {
    for (const [k, v] of Object.entries(input.text ?? {})) {
      const key = k as keyof TriviaText;
      if (!(key in DEFAULT_TEXT)) continue;
      if (typeof v !== "string" || !v.trim()) next.text[key] = DEFAULT_TEXT[key];
      else if (v.length > TEXT_LIMITS[key]) errors.push(`"${key}" is too long (${TEXT_LIMITS[key]} characters max).`);
      else next.text[key] = v;
    }
  }
  if (input.campaigns !== undefined) {
    for (const [id, c] of Object.entries<any>(input.campaigns ?? {})) {
      if (!next.campaigns[id]) continue;
      const name = CAMPAIGNS.find((x) => x.id === id)?.name ?? id;
      const ask = Array.isArray(c?.askChannelIds) ? c.askChannelIds.map((s: unknown) => String(s).trim()).filter(Boolean) : next.campaigns[id].askChannelIds;
      const trivia = typeof c?.triviaChannelId === "string" ? c.triviaChannelId.trim() : next.campaigns[id].triviaChannelId;
      if (ask.some((s: string) => !snowflake(s))) errors.push(`${name}: an /ask channel isn't a valid Discord channel.`);
      const recap = typeof c?.recapChannelId === "string" ? c.recapChannelId.trim() : next.campaigns[id].recapChannelId;
      if (trivia && !snowflake(trivia)) errors.push(`${name}: the trivia channel isn't a valid Discord channel.`);
      if (recap && !snowflake(recap)) errors.push(`${name}: the TL;DR channel isn't a valid Discord channel.`);
      const players = new Map<string, RosterPlayer>();
      if (Array.isArray(c?.players)) {
        for (const p of c.players) {
          const id = String(p?.id ?? "").trim();
          const n = String(p?.n ?? "").trim().slice(0, 60);
          if (!snowflake(id)) errors.push(`${name}: "${n || id}" needs a Discord user ID after the name.`);
          else players.set(id, { id, n });
        }
        if (players.size > 25) errors.push(`${name}: that's too many players (25 max).`);
      } else for (const p of next.campaigns[id].players) players.set(p.id, p);
      next.campaigns[id] = { askChannelIds: [...new Set<string>(ask)], triviaChannelId: trivia, recapChannelId: recap, players: [...players.values()] };
    }
    // A channel can answer for only one campaign.
    const seen = new Map<string, string>();
    for (const [id, c] of Object.entries(next.campaigns)) {
      for (const ch of c.askChannelIds) {
        if (seen.has(ch) && seen.get(ch) !== id) errors.push("The same channel can't answer /ask for two tables.");
        seen.set(ch, id);
      }
    }
  }
  if (errors.length) return { ok: false, errors: [...new Set(errors)] };
  await env.LORE.put(KEY, JSON.stringify(next));
  cache.set(env.LORE as object, { at: Date.now(), value: next });
  return { ok: true, settings: next };
}

// The campaigns with their channels as currently set.
export function liveCampaigns(s: Settings): Campaign[] {
  return CAMPAIGNS.map((c) => ({
    ...c,
    channelIds: s.campaigns[c.id]?.askChannelIds ?? c.channelIds,
    triviaChannelId: s.campaigns[c.id]?.triviaChannelId || undefined,
  }));
}

export function campaignForChannelIn(s: Settings, channelId: string | undefined): Campaign | undefined {
  if (!channelId) return undefined;
  return liveCampaigns(s).find((c) => c.channelIds.includes(channelId));
}

// Fills {name} placeholders. Unknown ones are left as typed.
export function fill(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
}
