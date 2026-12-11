import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { CAMPAIGNS } from "../src/config";
import worker from "../src/index";
import { questionKey } from "../src/recent";
import { FakeKV, FakeSearch, jsonRes, mockFetch } from "./helpers";
import { signed } from "./sign";

let restore: (() => void) | undefined;
afterEach(() => restore?.());
const c = CAMPAIGNS[0];

function ctxStub() {
  const pending: Promise<unknown>[] = [];
  return { ctx: { waitUntil: (p: Promise<unknown>) => pending.push(p) } as any, pending };
}

function baseEnv(answerText = "Ireena Kolyana is Ismark's sister.") {
  const kv = new FakeKV();
  kv.store.set("context:cos2", JSON.stringify({ roster: "", sessions: "", labels: {}, people: [{ name: "Ireena Kolyana", pageId: "p-ireena" }] }));
  kv.store.set("state:cos2", JSON.stringify({ total: 1, pages: { a: { edited: "2026-12-01", v: 2 } } }));
  let calls = 0;
  const env: any = {
    LORE: kv,
    SEARCH_COS2: new FakeSearch(),
    AI: { run: async () => (calls++, { response: `TITLE: x\n${answerText}\nSOURCES: none` }) },
    DISCORD_APPLICATION_ID: "app",
    DISCORD_BOT_TOKEN: "bt",
  };
  return { env, kv, calls: () => calls };
}

function discordMock() {
  let n = 0;
  const posts: any[] = [];
  const m = mockFetch((url, init) => {
    if (url === "https://discord.com/api/v10/channels/123/messages" && init.method === "POST") {
      posts.push(JSON.parse(String(init.body)));
      return jsonRes({ id: `m${++n}` });
    }
    if (url.endsWith("/messages/@original")) return new Response(null, { status: 204 });
    if (url.startsWith("https://api.notion.com/")) return jsonRes({ results: [] });
  });
  restore = m.restore;
  return posts;
}

async function ask(env: any, question: string, extra: any = {}) {
  const { req, pub } = await signed({
    type: 2,
    token: "tok",
    guild_id: "g1",
    channel_id: "123",
    member: { user: { id: "7", global_name: "June" } },
    data: { name: "q", options: [{ name: "question", value: question }] },
    ...extra,
  });
  const { ctx, pending } = ctxStub();
  const res = await worker.fetch(req, { ...env, DISCORD_PUBLIC_KEY: pub }, ctx);
  await Promise.all(pending);
  return (await res.json()) as any;
}

test("questionKey treats small wording differences as the same question", () => {
  assert.equal(questionKey("Who's Ireena??"), questionKey("who is ireena"));
  assert.notEqual(questionKey("Who is Ireena?"), questionKey("Where is Ireena?"));
});

test("a repeat question gets a private link to the earlier answer", async () => {
  c.channelIds.push("123");
  try {
    const { env, calls } = baseEnv();
    const posts = discordMock();
    await ask(env, "Who is Ireena?");
    assert.equal(posts.length, 1);
    const again = await ask(env, "who's ireena kolyana");
    assert.equal(again.type, 4);
    assert.equal(again.data.flags, 64);
    assert.match(again.data.content, /asked earlier today/);
    assert.match(again.data.content, /https:\/\/discord\.com\/channels\/g1\/123\/m1/);
    // The answer card itself comes along, with a Follow up button for the same conversation.
    assert.match(again.data.embeds[0].description, /Ismark's sister/);
    assert.equal(again.data.components[0].components[0].custom_id, posts[0].components[0].components[0].custom_id);
    assert.equal(posts.length, 1, "no second card");
    assert.equal(calls(), 1, "no second model call");
  } finally {
    c.channelIds.pop();
  }
});

test("a changed journal means a fresh answer, not a pointer", async () => {
  c.channelIds.push("123");
  try {
    const { env, kv } = baseEnv();
    const posts = discordMock();
    await ask(env, "Who is Ireena?");
    kv.store.set("state:cos2", JSON.stringify({ total: 1, pages: { a: { edited: "2026-12-11", v: 2 } } }));
    await ask(env, "Who is Ireena?");
    assert.equal(posts.length, 2);
  } finally {
    c.channelIds.pop();
  }
});

test("threads stop at 5 follow-up answers", async () => {
  c.channelIds.push("123");
  try {
    const { env, kv } = baseEnv("Answer.");
    kv.store.set("thread:t1", "conv1");
    kv.store.set("conv:conv1", JSON.stringify({ campaign: "cos2", title: "Q", threadId: "t1", turns: [], threadAnswers: 4 }));
    let sent: any;
    const m = mockFetch((url, init) => {
      if (url === "https://discord.com/api/v10/channels/t1/messages" && init.method === "POST") {
        sent = JSON.parse(String(init.body));
        return jsonRes({ id: "x" });
      }
      if (url.endsWith("/messages/@original")) return new Response(null, { status: 204 });
    });
    restore = m.restore;
    const inThread = { channel_id: "t1", channel: { id: "t1", parent_id: "123", type: 11 } };
    await ask(env, "One more?", inThread);
    // The 5th answer has no Follow up button and says the thread is full.
    assert.deepEqual(sent.components, []);
    assert.match(sent.embeds[0].footer.text, /5 follow-ups/);
    // A 6th question is turned away privately.
    const sixth = await ask(env, "And another?", inThread);
    assert.equal(sixth.data.flags, 64);
    assert.match(sixth.data.content, /5 follow-ups/);
    // The button on an older card says the same.
    const { req, pub } = await signed({ type: 3, token: "tok", channel_id: "t1", data: { custom_id: "followup:conv1" } });
    const btn: any = await (await worker.fetch(req, { ...env, DISCORD_PUBLIC_KEY: pub }, ctxStub().ctx)).json();
    assert.equal(btn.type, 4);
    assert.match(btn.data.content, /5 follow-ups/);
  } finally {
    c.channelIds.pop();
  }
});

test("an earlier answer saved without its card gets a fresh answer instead of an empty pointer", async () => {
  c.channelIds.push("123");
  try {
    const { env, kv } = baseEnv();
    const posts = discordMock();
    kv.store.set(
      "recent:123",
      JSON.stringify([{ key: "who is ireena", messageId: "old", channelId: "123", convId: "c0", at: Date.now(), stamp: "1:2026-12-01" }]),
    );
    const res = await ask(env, "Who is Ireena?");
    assert.match(res.data.content, /Checking the journal/);
    assert.equal(posts.length, 1);
  } finally {
    c.channelIds.pop();
  }
});
