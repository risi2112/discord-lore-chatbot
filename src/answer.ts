// Turns a player's question into an answer grounded in the campaign's notes.

import { PERSONA, type Campaign } from "./config";
import { searchFor, type Env } from "./env";
import type { Heading } from "./notion";
import type { CampaignContext } from "./sync";

const WORKERS_AI_TIMEOUT_MS = 18_000;

export function systemPrompt(c: Campaign): string {
  return `${PERSONA}

You answer players' questions about the "${c.name}" campaign using ONLY the campaign notes provided: session recaps and the player wiki. These notes contain only what the player characters know. Players are usually mid-game, so be quick and concise.

Rules:
- Answer only from the notes. Never guess or fill gaps with knowledge of the published adventure.
- Never speculate about secrets, future events, or what an NPC or villain is "really" up to beyond what the notes say.
- If the question is ambiguous (two NPCs with similar names, say), give the most likely answer and mention the other.
- Be complete: when the question asks who, what, or where across the campaign (who did someone attack, what did we find, where have we been), include every instance in the notes, not just the first one you see.

Writing style:
- Put the answer first. The first sentence directly answers the question.
- Active voice, with a named subject and a plain verb: "<Name> attacked two people." Not "He shoved..." or "The old man was attacked by...".
- Use names, not pronouns, whenever a pronoun could be unclear.
- Plain and factual. No flourishes, metaphors, jokes, or dramatic phrasing.
- One idea per sentence. 1 to 3 short sentences.
- When there is more than one item, person, or event, write one short line that sums it up ("<Name> attacked two people:"), then a "- " bullet for each, each with its session number in parentheses, like "(Session 17)".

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

export function buildUserMessage(question: string, ctx: CampaignContext | null, excerpts: string): string {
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
    "## Player question",
    question,
  ].join("\n");
}

interface Retrieved {
  text: string; // excerpts formatted for the prompt
  chunks: { key: string; text: string }[]; // best first
}

async function retrieve(env: Env, c: Campaign, question: string, ctx: CampaignContext | null): Promise<Retrieved> {
  try {
    const res = await searchFor(env, c.searchBinding).search({
      query: question,
      ai_search_options: { retrieval: { max_num_results: 8, match_threshold: 0.3 } },
    });
    const chunks = (res.chunks || []).map((ch) => ({ key: ch.item?.key || "", text: ch.text.trim() }));
    const text = chunks
      .map((ch) => `[${ctx?.labels[ch.key] || ch.key.replace(/\.md$/, "")}]\n${ch.text}`)
      .join("\n\n---\n\n");
    return { text, chunks };
  } catch (err) {
    console.error("search failed", err);
    return { text: "", chunks: [] };
  }
}

export interface SourceLink {
  label: string;
  url: string;
}

const pageIdFromKey = (key: string) => key.replace(/^[a-z]+-/, "").replace(/\.md$/, "");

// Turns the model's SOURCES line into links to the right Notion page and,
// when the passage it used sits under a heading, to that section.
export function sourceLinks(
  sources: string,
  labels: Record<string, string>,
  chunks: { key: string; text: string }[],
  headings: Record<string, Heading[]>,
): SourceLink[] {
  if (!sources) return [];
  const lower = sources.toLowerCase();
  const sessionNums = new Set([...sources.matchAll(/session\s+(\d+)/gi)].map((m) => m[1]));
  const found: { key: string; label: string; at: number }[] = [];
  for (const [key, label] of Object.entries(labels)) {
    let at = lower.indexOf(label.toLowerCase());
    if (at < 0) {
      const name = label.replace(/^Wiki:\s*/, "").toLowerCase();
      if (label.startsWith("Wiki:") && name.length > 3) at = lower.indexOf(name);
    }
    if (at < 0) {
      const m = label.match(/^Session (\d+):/);
      if (m && sessionNums.has(m[1])) at = lower.search(new RegExp(`session\\s+${m[1]}\\b`));
    }
    if (at >= 0) found.push({ key, label, at });
  }
  found.sort((a, b) => a.at - b.at);

  const links: SourceLink[] = [];
  const seen = new Set<string>();
  for (const f of found) {
    if (seen.has(f.key)) continue;
    seen.add(f.key);
    const pageId = pageIdFromKey(f.key);
    let url = `https://www.notion.so/${pageId}`;
    const chunk = chunks.find((ch) => ch.key === f.key);
    const pageHeadings = headings[pageId] || [];
    if (chunk && pageHeadings.length) {
      const inChunk = [...chunk.text.matchAll(/^#{1,3}\s+(.+)$/gm)].map((m) => m[1].trim());
      const hit = inChunk.map((t) => pageHeadings.find((h) => h.text === t)).find(Boolean);
      if (hit) url += `#${hit.id}`;
    }
    links.push({ label: f.label, url });
  }
  return links;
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

async function askWorkersAI(env: Env, system: string, user: string): Promise<string> {
  const model = env.WORKERS_AI_MODEL || "@cf/openai/gpt-oss-120b";
  const out = await withTimeout(
    env.AI.run(model, {
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      max_tokens: 1500, // room for the model's reasoning plus a short answer
    }),
    WORKERS_AI_TIMEOUT_MS,
  );
  const text = extractText(out).trim();
  if (!text) throw new Error("empty answer from Workers AI");
  return text;
}

async function askClaude(env: Env, system: string, user: string): Promise<string> {
  if (!env.ANTHROPIC_API_KEY) throw new Error("no ANTHROPIC_API_KEY set");
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: env.CLAUDE_MODEL || "claude-haiku-5-5",
      max_tokens: 600,
      system,
      messages: [{ role: "user", content: user }],
    }),
  });
  if (!res.ok) throw new Error(`Claude ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data: any = await res.json();
  const text = (data.content || []).map((b: any) => b?.text || "").join("").trim();
  if (!text) throw new Error("empty answer from Claude");
  return text;
}

export interface Answer extends ParsedAnswer {
  model: "Free model" | "Claude";
  links: SourceLink[];
}

export async function answer(env: Env, c: Campaign, question: string, headings: Record<string, Heading[]> = {}): Promise<Answer> {
  const ctx = await env.LORE.get<CampaignContext>(`context:${c.id}`, "json");
  const found = await retrieve(env, c, question, ctx);
  const system = systemPrompt(c);
  const user = buildUserMessage(question, ctx, found.text);

  let raw: string;
  let model: Answer["model"];
  if ((env.ANSWER_MODEL || "workers-ai") === "claude") {
    raw = await askClaude(env, system, user);
    model = "Claude";
  } else {
    try {
      raw = await askWorkersAI(env, system, user);
      model = "Free model";
    } catch (err) {
      console.warn("Workers AI failed, falling back to Claude:", err);
      raw = await askClaude(env, system, user);
      model = "Claude";
    }
  }
  const parsed = parseAnswer(raw);
  return { ...parsed, model, links: sourceLinks(parsed.sources, ctx?.labels || {}, found.chunks, headings) };
}
