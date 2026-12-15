import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { listRecaps } from "../src/recaps";
import { recapPageId, triviaTick } from "../src/trivia";
import { FakeKV, jsonRes, mockFetch, rt } from "./helpers";

let restore: (() => void) | undefined;
afterEach(() => restore?.());

const QUEUE = "queue-ds";
const ROW = "a".repeat(32);
const RECAP = "43547c77cb6b80cfb885f22bc6833323";
const AWA = "1fe47c77-cb6b-819e-9e7f-000b368c31a5";

const queueRow = (over: Record<string, any> = {}) => ({
  id: ROW,
  properties: {
    Name: { type: "title", title: rt("AWA – Session 40 TL;DR") },
    Table: { type: "select", select: { name: "AWA" } },
    Status: { type: "select", select: { name: "Approved" } },
    Recap: { type: "url", url: `https://app.notion.com/p/Into-the-Web-${RECAP}?pvs=4` },
    ...over,
  },
});
const block = (type: string, text: string) => ({ id: "b", type, has_children: false, [type]: { rich_text: rt(text) } });

function world(opts: { row?: any; parent?: any; created?: string; blocks?: any[]; discordOk?: boolean } = {}) {
  const status: any[] = [];
  const sent: { channel: string; body: any }[] = [];
  const m = mockFetch((url, init) => {
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    if (url.endsWith(`/data_sources/${QUEUE}/query`)) return jsonRes({ results: [opts.row ?? queueRow()] });
    if (url.endsWith(`/data_sources/${AWA}`)) return jsonRes({ properties: {} });
    if (url.endsWith(`/pages/${ROW}`)) return status.push(body.properties), jsonRes({});
    if (url.endsWith(`/pages/${RECAP}`))
      return jsonRes({
        id: RECAP,
        created_time: opts.created ?? new Date().toISOString(),
        parent: opts.parent ?? { type: "data_source_id", data_source_id: AWA },
        properties: { Page: { type: "title", title: rt("Into the Web") }, Session: { type: "number", number: 40 } },
      });
    if (url.includes(`/blocks/${RECAP}/children`))
      return jsonRes({ results: opts.blocks ?? [block("heading_2", "TL;DR"), block("paragraph", "They climbed."), block("paragraph", "Spiders."), block("heading_2", "Session Details")] });
    if (url.includes("discord.com")) {
      if (opts.discordOk === false) return jsonRes({ message: "Missing Access" }, 403);
      return sent.push({ channel: url.split("/channels/")[1].split("/")[0], body }), jsonRes({ id: "msg1" });
    }
  });
  restore = m.restore;
  return { status, sent };
}
async function env() {
  const e: any = { LORE: new FakeKV(), NOTION_TOKEN: "n", DISCORD_BOT_TOKEN: "b", TRIVIA_DATA_SOURCE: QUEUE };
  return e;
}

test("recapPageId reads the id from any Notion link shape", () => {
  const p = (url: string) => recapPageId({ properties: { Recap: { url } } });
  assert.equal(p(`https://www.notion.so/${RECAP}`), RECAP);
  assert.equal(p(`https://app.notion.com/p/Title-${RECAP}?pvs=4`), RECAP);
  assert.equal(p("https://www.notion.so/43547c77-cb6b-80cf-b885-f22bc6833323"), RECAP);
  assert.equal(p("https://example.com/x"), undefined);
});

test("an approved recap row posts the page's current TL;DR once", async () => {
  const e = await env();
  const w = world();
  await triviaTick(e);
  assert.equal(w.sent.length, 1);
  assert.equal(w.sent[0].body.embeds[0].title, "TL;DR · Session 40: Into the Web");
  assert.match(w.sent[0].body.embeds[0].description, /They climbed\.\n\nSpiders\./);
  assert.equal(w.status[0].Status.select.name, "Posted");
  assert.match(w.status[0]["Posted message"].url, /\/msg1$/);
  assert.equal((await listRecaps(e))[0].posts.length, 1);
  await triviaTick(e); // the status update hadn't landed yet
  assert.equal(w.sent.length, 1);
  assert.equal(w.status[1].Status.select.name, "Posted");
});

test("a TL;DR already posted from the dashboard isn't posted again", async () => {
  const e = await env();
  const w = world();
  await e.LORE.put(`recap:awa:${RECAP}`, JSON.stringify({ campaign: "awa", pageId: RECAP, title: "Into the Web", session: 40, tldr: "They climbed.\n\nSpiders.", url: `https://www.notion.so/${RECAP}`, seenAt: 1, posts: [{ channelId: "9", messageId: "old", guildId: "8", at: 1, test: false }] }));
  await triviaTick(e);
  assert.equal(w.sent.length, 0);
  assert.equal(w.status[0]["Posted message"].url, "https://discord.com/channels/8/9/old");
});

test("another table's recap, a missing TL;DR and a Discord refusal fail with a reason", async () => {
  let w = world({ parent: { type: "data_source_id", data_source_id: "other" } });
  await triviaTick(await env());
  assert.equal(w.sent.length, 0);
  assert.match(w.status[0]["Bot note"].rich_text[0].text.content, /isn't in .*journals/);
  restore!();
  w = world({ blocks: [block("paragraph", "Just a scene.")] });
  await triviaTick(await env());
  assert.match(w.status[0]["Bot note"].rich_text[0].text.content, /no TL;DR section/);
  restore!();
  w = world({ discordOk: false });
  await triviaTick(await env());
  assert.equal(w.status[0].Status.select.name, "Failed");
});

test("a brand-new page whose database isn't known yet waits instead of failing", async () => {
  const e = await env();
  const parent = { type: "page_id", page_id: "wiki" };
  const w = world({ parent });
  await triviaTick(e);
  assert.equal(w.status.length + w.sent.length, 0);
  await e.LORE.put("state:awa", JSON.stringify({ pages: { "43547c77-cb6b-80cf-b885-f22bc6833323": {} } }));
  await triviaTick(e);
  assert.equal(w.sent.length, 1);
});
