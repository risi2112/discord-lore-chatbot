import type { Turn } from "./conversation";
// Turns a player's question into an answer grounded in the campaign's notes.

import { PERSONA, type Campaign } from "./config";
import { searchFor, type Env } from "./env";
import { getSettings } from "./settings";
import type { TextBlock } from "./notion";
import { blocksKey, type CampaignContext } from "./sync";

// Discord allows about 30 seconds in total, so the primary model gets 14s and
// the backup free model 9s before Claude (if a key is set) is tried.
const PRIMARY_TIMEOUT_MS = 14_000;
const BACKUP_TIMEOUT_MS = 9_000;
const BACKUP_FREE_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const CLAUDE_TIMEOUT_MS = 14_000;

export function systemPrompt(c: Campaign, persona = PERSONA): string {
  return `${persona}

You answer players' questions about the "${c.name}" campaign using ONLY the campaign notes provided: session recaps and the player wiki. These notes contain only what the player characters know. Players are usually mid-game, so be quick and concise.

Rules:
- Answer only from the notes. Never guess or fill gaps with knowledge of the published adventure.
- Never speculate about secrets, future events, or what an NPC or villain is "really" up to beyond what the notes say.
- If the question is ambiguous (two NPCs with similar names, say), give the most likely answer and mention the other.
- Be complete: when the question asks who, what, or where across the campaign (who did someone attack, what did we find, where have we been), include every instance in the notes, not just the first one you see.

Writing style (players read this mid-game, so it must be quick to scan):
- Start with one short sentence that directly answers the question. Name the subject: "<Name> is Ireena's brother and the new burgomaster of Barovia."
- If there is more worth knowing, add up to 4 "- " bullets after that sentence. One fact per bullet, under 15 words, each ending with its session in parentheses, like "(Session 6)".
- When the question asks for a list (who did someone attack, what did we find), the sentence sums it up ("<Name> attacked two people:") and each item is a bullet.
- If one sentence answers it, stop there. No bullets just to fill space.
- Active voice, with a named subject and a plain verb. Use names, not pronouns, when a pronoun could be unclear.
- Plain and factual. No flourishes, metaphors, jokes, or dramatic phrasing.
- Session numbers only in the answer; never write "(Wiki: ...)" or page titles in the text. Sources go on the SOURCES line.
- Write as the journal, not as a person: never "I", "me", "Hm", or talk about what you can or can't see. Say what the notes record.
- Follow-up questions: the earlier answers in this conversation came from the same notes. "Is that true?" or "Can you confirm?" means check the earlier answer against the notes and reply "Yes." or "No." first, then the supporting fact with its session. Don't call an earlier answer unconfirmed just because a passage isn't in front of you; only correct it if the notes say otherwise.
- Work out the full answer before you write anything. The reply is final: never correct yourself, think out loud, or comment on the notes ("Wait", "Correction", "I can't be certain", "Note:"). If something isn't in the notes, leave it out.

Reply in exactly this format, nothing before or after:
TITLE: <2 to 5 word heading naming the subject>
<the answer>
SOURCES: <where it came from, comma-separated, no ending period, e.g. Session 12: The Hanging Bell, Wiki: Ireena>

If the notes don't cover it, reply:
TITLE: Not in the journal
Nothing in the journal about <subject> yet. Ask Arri.
SOURCES: none`;
}

export interface ParsedAnswer {
  title: string;
  body: string;
  sources: string;
  found: boolean;
}

export function parseAnswer(raw: string): ParsedAnswer {
  const lines = raw.replace(/\r/g, "").trim().split("\n");
  let title = "";
  let sources = "";
  const body: string[] = [];
  for (const line of lines) {
    const t = line.trim();
    const mTitle = t.match(/^\**\s*TITLE\s*:\s*\**\s*(.*?)\**$/i);
    const mSrc = t.match(/^\**\s*SOURCES?\s*:\s*\**\s*(.*?)\**$/i);
    if (mTitle && !title) title = mTitle[1].trim();
    else if (mSrc) sources = mSrc[1].trim();
    else body.push(line);
  }
  const text = body.join("\n").trim() || raw.trim();
  const noSources = !sources || /^none\.?$/i.test(sources);
  const found = !(noSources && /not in the journal|nothing in the journal/i.test(title + " " + text));
  return { title: title.replace(/^#+\s*/, ""), body: text, sources: noSources ? "" : sources.replace(/\.+$/, ""), found };
}

export function buildUserMessage(question: string, ctx: CampaignContext | null, excerpts: string, history: Turn[] = []): string {
  const earlier = history.length
    ? [
        "## Earlier in this conversation (use it to understand the new question; answer only the new one)",
        ...history.map((t) => `Q: ${t.q}\nA: ${t.a}`),
        "",
      ]
    : [];
  return [
    "## Sessions so far",
    ctx?.sessions || "(none indexed yet)",
    "",
    "## Player wiki index",
    ctx?.roster || "(none indexed yet)",
    "",
    "## Relevant excerpts",
    excerpts || "(no matching excerpts found)",
    "",
    ...earlier,
    "## Player question",
    question,
  ].join("\n");
}

interface Retrieved {
  text: string; // excerpts formatted for the prompt
  chunks: { key: string; text: string }[]; // best first
}

async function retrieve(env: Env, c: Campaign, queries: string[], ctx: CampaignContext | null): Promise<Retrieved> {
  const search = searchFor(env, c.searchBinding);
  // Several searches (for a follow-up: the new question, and the earlier question and
  // answer together), merged in turn so each search's best passages come first.
  const results = await Promise.all(
    queries.map((query) =>
      search
        .search({ query, ai_search_options: { retrieval: { max_num_results: 20, match_threshold: 0.3 } } })
        .then((res) => (res.chunks || []).map((ch) => ({ key: ch.item?.key || "", text: ch.text.trim() })))
        .catch((err) => {
          console.error("search failed", err);
          return [] as { key: string; text: string }[];
        }),
    ),
  );
  const seen = new Set<string>();
  const chunks: { key: string; text: string }[] = [];
  const longest = Math.max(0, ...results.map((r) => r.length));
  for (let i = 0; i < longest && chunks.length < 25; i++) {
    for (const r of results) {
      const ch = r[i];
      if (!ch || seen.has(ch.text)) continue;
      seen.add(ch.text);
      chunks.push(ch);
    }
  }
  const text = chunks.map((ch) => `[${ctx?.labels[ch.key] || ch.key.replace(/\.md$/, "")}]\n${ch.text}`).join("\n\n---\n\n");
  return { text, chunks: chunks.slice(0, 25) };
}

export interface SourceLink {
  label: string;
  url: string;
}

interface SourceRef {
  label: string;
  key: string;
  pageId: string;
}

const pageIdFromKey = (key: string) => key.replace(/^[a-z]+-/, "").replace(/\.md$/, "");

// Works out which indexed pages the model's SOURCES line names, in the order it names them.
export function matchSources(sources: string, labels: Record<string, string>): SourceRef[] {
  if (!sources) return [];
  const lower = sources.toLowerCase();
  const sessionNums = new Set([...sources.matchAll(/session\s+(\d+)/gi)].map((m) => m[1]));
  const found: (SourceRef & { at: number })[] = [];
  for (const [key, label] of Object.entries(labels)) {
    let at = lower.indexOf(label.toLowerCase());
    if (at < 0 && label.startsWith("Wiki:")) {
      const name = label.replace(/^Wiki:\s*/, "").toLowerCase();
      if (name.length > 3) at = lower.indexOf(name);
    }
    if (at < 0) {
      const m = label.match(/^Session (\d+):/);
      if (m && sessionNums.has(m[1])) at = lower.search(new RegExp(`session\\s+${m[1]}\\b`));
    }
    if (at >= 0) found.push({ key, label, pageId: pageIdFromKey(key), at });
  }
  found.sort((a, b) => a.at - b.at);
  const seen = new Set<string>();
  return found.filter((f) => !seen.has(f.key) && seen.add(f.key)).map(({ at: _at, ...ref }) => ref);
}

const STOP = new Set("the a an and or of to in on at for with from by was were is are be been it its his her their they them he she we you i our your that this what who whom which when where why how did do does about into over".split(" "));
const words = (t: string) => new Set((t.toLowerCase().match(/[a-z0-9']+/g) || []).filter((w) => w.length > 2 && !STOP.has(w)));
const norm = (t: string) => t.toLowerCase().replace(/\s+/g, " ").trim();

// Picks the paragraph that best matches the answer, preferring paragraphs from
// the passage the search returned for that page.
export function pickBlock(blocks: TextBlock[], passage: string | undefined, answerText: string): TextBlock | undefined {
  if (!blocks.length) return undefined;
  const target = words(answerText);
  const inPassage = passage ? blocks.filter((b) => norm(passage).includes(norm(b.text).slice(0, 60))) : [];
  const pool = inPassage.length ? inPassage : blocks;
  let best: TextBlock | undefined;
  let bestScore = 0;
  for (const b of pool) {
    let score = 0;
    for (const w of words(b.text)) if (target.has(w)) score++;
    if (score > bestScore) {
      best = b;
      bestScore = score;
    }
  }
  return best;
}

async function buildLinks(env: Env, refs: SourceRef[], chunks: { key: string; text: string }[], answerText: string): Promise<SourceLink[]> {
  return Promise.all(
    refs.slice(0, 4).map(async (ref) => {
      let url = `https://www.notion.so/${ref.pageId}`;
      const blocks = await env.LORE.get<TextBlock[]>(blocksKey(ref.pageId), "json").catch(() => null);
      const passage = chunks.filter((ch) => ch.key === ref.key).map((ch) => ch.text).join("\n");
      const hit = pickBlock(blocks || [], passage || undefined, answerText);
      if (hit) url += `#${hit.id}`;
      return { label: ref.label, url };
    }),
  );
}

export function extractText(out: any): string {
  if (!out) return "";
  if (typeof out === "string") return out;
  if (typeof out.response === "string") return out.response;
  const choice = out.choices?.[0]?.message?.content;
  if (typeof choice === "string") return choice;
  if (typeof out.output_text === "string") return out.output_text;
  if (Array.isArray(out.output)) {
    // Responses-style: take the final message's text, skip reasoning items.
    const msgs = out.output.filter((o: any) => o?.type === "message");
    const parts = msgs.flatMap((m: any) => (m.content || []).map((p: any) => p?.text || "")).filter(Boolean);
    if (parts.length) return parts.join("\n");
  }
  return "";
}

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timed out")), ms);
  });
  try {
    return await Promise.race([p, t]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function askWorkersAI(env: Env, system: string, user: string, model: string, timeoutMs: number): Promise<string> {
  const out = await withTimeout(
    env.AI.run(model, {
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      max_tokens: 2500, // room for the model's reasoning plus a short answer
    }),
    timeoutMs,
  );
  const text = extractText(out).trim();
  if (!text) throw new Error("empty answer from Workers AI");
  return text;
}

// Haiku 5.5 can think before answering. With a small max_tokens the thinking can use
// up the whole budget and leave no answer, so thinking is turned off (faster, and these
// answers are short). If the API refuses that setting, the call is retried with
// thinking left on and a budget big enough for both.
let thinkingOffRejected = false;

async function askClaude(env: Env, system: string, user: string, timeoutMs: number): Promise<string> {
  if (!env.ANTHROPIC_API_KEY) throw new Error("no ANTHROPIC_API_KEY set");
  const signal = AbortSignal.timeout(timeoutMs);
  const call = (thinkingOff: boolean) =>
    fetch("https://api.anthropic.com/v1/messages", {
      signal,
      method: "POST",
      headers: {
        "x-api-key": env.ANTHROPIC_API_KEY!,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: env.CLAUDE_MODEL || "claude-haiku-5-5",
        max_tokens: thinkingOff ? 1000 : 8000,
        ...(thinkingOff ? { thinking: { type: "disabled" } } : {}),
        // The rules are the same every time, so Claude can cache them.
        system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: user }],
      }),
    });

  let res = await call(!thinkingOffRejected);
  if (res.status === 400 && !thinkingOffRejected) {
    const body = await res.text();
    console.warn("Claude rejected thinking:disabled, retrying with thinking on:", body.slice(0, 200));
    thinkingOffRejected = true;
    res = await call(false);
  }
  if (!res.ok) throw new Error(`Claude ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data: any = await res.json();
  const blocks: any[] = data.content || [];
  const text = blocks
    .filter((b) => b?.type === "text")
    .map((b) => b.text || "")
    .join("")
    .trim();
  if (!text) {
    throw new Error(`empty answer from Claude (stop_reason=${data.stop_reason}, blocks=${blocks.map((b) => b?.type).join(",") || "none"})`);
  }
  return text;
}

export interface Answer extends ParsedAnswer {
  model: "Free model" | "Claude";
  links: SourceLink[];
}

export async function answer(env: Env, c: Campaign, question: string, history: Turn[] = []): Promise<Answer> {
  const ctx = await env.LORE.get<CampaignContext>(`context:${c.id}`, "json");
  // A follow-up like "is that true?" or "what happened to him after?" means little on its own,
  // so it also searches with the earlier question and answer, which finds the same notes again.
  const last = history[history.length - 1];
  const queries = last ? [question, `${last.q}\n${last.a.slice(0, 600)}\n${question}`] : [question];
  const found = await retrieve(env, c, queries, ctx);
  const settings = await getSettings(env);
  const system = systemPrompt(c, settings.persona);
  const user = buildUserMessage(question, ctx, found.text, history);

  // Try each model in order until one answers. Claude first when the dashboard's answer
  // model is "claude" and a key is set; the free models are always the backups.
  const primaryFree = env.WORKERS_AI_MODEL || "@cf/openai/gpt-oss-120b";
  type Attempt = { label: Answer["model"]; name: string; run: () => Promise<string> };
  const attempts: Attempt[] = [];
  const claudeFirst = settings.answerModel === "claude" && !!env.ANTHROPIC_API_KEY;
  if (claudeFirst) attempts.push({ label: "Claude", name: "Claude", run: () => askClaude(env, system, user, CLAUDE_TIMEOUT_MS) });
  if (!claudeFirst) attempts.push({ label: "Free model", name: primaryFree, run: () => askWorkersAI(env, system, user, primaryFree, PRIMARY_TIMEOUT_MS) });
  attempts.push({ label: "Free model", name: BACKUP_FREE_MODEL, run: () => askWorkersAI(env, system, user, BACKUP_FREE_MODEL, BACKUP_TIMEOUT_MS) });
  if (!claudeFirst && env.ANTHROPIC_API_KEY) attempts.push({ label: "Claude", name: "Claude", run: () => askClaude(env, system, user, CLAUDE_TIMEOUT_MS) });

  let raw = "";
  let model: Answer["model"] = "Free model";
  let lastError: unknown = new Error("no model available");
  for (const attempt of attempts) {
    try {
      raw = await attempt.run();
      model = attempt.label;
      break;
    } catch (err) {
      lastError = err;
      console.warn(`${attempt.name} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (!raw) throw lastError;
  const parsed = parseAnswer(raw);
  const refs = matchSources(parsed.sources, ctx?.labels || {});
  const links = await buildLinks(env, refs, found.chunks, `${question}\n${parsed.body}`);
  return { ...parsed, model, links };
}
