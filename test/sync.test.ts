import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { Campaign } from "../src/config";
import { Budget, OutOfBudget, blockToLine, pageText, toRow } from "../src/notion";
import { buildContext, documentText, itemKey, syncCampaign } from "../src/sync";
import { FakeKV, FakeSearch, journalPage, jsonRes, mockFetch, para, rt, wikiPage } from "./helpers";

let restore: (() => void) | undefined;
afterEach(() => restore?.());

const campaign: Campaign = {
  id: "cos2",
  name: "CoS 2",
  channelIds: [],
  searchBinding: "SEARCH_COS2",
  journalsDataSource: "journals-ds",
  wikiDataSource: "wiki-ds",
};

test("toRow reads titles, numbers, dates and multi-selects", () => {
  const row = toRow(journalPage("p1", "Arrival at the Winery", 19, "2026-12-01T00:00:00.000Z"));
  assert.equal(row.title, "Arrival at the Winery");
  assert.equal(row.session, 19);
  assert.equal(row.props["Session Date"], "2026-12-04");
  assert.equal(row.props.Area, "Wizard of Wines Winery");
  const w = toRow(wikiPage("w1", "Davian", "NPC", "Wizard of Wines", "x"));
  assert.equal(w.props.Tags, "NPC");
  assert.equal(w.props.Relevant, undefined); // unchecked boxes are dropped
});

test("blockToLine formats common block types", () => {
  assert.equal(blockToLine({ type: "heading_2", heading_2: { rich_text: rt("Recon") } }), "## Recon");
  assert.equal(blockToLine({ type: "bulleted_list_item", bulleted_list_item: { rich_text: rt("Tall") } }), "- Tall");
  assert.equal(blockToLine({ type: "image", image: {} }), null);
});

test("pageText follows pagination and nested toggles, and respects the budget", async () => {
  const m = mockFetch((url) => {
    if (url.includes("/blocks/page/children") && !url.includes("start_cursor"))
      return jsonRes({
        results: [para("First"), { object: "block", id: "tog", type: "toggle", has_children: true, toggle: { rich_text: rt("Secret toggle") } }],
        has_more: true,
        next_cursor: "c2",
      });
    if (url.includes("/blocks/page/children")) return jsonRes({ results: [para("Last")], has_more: false });
    if (url.includes("/blocks/tog/children")) return jsonRes({ results: [para("Inside")], has_more: false });
  });
  restore = m.restore;
  const heads: any[] = [];
  const text = await pageText("t", new Budget(10), "page", 0, heads);
  assert.equal(text, "First\nSecret toggle\nInside\nLast");
  assert.deepEqual(heads.map((b) => b.text), ["First", "Secret toggle", "Inside", "Last"]);
  assert.equal(m.calls[0].init.headers && (m.calls[0].init.headers as any)["Notion-Version"], "2025-09-03");

  await assert.rejects(pageText("t", new Budget(1), "page"), OutOfBudget);
});

test("buildContext orders sessions and labels items for citations", () => {
  const ctx = buildContext(
    [toRow(journalPage("b", "Second", 2, "x")), toRow(journalPage("a", "First", 1, "x"))],
    [toRow(wikiPage("w-1", "Ireena", "NPC", "Vallaki", "x"))],
  );
  assert.equal(ctx.sessions.split("\n")[0], "- Session 1: First (2026-12-04)");
  assert.match(ctx.roster, /- Ireena \(NPC; Vallaki\)/);
  assert.equal(ctx.labels[itemKey("journal", "a")], "Session 1: First");
  assert.equal(ctx.labels[itemKey("wiki", "w-1")], "Wiki: Ireena");
  assert.match(documentText("journal", toRow(journalPage("a", "First", 1, "x")), "Body"), /^# Session 1: First\nDate: 2026-12-04\nArea: Wizard of Wines Winery\n\nBody$/);
});

function notionWorld(journals: any[], wiki: any[], bodies: Record<string, string>) {
  return mockFetch((url) => {
    if (url.endsWith("/data_sources/journals-ds/query")) return jsonRes({ results: journals, has_more: false });
    if (url.endsWith("/data_sources/wiki-ds/query")) return jsonRes({ results: wiki, has_more: false });
    const m = url.match(/\/blocks\/([^/]+)\/children/);
    if (m) return jsonRes({ results: [para(bodies[m[1]] ?? "")], has_more: false });
  });
}

test("sync indexes in batches, re-indexes edits and removes deleted pages", async () => {
  const kv = new FakeKV();
  const search = new FakeSearch();
  const env: any = { LORE: kv, SEARCH_COS2: search, NOTION_TOKEN: "t", MAX_PAGES_PER_SYNC: "2" };
  const journals = [journalPage("j1", "One", 1, "e1"), journalPage("j2", "Two", 2, "e1")];
  const wiki = [wikiPage("w1", "Ireena", "NPC", "Vallaki", "e1")];
  const bodies = { j1: "Session one text", j2: "Session two text", w1: "What the party knows" };

  let m = notionWorld(journals, wiki, bodies);
  restore = m.restore;
  let r = await syncCampaign(env, campaign);
  assert.deepEqual([r.indexed, r.remaining], [2, 1]);
  r = await syncCampaign(env, campaign);
  assert.deepEqual([r.indexed, r.remaining], [1, 0]);
  assert.equal(search.items_.size, 3);
  const writesAfterLoad = kv.writes;

  // Nothing changed: no work, no KV writes.
  r = await syncCampaign(env, campaign);
  assert.deepEqual([r.indexed, r.removed], [0, 0]);
  assert.equal(kv.writes, writesAfterLoad);

  // j2 edited, w1 deleted.
  m.restore();
  m = notionWorld([journals[0], journalPage("j2", "Two", 2, "e2")], [], { ...bodies, j2: "Updated text" });
  restore = m.restore;
  r = await syncCampaign(env, campaign);
  assert.deepEqual([r.indexed, r.removed], [1, 1]);
  assert.equal(search.items_.size, 2);
  assert.equal(search.deleted.length, 2);
  const texts = [...search.items_.values()].map((i) => i.text).join("\n");
  assert.match(texts, /Updated text/);
  assert.doesNotMatch(texts, /Session two text/);
  const ctx = JSON.parse(kv.store.get("context:cos2")!);
  assert.equal(ctx.roster, "");
});

test("sync pauses cleanly at the request cap and resumes", async () => {
  const kv = new FakeKV();
  const search = new FakeSearch();
  const env: any = { LORE: kv, SEARCH_COS2: search, NOTION_TOKEN: "t", MAX_PAGES_PER_SYNC: "100" };
  const journals = Array.from({ length: 60 }, (_, i) => journalPage(`j${i}`, `S${i}`, i, "e1"));
  const m = notionWorld(journals, [], {});
  restore = m.restore;
  const r = await syncCampaign(env, campaign);
  assert.ok(m.calls.length <= 45, `made ${m.calls.length} Notion calls`);
  assert.ok(r.note?.includes("paused"));
  assert.ok(r.indexed > 0 && r.remaining > 0);
  const r2 = await syncCampaign(env, campaign);
  assert.ok(r2.indexed > 0);
});

test("the every-minute schedule skips caught-up campaigns except every 5th minute", async () => {
  const worker = (await import("../src/index")).default;
  const { CAMPAIGNS } = await import("../src/config");
  const kv = new FakeKV();
  kv.store.set("commands-version", "3");
  kv.store.set("branding-version", "999");
  for (const c of CAMPAIGNS) kv.store.set(`state:${c.id}`, JSON.stringify({ total: 1, pages: { p1: { edited: "e", v: 2 } } }));
  let notionCalls = 0;
  const m = mockFetch((url) => {
    if (url.startsWith("https://api.notion.com/")) {
      notionCalls++;
      return jsonRes({ results: [], has_more: false });
    }
  });
  restore = m.restore;
  const env: any = { LORE: kv, NOTION_TOKEN: "t", ...Object.fromEntries(CAMPAIGNS.map((c) => [c.searchBinding, new FakeSearch()])) };
  const run = async (minute: number) => {
    const pending: Promise<unknown>[] = [];
    await worker.scheduled({ scheduledTime: Date.UTC(2026, 11, 11, 18, minute), cron: "* * * * *" } as any, env, { waitUntil: (p: Promise<unknown>) => pending.push(p) } as any);
    await Promise.all(pending);
  };
  await run(1);
  assert.equal(notionCalls, 0);
  await run(5);
  assert.ok(notionCalls > 0);
});

test("one run shares a request budget: campaigns still loading go first, in turns", async () => {
  const worker = (await import("../src/index")).default;
  const { CAMPAIGNS } = await import("../src/config");
  const kv = new FakeKV();
  kv.store.set("commands-version", "3");
  kv.store.set("branding-version", "999");
  // cos2 is caught up; the others have never loaded.
  kv.store.set(`state:cos2`, JSON.stringify({ total: 1, pages: { p1: { edited: "e", v: 2 } } }));
  const queried: string[] = [];
  const m = mockFetch((url, init) => {
    if (url.includes("/data_sources/")) {
      queried.push(url.split("/data_sources/")[1].split("/")[0]);
      return jsonRes({ results: [], has_more: false });
    }
  });
  restore = m.restore;
  const env: any = { LORE: kv, NOTION_TOKEN: "t", ...Object.fromEntries(CAMPAIGNS.map((c) => [c.searchBinding, new FakeSearch()])) };
  const pending: Promise<unknown>[] = [];
  await worker.scheduled({ scheduledTime: Date.UTC(2026, 11, 11, 18, 1), cron: "* * * * *" } as any, env, { waitUntil: (p: Promise<unknown>) => pending.push(p) } as any);
  await Promise.all(pending);
  const cos2 = CAMPAIGNS.find((c) => c.id === "cos2")!;
  assert.ok(!queried.includes(cos2.journalsDataSource), "caught-up campaign waits for the 5th minute");
  const others = CAMPAIGNS.filter((c) => c.id !== "cos2").map((c) => c.journalsDataSource);
  assert.ok(others.some((id) => queried.includes(id)), "a loading campaign syncs");
});
