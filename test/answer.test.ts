import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { answer, buildUserMessage, extractText } from "../src/answer";
import { CAMPAIGNS } from "../src/config";
import worker from "../src/index";
import { FakeKV, FakeSearch, jsonRes, mockFetch } from "./helpers";

let restore: (() => void) | undefined;
afterEach(() => restore?.());

const c = CAMPAIGNS[0];

function makeEnv(aiRun: (model: string, input: any) => Promise<unknown>) {
  const kv = new FakeKV();
  kv.store.set(
    "context:cos2",
    JSON.stringify({ roster: "- Davian (NPC; Wizard of Wines)", sessions: "- Session 20: Just a Druid", labels: { "journal-abc.md": "Session 20: Just a Druid" } }),
  );
  const search = new FakeSearch();
  search.searchResult = { chunks: [{ text: "Vergil found Davian's delivery log.", item: { key: "journal-abc.md" } }] };
  return { env: { LORE: kv, SEARCH_COS2: search, AI: { run: aiRun }, ANTHROPIC_API_KEY: "k" } as any, search };
}

test("extractText handles the shapes Workers AI may return", () => {
  assert.equal(extractText({ response: "a" }), "a");
  assert.equal(extractText({ choices: [{ message: { content: "b" } }] }), "b");
  assert.equal(extractText({ output: [{ type: "reasoning", content: [{ text: "hmm" }] }, { type: "message", content: [{ type: "output_text", text: "c" }] }] }), "c");
  assert.equal(extractText(null), "");
});

test("prompt carries the index, cited excerpts and the question", async () => {
  let seen: any;
  const { env, search } = makeEnv(async (_m, input) => {
    seen = input;
    return { response: "It was in Davian's room (Session 20: Just a Druid)." };
  });
  const out = await answer(env, c, "Where was the delivery log?");
  assert.match(out, /Davian's room/);
  assert.equal(search.lastSearch.query, "Where was the delivery log?");
  const user = seen.messages[1].content as string;
  assert.match(user, /\[Session 20: Just a Druid\]\nVergil found/);
  assert.match(user, /- Davian \(NPC; Wizard of Wines\)/);
  assert.match(seen.messages[0].content, /ONLY the campaign notes/);
});

test("falls back to Claude when the free model fails", async () => {
  const { env } = makeEnv(async () => {
    throw new Error("daily allowance used up");
  });
  const m = mockFetch((url, init) => {
    if (url === "https://api.anthropic.com/v1/messages") {
      const body = JSON.parse(String(init.body));
      assert.equal(body.model, "claude-haiku-5-5");
      return jsonRes({ content: [{ type: "text", text: "From Claude." }] });
    }
  });
  restore = m.restore;
  assert.equal(await answer(env, c, "Who is Davian?"), "From Claude.");
});

test("buildUserMessage copes with an empty index", () => {
  assert.match(buildUserMessage("q", null, ""), /\(none indexed yet\)/);
});

// --- Discord endpoint, end to end ---

async function signed(body: unknown) {
  const kp = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const pub = Buffer.from(await crypto.subtle.exportKey("raw", kp.publicKey)).toString("hex");
  const ts = String(Math.floor(Date.now() / 1000));
  const text = JSON.stringify(body);
  const sig = Buffer.from(await crypto.subtle.sign("Ed25519", kp.privateKey, new TextEncoder().encode(ts + text))).toString("hex");
  const req = new Request("https://bot.example/", {
    method: "POST",
    headers: { "x-signature-ed25519": sig, "x-signature-timestamp": ts },
    body: text,
  });
  return { req, pub };
}

function ctxStub() {
  const pending: Promise<unknown>[] = [];
  return { ctx: { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {} } as any, pending };
}

test("rejects unsigned requests and answers Discord's PING", async () => {
  const bad = await worker.fetch(new Request("https://bot.example/", { method: "POST", body: "{}" }), { DISCORD_PUBLIC_KEY: "00" } as any, ctxStub().ctx);
  assert.equal(bad.status, 401);
  const { req, pub } = await signed({ type: 1 });
  const res = await worker.fetch(req, { DISCORD_PUBLIC_KEY: pub } as any, ctxStub().ctx);
  assert.deepEqual(await res.json(), { type: 1 });
});

test("/ask in an unlinked channel tells you the channel ID privately", async () => {
  const { req, pub } = await signed({ type: 2, token: "tok", channel_id: "999", data: { name: "ask", options: [{ name: "question", value: "hi" }] } });
  const res = await worker.fetch(req, { DISCORD_PUBLIC_KEY: pub } as any, ctxStub().ctx);
  const body: any = await res.json();
  assert.equal(body.type, 4);
  assert.equal(body.data.flags, 64);
  assert.match(body.data.content, /999/);
});

test("/ask in a linked channel defers, then edits in the answer", async () => {
  c.channelIds.push("123");
  try {
    const { env } = makeEnv(async () => ({ response: "The log was on the desk (Session 20: Just a Druid)." }));
    const { req, pub } = await signed({
      type: 2,
      token: "tok",
      channel_id: "123",
      member: { user: { username: "june_player", global_name: "June" } },
      data: { name: "ask", options: [{ name: "question", value: "Where was the log?" }] },
    });
    let edited: any;
    const m = mockFetch((url, init) => {
      if (url === "https://discord.com/api/v10/webhooks/app/tok/messages/@original" && init.method === "PATCH") {
        edited = JSON.parse(String(init.body));
        return new Response(null, { status: 200 });
      }
    });
    restore = m.restore;
    const { ctx, pending } = ctxStub();
    const res = await worker.fetch(req, { ...env, DISCORD_PUBLIC_KEY: pub, DISCORD_APPLICATION_ID: "app" }, ctx);
    assert.deepEqual(await res.json(), { type: 5 });
    await Promise.all(pending);
    assert.match(edited.content, /^\*\*June asked:\*\* Where was the log\?\n\nThe log was on the desk/);
    assert.deepEqual(edited.allowed_mentions, { parse: [] });
  } finally {
    c.channelIds.pop();
  }
});

test("admin links need the key", async () => {
  const res = await worker.fetch(new Request("https://bot.example/admin/sync?key=wrong"), { ADMIN_KEY: "right", LORE: new FakeKV() } as any, ctxStub().ctx);
  assert.equal(res.status, 404);
});

test("registers /ask once on the schedule", async () => {
  const { ensureCommands } = await import("../src/index");
  const kv = new FakeKV();
  let puts = 0;
  const m = mockFetch((url, init) => {
    if (url === "https://discord.com/api/v10/applications/app/commands" && init.method === "PUT") {
      puts++;
      return new Response("[]", { status: 200 });
    }
  });
  restore = m.restore;
  const env: any = { LORE: kv, DISCORD_BOT_TOKEN: "t", DISCORD_APPLICATION_ID: "app" };
  await ensureCommands(env);
  await ensureCommands(env);
  assert.equal(puts, 1);
});
