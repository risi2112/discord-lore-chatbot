// Reads pages from Notion and turns them into plain text.

const NOTION_VERSION = "2025-09-03";
const API = "https://api.notion.com/v1";

// The free Workers plan allows 50 outside requests per run. Every Notion call
// goes through this counter so a sync stops cleanly before hitting the cap.
export class Budget {
  used = 0;
  constructor(public limit: number) {}
  take(): boolean {
    if (this.used >= this.limit) return false;
    this.used++;
    return true;
  }
}

export class OutOfBudget extends Error {}

async function notion(token: string, budget: Budget, path: string, init: RequestInit = {}): Promise<any> {
  if (!budget.take()) throw new OutOfBudget();
  const res = await fetch(API + path, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      "Notion-Version": NOTION_VERSION,
      "Content-Type": "application/json",
      ...(init.headers || {}),
    },
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Notion ${res.status} on ${path}: ${body.slice(0, 300)}`);
  }
  return res.json();
}

export interface Row {
  id: string;
  edited: string;
  title: string;
  props: Record<string, string>; // simplified property values, e.g. { Tags: "NPC", Where: "Vallaki" }
  session?: number;
}

export function richText(rt: any[] | undefined): string {
  return (rt || []).map((t) => t?.plain_text ?? "").join("");
}

export function propValue(p: any): string {
  if (!p) return "";
  switch (p.type) {
    case "title":
      return richText(p.title);
    case "rich_text":
      return richText(p.rich_text);
    case "number":
      return p.number == null ? "" : String(p.number);
    case "select":
      return p.select?.name ?? "";
    case "multi_select":
      return (p.multi_select || []).map((o: any) => o.name).join(", ");
    case "status":
      return p.status?.name ?? "";
    case "date":
      return p.date?.start ?? "";
    case "checkbox":
      return p.checkbox ? "yes" : "";
    case "url":
      return p.url ?? "";
    default:
      return "";
  }
}

export function toRow(page: any): Row {
  const props: Record<string, string> = {};
  let title = "";
  let session: number | undefined;
  for (const [name, p] of Object.entries<any>(page.properties || {})) {
    const v = propValue(p);
    if (p?.type === "title") title = v;
    else if (v) props[name] = v;
    if (name === "Session" && p?.type === "number" && p.number != null) session = p.number;
  }
  return { id: page.id, edited: page.last_edited_time, title: title.trim() || "Untitled", props, session };
}

export async function queryAll(token: string, budget: Budget, dataSourceId: string): Promise<Row[]> {
  const rows: Row[] = [];
  let cursor: string | undefined;
  do {
    const body: Record<string, unknown> = { page_size: 100 };
    if (cursor) body.start_cursor = cursor;
    const res = await notion(token, budget, `/data_sources/${dataSourceId}/query`, {
      method: "POST",
      body: JSON.stringify(body),
    });
    for (const page of res.results || []) {
      if (page.object === "page" && !page.in_trash && !page.archived) rows.push(toRow(page));
    }
    cursor = res.has_more ? res.next_cursor : undefined;
  } while (cursor);
  return rows;
}

const CONTAINERS = new Set(["toggle", "column_list", "column", "synced_block", "callout", "quote", "bulleted_list_item", "numbered_list_item"]);

export function blockToLine(b: any): string | null {
  const t = b?.type;
  const d = b?.[t];
  if (!d) return null;
  const text = richText(d.rich_text);
  switch (t) {
    case "heading_1":
      return `# ${text}`;
    case "heading_2":
      return `## ${text}`;
    case "heading_3":
      return `### ${text}`;
    case "paragraph":
      return text;
    case "bulleted_list_item":
      return `- ${text}`;
    case "numbered_list_item":
      return `1. ${text}`;
    case "to_do":
      return `- [${d.checked ? "x" : " "}] ${text}`;
    case "quote":
      return `> ${text}`;
    case "callout":
    case "toggle":
      return text;
    default:
      return null; // images, dividers, embeds, child pages: skipped
  }
}

export interface TextBlock {
  id: string; // block id without dashes, used to link straight to this paragraph
  text: string; // the block's text (trimmed to 240 characters)
}

// Plain text of a page's body, following nested blocks a few levels deep.
// Each text block's id is also collected into `blocks` when it's given.
export async function pageText(token: string, budget: Budget, pageId: string, depth = 0, blocks?: TextBlock[]): Promise<string> {
  const lines: string[] = [];
  let cursor: string | undefined;
  do {
    const qs = new URLSearchParams({ page_size: "100" });
    if (cursor) qs.set("start_cursor", cursor);
    const res = await notion(token, budget, `/blocks/${pageId}/children?${qs}`);
    for (const b of res.results || []) {
      const line = blockToLine(b);
      if (line !== null) lines.push(line);
      if (blocks && line !== null) {
        const text = richText(b[b.type]?.rich_text).trim();
        if (text) blocks.push({ id: String(b.id).replace(/-/g, ""), text: text.slice(0, 240) });
      }
      if (b.has_children && depth < 2 && CONTAINERS.has(b.type)) {
        const inner = await pageText(token, budget, b.id, depth + 1, blocks);
        if (inner) lines.push(inner);
      }
    }
    cursor = res.has_more ? res.next_cursor : undefined;
  } while (cursor);
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

// Backup copy of every question and answer, in the Arri Helper Log database.
export async function logQuestion(
  token: string,
  dataSourceId: string,
  entry: { question: string; answer: string; askedBy: string; campaign: string; sources: string; answeredBy: string },
): Promise<void> {
  const text = (s: string) => [{ type: "text", text: { content: s.slice(0, 2000) } }];
  const res = await fetch(`${API}/pages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Notion-Version": NOTION_VERSION, "Content-Type": "application/json" },
    body: JSON.stringify({
      parent: { type: "data_source_id", data_source_id: dataSourceId },
      properties: {
        Question: { title: text(entry.question) },
        Answer: { rich_text: text(entry.answer) },
        "Asked by": { rich_text: text(entry.askedBy) },
        Campaign: { select: { name: entry.campaign } },
        Sources: { rich_text: text(entry.sources) },
        "Answered by": { select: { name: entry.answeredBy } },
      },
    }),
  });
  if (!res.ok) throw new Error(`Notion log ${res.status}: ${(await res.text()).slice(0, 200)}`);
}
