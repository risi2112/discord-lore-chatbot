import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import worker from "../src/index";
import { cleanMessage, d6Card, loadD6s, rosterText, triviaTick } from "../src/trivia";
import { FakeKV, jsonRes, mockFetch } from "./helpers";
import { signed } from "./sign";

let restore: (() => void) | undefined;
afterEach(() => restore?.());

const QUEUE = "queue-ds";
const PAGE = "abc123";
const TEST_CHANNEL = "1580995218399039599";

function queuePage(start = "2026-12-17T19:30:00.000-05:00", answer = "C") {
  return {
    object: "page",
    id: PAGE,
    properties: {
      Name: { type: "title", title: [{ plain_text: "CoS2 – Thu Dec 17" }] },
      Table: { type: "select", select: { name: "CoS2" } },
      "Game start": { type: "date", date: { start } },
      Answer: { type: "select", select: answer ? { name: answer } : null },
      Status: { type: "select", select: { name: "Approved" } },
    },
  };
}

const DRAFT = `Game night Thursday! Your party just reached **Vallaki**…

Which of these is **NOT** something you did?
A. One
B. Two
C. Three
D. Four
DM your answer to win 1d6! 🎲
***
Lmk who's playing ❤️`;

function env(kv = new FakeKV()) {
  return { LORE: kv, NOTION_TOKEN: "nt", DISCORD_BOT_TOKEN: "bt", DISCORD_APPLICATION_ID: "app", TRIVIA_DATA_SOURCE: QUEUE } as any;
}

// Fakes Notion and Discord for a full run, recording what was sent.
function world(opts: { approved?: any[] } = {}) {
  const sent: { url: string; method: string; body: any }[] = [];
  let approved = opts.approved ?? [queuePage()];
  let n = 0;
  const m = mockFetch((url, init) => {
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    sent.push({ url, method: String(init.method), body });
    if (url.endsWith(`/data_sources/${QUEUE}/query`)) return jsonRes({ results: approved });
    if (url.includes(`/blocks/${PAGE}/children`)) return jsonRes({ results: [{ type: "code", code: { rich_text: [{ plain_text: DRAFT }] } }] });
    if (url.endsWith(`/pages/${PAGE}`)) {
      approved = [];
      return jsonRes({});
    }
    if (url.endsWith(`/channels/${TEST_CHANNEL}/messages`)) return jsonRes({ id: "msg1" });
    if (url.endsWith(`/channels/${TEST_CHANNEL}`)) return jsonRes({ id: TEST_CHANNEL, guild_id: "g1" });
    if (url.endsWith(`/messages/msg1/threads`)) return jsonRes({ id: "thread1" });
    if (url.includes("/channels/thread1/messages")) return jsonRes({ id: `t${++n}` });
    if (url.includes("/messages/msg1") && init.method === "PATCH") return jsonRes({ id: "msg1" });
    if (url.includes("/data_sources/99447c77")) {
      return jsonRes({ results: [{ id: "char-june", properties: { Discord: { type: "rich_text", rich_text: [{ plain_text: "junebug, June" }] } } }] });
    }
    if (url.includes("/blocks/char-june/children")) return jsonRes({ results: [{ id: "h1" }, { id: "todo1" }] });
    if (url.includes("/blocks/todo1")) return jsonRes({});
  });
  restore = m.restore;
  return sent;
}

async function click(e: any, customId: string, user = { id: "u1", global_name: "June", username: "junebug" }) {
  const { req, pub } = await signed({ type: 3, token: "tok", channel_id: TEST_CHANNEL, member: { user }, data: { custom_id: customId } });
  const pending: Promise<unknown>[] = [];
  const res = await worker.fetch(req, { ...e, DISCORD_PUBLIC_KEY: pub }, { waitUntil: (p: Promise<unknown>) => pending.push(p) } as any);
  await Promise.all(pending);
  return (await res.json()) as any;
}

const BEFORE = Date.parse("2026-12-14T12:00:00-05:00");

test("cleanMessage drops the paste-era lines and adds the tap line", () => {
  const out = cleanMessage(DRAFT);
  assert.doesNotMatch(out, /Lmk|DM your answer|\*\*\*$/);
  assert.match(out, /D\. Four\n\nTap your answer below to win \*\*1d6\*\*!/);
});

test("an approved draft is posted with buttons and a thread, and never shows the answer", async () => {
  const sent = world();
  const e = env();
  await triviaTick(e, BEFORE);
  const post = sent.find((s) => s.url.endsWith(`/channels/${TEST_CHANNEL}/messages`))!;
  assert.ok(post);
  assert.match(post.body.content, /Which of these/);
  assert.match(post.body.content, /\*\*Playing:\*\* nobody yet/);
  assert.doesNotMatch(JSON.stringify(post.body), /"answer"|correct/i);
  assert.equal(post.body.components[0].components.length, 4);
  assert.ok(sent.some((s) => s.url.endsWith("/messages/msg1/threads") && s.body.name === "Thursday game night"));
  const status = sent.find((s) => s.url.endsWith(`/pages/${PAGE}`))!;
  assert.equal(status.body.properties.Status.select.name, "Posted");
  assert.equal(status.body.properties["Posted message"].url, `https://discord.com/channels/1083077056960679987/${TEST_CHANNEL}/msg1`); // the table's server, from config
  // A second run doesn't post again.
  const before = sent.length;
  await triviaTick(e, BEFORE + 60_000);
  assert.ok(!sent.slice(before).some((s) => s.url.endsWith(`/channels/${TEST_CHANNEL}/messages`)));
});

test("a draft without an answer letter or time is sent back, not posted", async () => {
  const sent = world({ approved: [queuePage("2026-12-17", "")] });
  await triviaTick(env(), BEFORE);
  assert.ok(!sent.some((s) => s.url.includes("discord.com")));
  const status = sent.find((s) => s.url.endsWith(`/pages/${PAGE}`))!;
  assert.equal(status.body.properties.Status.select.name, "Failed");
});

test("a table without a channel is marked Not live", async () => {
  const page = queuePage();
  page.properties.Table.select.name = "AWA";
  const sent = world({ approved: [page] });
  await triviaTick(env(), BEFORE);
  assert.equal(sent.find((s) => s.url.endsWith(`/pages/${PAGE}`))!.body.properties.Status.select.name, "Not live");
});

test("right answer: private d6 card, quiet thread note, checkbox on the character page", async () => {
  const sent = world();
  const e = env();
  await triviaTick(e, BEFORE);
  const res = await click(e, `tv:a:${PAGE}:C`);
  assert.equal(res.type, 4);
  assert.equal(res.data.flags, 64);
  assert.match(res.data.content, /Correct!/);
  assert.match(res.data.components[0].components[0].label, /Mark as used: Thu Dec 17/);
  const note = sent.find((s) => s.url.includes("/channels/thread1/messages"))!;
  assert.equal(note.body.content, "<@u1> earned a d6 🎲");
  assert.deepEqual(note.body.allowed_mentions, { parse: [] });
  const todo = sent.find((s) => s.url.includes("/blocks/char-june/children") && s.method === "PATCH")!;
  assert.equal(todo.body.children[1].to_do.rich_text[0].text.content, "Trivia d6 (Thu Dec 17)");
  assert.equal((await loadD6s(e, "cos2", "u1"))[0].blockId, "todo1");

  // First tap is final.
  const again = await click(e, `tv:a:${PAGE}:A`);
  assert.match(again.data.content, /already answered/);
});

test("wrong answer says so without revealing the right one", async () => {
  world();
  const e = env();
  await triviaTick(e, BEFORE);
  const res = await click(e, `tv:a:${PAGE}:B`);
  assert.equal(res.data.content, "Not this time. Better luck next week!");
  assert.deepEqual(await loadD6s(e, "cos2", "u1"), []);
});

test("Mark as used ticks the checkbox, and Undo unticks it", async () => {
  const sent = world();
  const e = env();
  await triviaTick(e, BEFORE);
  await click(e, `tv:a:${PAGE}:C`);
  const used = await click(e, `tv:u:cos2:${PAGE}`);
  assert.equal(used.type, 7);
  assert.equal(used.data.flags, undefined);
  assert.match(used.data.content, /used/);
  assert.match(used.data.components[0].components[0].label, /Undo/);
  assert.deepEqual(sent.filter((s) => s.url.endsWith("/blocks/todo1")).map((s) => s.body.to_do.checked), [true]);
  await click(e, `tv:u:cos2:${PAGE}`);
  assert.deepEqual(sent.filter((s) => s.url.endsWith("/blocks/todo1")).map((s) => s.body.to_do.checked), [true, false]);
  const card = await click(e, `tv:d:cos2`);
  assert.match(card.data.content, /1d6\*\* from Thu Dec 17/);
});

test("attendance updates the post; 30 minutes before, answers close and only players who are in get pinged", async () => {
  const sent = world();
  const e = env();
  await triviaTick(e, BEFORE);
  const r1 = await click(e, `tv:r:${PAGE}:in`);
  assert.equal(r1.type, 7);
  assert.match(r1.data.content, /\*\*Playing:\*\* June/);
  await click(e, `tv:r:${PAGE}:out`, { id: "u2", global_name: "Marco", username: "marco" });
  const r3 = await click(e, `tv:r:${PAGE}:out`, { id: "u3", global_name: "Dee_", username: "dee" });
  assert.match(r3.data.content, /\*\*Can't make it:\*\* Dee\\_, Marco/);
  assert.deepEqual(
    r3.data.components[1].components.map((b: any) => `${b.emoji.name} ${b.label}`),
    ["💻 I'm in", "❌ Can't make it", "🎲 My d6"],
  );
  const old = await click(e, `tv:r:${PAGE}:maybe`, { id: "u4", global_name: "Vi", username: "vi" });
  assert.match(old.data.content, /button was removed/);

  const gameTime = Date.parse("2026-12-17T19:30:00-05:00");
  await triviaTick(e, gameTime - 31 * 60_000);
  assert.ok(!sent.some((s) => /game starts/.test(s.body?.content ?? "")));
  await triviaTick(e, gameTime - 29 * 60_000);
  const ping = sent.find((s) => /game starts/.test(s.body?.content ?? ""))!;
  assert.equal(ping.body.content, "<@u1> game starts in 30 minutes! 🎲");
  assert.deepEqual(ping.body.allowed_mentions, { users: ["u1"] });
  assert.match(sent.filter((s) => s.method === "PATCH" && s.url.includes("/messages/msg1")).pop()!.body.content, /Answers are closed/);
  // Only once.
  const pings = sent.length;
  await triviaTick(e, gameTime - 20 * 60_000);
  assert.ok(!sent.slice(pings).some((s) => /game starts/.test(s.body?.content ?? "")));
});

test("rosterText and d6Card basics", () => {
  assert.equal(rosterText({}, false), "**Playing:** nobody yet");
  assert.match(d6Card("cos2", []).content, /don't have any d6s/);
});

test("d6s won before the bot are handed out once, reusing the checkboxes already on the page", async () => {
  const patches: any[] = [];
  const m = mockFetch((url, init) => {
    if (url.includes("/data_sources/d3e47c77")) {
      return jsonRes({ results: [{ id: "char-wray", properties: { Discord: { type: "rich_text", rich_text: [{ plain_text: "TheZ, The Z, thez76" }] } } }] });
    }
    if (url.includes("/blocks/char-wray/children") && init.method === "GET") {
      return jsonRes({
        results: [
          { id: "h", type: "heading_3", heading_3: { rich_text: [{ plain_text: "Trivia d6s" }] } },
          { id: "nov17", type: "to_do", to_do: { rich_text: [{ plain_text: "Trivia d6 (Tue Nov 17)" }] } },
          { id: "dec1", type: "to_do", to_do: { rich_text: [{ plain_text: "Trivia d6 (Tue Dec 1)" }] } },
        ],
      });
    }
    if (init.method === "PATCH") {
      patches.push(url);
      return jsonRes({ results: [] });
    }
  });
  restore = m.restore;
  const e = env();
  const thez = { id: "z1", global_name: "The Z", username: "thez76" };
  const card = await click(e, "tv:d:toa2", thez);
  assert.match(card.data.content, /1d6\*\* from Tue Nov 17\n🎲 \*\*1d6\*\* from Tue Dec 1/);
  const d6s = await loadD6s(e, "toa2", "z1");
  assert.deepEqual(d6s.map((d) => d.blockId), ["nov17", "dec1"]);
  assert.deepEqual(patches, [], "no new checkboxes added");
  // Only once.
  await click(e, "tv:d:toa2", thez);
  assert.equal((await loadD6s(e, "toa2", "z1")).length, 2);
  // Someone else at the table gets nothing.
  const other = await click(e, "tv:d:toa2", { id: "u9", global_name: "Bear", username: "bearman" });
  assert.match(other.data.content, /don't have any d6s/);
});

test("a post with an older button layout is redrawn once, without anyone tapping", async () => {
  const sent = world();
  const e = env();
  await triviaTick(e, BEFORE);
  const key = `trivia:game:${PAGE}`;
  const g = (await e.LORE.get(key, "json")) as any;
  delete g.layout;
  await e.LORE.put(key, JSON.stringify(g));
  const edits = () => sent.filter((s) => s.method === "PATCH" && s.url.includes("/messages/msg1"));
  const before = edits().length;
  await triviaTick(e, BEFORE + 60_000);
  assert.equal(edits().length, before + 1);
  assert.equal(edits().pop()!.body.components[1].components.length, 3);
  await triviaTick(e, BEFORE + 120_000);
  assert.equal(edits().length, before + 1);
});
