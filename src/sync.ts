// Keeps each campaign's AI Search index in step with Notion.
//
// Runs on a schedule. Each run lists the journal and wiki pages, then
// re-indexes only pages edited since the last run, a few at a time, so it stays
// inside the free plan's limits. The first full load takes a few runs.

import type { Campaign } from "./config";
import { searchFor, type Env } from "./env";
import { Budget, OutOfBudget, pageText, queryAll, type Row, type TextBlock } from "./notion";
import { noteRecap } from "./recaps";

type Kind = "journal" | "wiki";

// Bump when the way pages are indexed changes; older pages get re-read once.
const INDEX_VERSION = 2;

interface PageState {
  edited: string;
  itemId?: string;
  v?: number; // INDEX_VERSION the page was indexed with
}

// Each page's paragraphs and their block ids live under this key, so a card can
// link to the exact paragraph its answer came from.
export const blocksKey = (pageId: string) => `blocks:${pageId.replace(/-/g, "")}`;

interface SyncState {
  pages: Record<string, PageState>;
  total?: number; // pages in Notion at the last sync
}

// How much of the campaign is loaded, for the "still loading" note on cards.
export async function loadProgress(env: Env, c: Campaign): Promise<{ loaded: number; total: number } | null> {
  const state = await env.LORE.get<SyncState>(`state:${c.id}`, "json");
  if (!state?.total) return null;
  const loaded = Object.values(state.pages).filter((p) => p.v === INDEX_VERSION).length;
  return { loaded, total: state.total };
}

// Small always-included context: who/what exists and which session is which.
export interface CampaignContext {
  roster: string; // one line per wiki entry
  sessions: string; // one line per journal
  labels: Record<string, string>; // item key -> human label for citing sources
  people?: { name: string; pageId: string }[]; // NPC and player wiki cards, for portraits
}

interface Entry {
  kind: Kind;
  row: Row;
}

export const itemKey = (kind: Kind, id: string) => `${kind}-${id.replace(/-/g, "")}.md`;

export function sessionLabel(row: Row): string {
  return row.session != null ? `Session ${row.session}: ${row.title}` : row.title;
}

export function buildContext(journals: Row[], wiki: Row[]): CampaignContext {
  const labels: Record<string, string> = {};
  const sorted = [...journals].sort((a, b) => (a.session ?? 1e9) - (b.session ?? 1e9) || a.title.localeCompare(b.title));
  const sessions = sorted
    .map((r) => {
      labels[itemKey("journal", r.id)] = sessionLabel(r);
      const date = r.props["Session Date"] ? ` (${r.props["Session Date"]})` : "";
      return `- ${sessionLabel(r)}${date}`;
    })
    .join("\n");

  const roster = [...wiki]
    .sort((a, b) => (a.props.Tags || "").localeCompare(b.props.Tags || "") || a.title.localeCompare(b.title))
    .map((r) => {
      labels[itemKey("wiki", r.id)] = `Wiki: ${r.title}`;
      const bits = [r.props.Tags, r.props.Where, r.props.Faction].filter(Boolean).join("; ");
      return `- ${r.title}${bits ? ` (${bits})` : ""}`;
    })
    .join("\n");

  const people = wiki
    .filter((r) => /\b(NPC|Player)\b/i.test(r.props.Tags || ""))
    .map((r) => ({ name: r.title, pageId: r.id }));

  return { roster, sessions, labels, people };
}

export function documentText(kind: Kind, row: Row, body: string): string {
  const head =
    kind === "journal"
      ? [`# ${sessionLabel(row)}`, row.props["Session Date"] && `Date: ${row.props["Session Date"]}`, row.props.Area && `Area: ${row.props.Area}`]
      : [
          `# ${row.title}`,
          ...["Tags", "Where", "Faction", "Pronouns", "Race", "Class"].map((k) => row.props[k] && `${k}: ${row.props[k]}`),
        ];
  return [...head.filter(Boolean), "", body].join("\n").trim();
}

export async function syncCampaign(
  env: Env,
  c: Campaign,
  opts: { budget?: Budget; limit?: number } = {},
): Promise<{ indexed: number; removed: number; remaining: number; note?: string }> {
  const limit = opts.limit ?? Math.max(1, Number(env.MAX_PAGES_PER_SYNC || 5));
  // Shared across campaigns in one run, to stay under the 50-request free-plan cap.
  const budget = opts.budget ?? new Budget(45);
  const search = searchFor(env, c.searchBinding);

  const journals = await queryAll(env.NOTION_TOKEN, budget, c.journalsDataSource);
  const wiki = c.wikiDataSource ? await queryAll(env.NOTION_TOKEN, budget, c.wikiDataSource) : [];

  // Refresh the small always-included context if it changed.
  const ctx = JSON.stringify(buildContext(journals, wiki));
  const ctxKey = `context:${c.id}`;
  if ((await env.LORE.get(ctxKey)) !== ctx) await env.LORE.put(ctxKey, ctx);

  const stateKey = `state:${c.id}`;
  const state: SyncState = (await env.LORE.get<SyncState>(stateKey, "json")) || { pages: {} };
  let dirty = false;

  // Load order: wiki entries first (short, and they hold the "who is X" facts),
  // then recaps from the first session to the latest.
  const bySession = [...journals].sort((a, b) => (a.session ?? 1e9) - (b.session ?? 1e9));
  const entries: Entry[] = [
    ...wiki.map((row) => ({ kind: "wiki" as Kind, row })),
    ...bySession.map((row) => ({ kind: "journal" as Kind, row })),
  ];
  const live = new Set(entries.map((e) => e.row.id));
  if (state.total !== entries.length) {
    state.total = entries.length;
    dirty = true;
  }

  // Pages deleted from Notion: drop them from the index.
  let removed = 0;
  for (const [id, ps] of Object.entries(state.pages)) {
    if (live.has(id)) continue;
    if (ps.itemId) await search.items.delete(ps.itemId).catch(() => {});
    await env.LORE.delete(blocksKey(id)).catch(() => {});
    await env.LORE.delete(`recap:${c.id}:${id.replace(/-/g, "")}`).catch(() => {}); // its TL;DR leaves the dashboard too
    delete state.pages[id];
    removed++;
    dirty = true;
  }

  // New or edited pages, journals first.
  // New, edited, or indexed by an older version of the bot.
  const todo = entries.filter((e) => {
    const ps = state.pages[e.row.id];
    return ps?.edited !== e.row.edited || ps.v !== INDEX_VERSION;
  });
  let indexed = 0;
  let note: string | undefined;
  try {
    for (const e of todo) {
      if (indexed >= limit) break;
      const blocks: TextBlock[] = [];
      const body = await pageText(env.NOTION_TOKEN, budget, e.row.id, 0, blocks);
      const prev = state.pages[e.row.id];
      if (prev?.itemId) await search.items.delete(prev.itemId).catch(() => {});
      let itemId: string | undefined;
      if (body) {
        const res = await search.items.upload(itemKey(e.kind, e.row.id), documentText(e.kind, e.row, body));
        itemId = res.id;
      }
      await env.LORE.put(blocksKey(e.row.id), JSON.stringify(blocks));
      // A new FLR: copy its Session Details into the fields and keep its TL;DR for posting.
      if (e.kind === "journal" && body) {
        const r = await noteRecap(env, budget, c, e.row, body);
        if (r) note = note ? `${note}; ${r}` : r;
      }
      state.pages[e.row.id] = { edited: e.row.edited, itemId, v: INDEX_VERSION };
      indexed++;
      dirty = true;
    }
  } catch (err) {
    if (err instanceof OutOfBudget) note = "paused at the request cap; continues next run";
    else note = String(err instanceof Error ? err.message : err);
  }

  if (dirty) await env.LORE.put(stateKey, JSON.stringify(state));
  return { indexed, removed, remaining: Math.max(0, todo.length - indexed), note };
}
