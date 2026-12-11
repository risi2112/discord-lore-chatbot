// Keeps each campaign's AI Search index in step with Notion.
//
// Runs on a schedule. Each run lists the journal and wiki pages, then
// re-indexes only pages edited since the last run, a few at a time, so it stays
// inside the free plan's limits. The first full load takes a few runs.

import type { Campaign } from "./config";
import { searchFor, type Env } from "./env";
import { Budget, OutOfBudget, pageText, queryAll, type Heading, type Row } from "./notion";

type Kind = "journal" | "wiki";

interface PageState {
  edited: string;
  itemId?: string;
  headings?: Heading[]; // section headings, for linking cards to the right spot
}

interface SyncState {
  pages: Record<string, PageState>;
  total?: number; // pages in Notion at the last sync
}

export interface CampaignStatus {
  progress: { loaded: number; total: number } | null; // for the "still loading" note
  headings: Record<string, Heading[]>; // page id (no dashes) -> its section headings
}

export async function loadStatus(env: Env, c: Campaign): Promise<CampaignStatus> {
  const state = await env.LORE.get<SyncState>(`state:${c.id}`, "json");
  const headings: Record<string, Heading[]> = {};
  for (const [id, ps] of Object.entries(state?.pages || {})) if (ps.headings) headings[id.replace(/-/g, "")] = ps.headings;
  const progress = state?.total ? { loaded: Object.keys(state.pages).length, total: state.total } : null;
  return { progress, headings };
}

// Small always-included context: who/what exists and which session is which.
export interface CampaignContext {
  roster: string; // one line per wiki entry
  sessions: string; // one line per journal
  labels: Record<string, string>; // item key -> human label for citing sources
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

  return { roster, sessions, labels };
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

export async function syncCampaign(env: Env, c: Campaign): Promise<{ indexed: number; removed: number; remaining: number; note?: string }> {
  const limit = Math.max(1, Number(env.MAX_PAGES_PER_SYNC || 5));
  const budget = new Budget(45); // stay under the 50-request free-plan cap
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

  const entries: Entry[] = [
    ...journals.map((row) => ({ kind: "journal" as Kind, row })),
    ...wiki.map((row) => ({ kind: "wiki" as Kind, row })),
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
    delete state.pages[id];
    removed++;
    dirty = true;
  }

  // New or edited pages, journals first.
  // New, edited, or indexed before section links existed.
  const todo = entries.filter((e) => {
    const ps = state.pages[e.row.id];
    return ps?.edited !== e.row.edited || ps.headings === undefined;
  });
  let indexed = 0;
  let note: string | undefined;
  try {
    for (const e of todo) {
      if (indexed >= limit) break;
      const headings: Heading[] = [];
      const body = await pageText(env.NOTION_TOKEN, budget, e.row.id, 0, headings);
      const prev = state.pages[e.row.id];
      if (prev?.itemId) await search.items.delete(prev.itemId).catch(() => {});
      let itemId: string | undefined;
      if (body) {
        const res = await search.items.upload(itemKey(e.kind, e.row.id), documentText(e.kind, e.row, body));
        itemId = res.id;
      }
      state.pages[e.row.id] = { edited: e.row.edited, itemId, headings };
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
