import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { answer, buildUserMessage, extractText, matchSources, parseAnswer, pickBlock } from "../src/answer";
import { CAMPAIGNS, playerColor } from "../src/config";
import { COMMANDS } from "../src/discord";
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
    return { response: "TITLE: Delivery log\nIt was in Davian's room.\nSOURCES: Session 20: Just a Druid" };
  });
  const out = await answer(env, c, "Where was the delivery log?");
  assert.equal(out.title, "Delivery log");
  assert.match(out.body, /Davian's room/);
  assert.equal(out.sources, "Session 20: Just a Druid");
  assert.equal(out.model, "Free model");
  assert.equal(search.lastSearch.query, "Where was the delivery log?");
  const user = seen.messages[1].content as string;
  assert.match(user, /\[Session 20: Just a Druid\]\nVergil found/);
  assert.match(user, /- Davian \(NPC; Wizard of Wines\)/);
  assert.match(seen.messages[0].content, /ONLY the campaign notes/);
});

test("tries the backup free model, then Claude", async () => {
  const tried: string[] = [];
  const { env: env2 } = makeEnv(async (model) => {
    tried.push(model);
    if (tried.length === 1) throw new Error("timed out");
    return { response: "TITLE: Davian\nFrom the backup model.\nSOURCES: Wiki: Davian" };
  });
  const viaBackup = await answer(env2, c, "Who is Davian?");
  assert.equal(viaBackup.body, "From the backup model.");
  assert.equal(tried[1], "@cf/meta/llama-3.3-70b-instruct-fp8-fast");

  const { env } = makeEnv(async () => {
    throw new Error("daily allowance used up");
  });
  const m = mockFetch((url, init) => {
    if (url === "https://api.anthropic.com/v1/messages") {
      const body = JSON.parse(String(init.body));
      assert.equal(body.model, "claude-haiku-5-5");
      assert.deepEqual(body.thinking, { type: "disabled" });
      // A thinking block before the text must not be mistaken for the answer.
      return jsonRes({ content: [{ type: "thinking", thinking: "..." }, { type: "text", text: "TITLE: Davian\nFrom Claude.\nSOURCES: Wiki: Davian" }] });
    }
  });
  restore = m.restore;
  const out = await answer(env, c, "Who is Davian?");
  assert.equal(out.body, "From Claude.");
  assert.equal(out.model, "Claude");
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

test("/ask in a linked channel posts a placeholder, then the answer with a ping", async () => {
  c.channelIds.push("123");
  try {
    const { env } = makeEnv(async () => ({ response: "TITLE: Davian's delivery log\nOn the desk in Davian's room.\nSOURCES: Session 20: Just a Druid" }));
    const { req, pub } = await signed({
      type: 2,
      token: "tok",
      channel_id: "123",
      member: { user: { id: "4242", username: "june_player", global_name: "June" } },
      data: { name: "ask", options: [{ name: "question", value: "Where was the log?" }] },
    });
    let edited: any;
    let logged: any;
    let deletedPlaceholder = false;
    const m = mockFetch((url, init) => {
      if (url === "https://discord.com/api/v10/webhooks/app/tok" && init.method === "POST") {
        edited = JSON.parse(String(init.body));
        return jsonRes({ id: "m" });
      }
      if (url === "https://discord.com/api/v10/webhooks/app/tok/messages/@original" && init.method === "DELETE") {
        deletedPlaceholder = true;
        return new Response(null, { status: 204 });
      }
      if (url === "https://api.notion.com/v1/pages" && init.method === "POST") {
        logged = JSON.parse(String(init.body));
        return jsonRes({ id: "p" });
      }
    });
    restore = m.restore;
    const { ctx, pending } = ctxStub();
    const res = await worker.fetch(
      req,
      { ...env, DISCORD_PUBLIC_KEY: pub, DISCORD_APPLICATION_ID: "app", NOTION_TOKEN: "n", LOG_DATA_SOURCE: "log-ds" },
      ctx,
    );
    const first: any = await res.json();
    assert.equal(first.type, 4);
    assert.equal(first.data.content, "*Checking the journal…*");
    await Promise.all(pending);
    const card = edited.embeds[0];
    assert.equal(card.author.name, "June asked");
    assert.equal(card.title, undefined);
    assert.equal(
      card.description,
      "*Where was the log?*\n\nOn the desk in Davian's room.\n\n[Session 20: Just a Druid](https://www.notion.so/abc)",
    );
    assert.equal(card.footer, undefined);
    assert.equal(card.color, playerColor("4242"));
    assert.equal(edited.content, "<@4242>");
    assert.deepEqual(edited.allowed_mentions, { users: ["4242"] });
    assert.ok(deletedPlaceholder);
    // The card has a "Follow up" button, and the question and answer are remembered for it.
    const convId = edited.components[0].components[0].custom_id.replace("followup:", "");
    const saved = JSON.parse((env.LORE as FakeKV).store.get(`conv:${convId}`)!);
    assert.deepEqual(saved.turns, [{ q: "Where was the log?", a: "On the desk in Davian's room." }]);
    assert.equal(logged.parent.data_source_id, "log-ds");
    assert.equal(logged.properties.Question.title[0].text.content, "Where was the log?");
    assert.equal(logged.properties.Campaign.select.name, "CoS 2");
    assert.equal(logged.properties["Answered by"].select.name, "Free model");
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

test("parseAnswer reads title, bullets, sources and not-found replies", () => {
  const a = parseAnswer("TITLE: Wagon haul\n- Two barrels\n- A crowbar\nSOURCES: Session 19: Arrival at the Winery");
  assert.deepEqual([a.title, a.body, a.sources, a.found], ["Wagon haul", "- Two barrels\n- A crowbar", "Session 19: Arrival at the Winery", true]);
  const n = parseAnswer("TITLE: Not in the journal\nNothing in the journal about Baba Lysaga yet. Ask Arri.\nSOURCES: none");
  assert.equal(n.found, false);
  assert.equal(n.sources, "");
  const loose = parseAnswer("**TITLE:** Ireena\nShe's the burgomaster's daughter.\n**SOURCES:** Wiki: Ireena");
  assert.deepEqual([loose.title, loose.sources], ["Ireena", "Wiki: Ireena"]);
  assert.equal(parseAnswer("Just text, no format").body, "Just text, no format");
});

test("players keep the same card color, and there are three command names", () => {
  assert.equal(playerColor("111"), playerColor("111"));
  const colors = new Set(["1", "22", "333", "4444", "55555", "666666"].map(playerColor));
  assert.ok(colors.size >= 4);
  assert.deepEqual(COMMANDS.map((x) => x.name), ["ask", "q", "helper", "Edit game"]);
});

test("sets the bot picture and app icon once", async () => {
  const { ensureBranding } = await import("../src/index");
  const patched: string[] = [];
  const m = mockFetch((url, init) => {
    if (init.method === "PATCH" && (url.endsWith("/users/@me") || url.endsWith("/applications/@me"))) {
      const body = JSON.parse(String(init.body));
      assert.match(body.avatar ?? body.icon, /^data:image\/png;base64,/);
      patched.push(url);
      return new Response("{}", { status: 200 });
    }
  });
  restore = m.restore;
  const env: any = {
    LORE: new FakeKV(),
    DISCORD_BOT_TOKEN: "t",
    ASSETS: { fetch: async () => new Response(new Uint8Array([137, 80, 78, 71])) },
  };
  await ensureBranding(env);
  await ensureBranding(env);
  assert.equal(patched.length, 2);
});

test("sources map to pages, and links land on the paragraph that matches the answer", () => {
  const labels = {
    "journal-1111.md": "Session 17: Black Water, Blind Rage, and a Daughter Returned",
    "journal-2222.md": "Session 18: Arrival at the Winery",
    "wiki-3333.md": "Wiki: Bildrath",
  };
  const refs = matchSources("Session 17: Black Water, Blind Rage, and a Daughter Returned, Wiki: Bildrath", labels);
  assert.deepEqual(refs.map((r) => r.pageId), ["1111", "3333"]);
  assert.deepEqual(matchSources("Session 18", labels).map((r) => r.pageId), ["2222"]);
  assert.deepEqual(matchSources("", labels), []);

  const blocks = [
    { id: "b1", text: "The party rowed out onto the lake in the fog." },
    { id: "b2", text: "Vergil shoved the old man over the side of the rowboat." },
    { id: "b3", text: "June found the girl alive under a pile of nets." },
  ];
  const passage = "The party rowed out onto the lake in the fog.\nVergil shoved the old man over the side of the rowboat.";
  assert.equal(pickBlock(blocks, passage, "Who did Vergil attack? Vergil shoved the old man into the lake.")?.id, "b2");
  assert.equal(pickBlock([], passage, "x"), undefined);
});

test("with ANSWER_MODEL=claude, Claude answers first and free models back it up", async () => {
  const tried: string[] = [];
  const { env } = makeEnv(async (model) => {
    tried.push(model);
    return { response: "TITLE: Davian\nFrom the free backup.\nSOURCES: Wiki: Davian" };
  });
  env.ANSWER_MODEL = "claude";
  let claudeCalls = 0;
  const m = mockFetch((url) => {
    if (url === "https://api.anthropic.com/v1/messages") {
      claudeCalls++;
      return claudeCalls === 1
        ? jsonRes({ content: [{ type: "text", text: "TITLE: Davian\nFrom Claude.\nSOURCES: Wiki: Davian" }] })
        : new Response("overloaded", { status: 529 });
    }
  });
  restore = m.restore;
  const first = await answer(env, c, "Who is Davian?");
  assert.deepEqual([first.body, first.model, tried.length], ["From Claude.", "Claude", 0]);
  const second = await answer(env, c, "Who is Davian?");
  assert.deepEqual([second.body, second.model], ["From the free backup.", "Free model"]);
  assert.deepEqual(tried, ["@cf/meta/llama-3.3-70b-instruct-fp8-fast"]);
});

test("Follow up button opens a pop-up with a text box", async () => {
  const { req, pub } = await signed({
    type: 3,
    token: "tok",
    channel_id: "123",
    message: {
      embeds: [{ description: "*Who is Davian?*\n\nDavian runs the winery.\n- Two sons (Session 18)\n\n[Wiki: Davian](https://www.notion.so/x)" }],
    },
    data: { custom_id: "followup:abc" },
  });
  const res = await worker.fetch(req, { DISCORD_PUBLIC_KEY: pub } as any, ctxStub().ctx);
  const body: any = await res.json();
  assert.equal(body.type, 9);
  assert.equal(body.data.custom_id, "followup:abc");
  // The card's question and answer show at the top, without the source links.
  assert.equal(body.data.components[0].type, 10);
  assert.equal(
    body.data.components[0].content,
    "**You're following up on:** Who is Davian?\n> Davian runs the winery.\n> - Two sons (Session 18)",
  );
  assert.equal(body.data.components[1].components[0].custom_id, "question");
});

test("a follow-up opens a thread on the card and answers there with the earlier Q&A", async () => {
  c.channelIds.push("123");
  try {
    let prompt = "";
    const { env } = makeEnv(async (_m, input) => {
      prompt = input.messages.map((m: any) => m.content).join("\n");
      return { response: "TITLE: Davian later\nDavian went back to the winery.\nSOURCES: Session 20: Just a Druid" };
    });
    const kv = env.LORE as FakeKV;
    kv.store.set("conv:abc", JSON.stringify({ campaign: "cos2", title: "Who is Davian?", turns: [{ q: "Who is Davian?", a: "Davian runs the winery." }] }));
    const { req, pub } = await signed({
      type: 5,
      token: "tok",
      channel_id: "123",
      message: { id: "card1" },
      member: { user: { id: "4242", global_name: "June" } },
      data: { custom_id: "followup:abc", components: [{ type: 1, components: [{ type: 4, custom_id: "question", value: "What did he do next?" }] }] },
    });
    const posted: any[] = [];
    let threadName = "";
    const deleted: string[] = [];
    const m = mockFetch((url, init) => {
      if (url === "https://discord.com/api/v10/channels/123/messages/card1/threads" && init.method === "POST") {
        threadName = JSON.parse(String(init.body)).name;
        return jsonRes({ id: "thread9" });
      }
      if (url === "https://discord.com/api/v10/channels/thread9/messages" && init.method === "POST") {
        posted.push(JSON.parse(String(init.body)));
        return jsonRes({ id: `msg${posted.length}` });
      }
      if (url.startsWith("https://discord.com/api/v10/channels/thread9/messages/") && init.method === "DELETE") {
        deleted.push(url.split("/").pop()!);
        return new Response(null, { status: 204 });
      }
    });
    restore = m.restore;
    const { ctx, pending } = ctxStub();
    const res = await worker.fetch(req, { ...env, DISCORD_PUBLIC_KEY: pub, DISCORD_APPLICATION_ID: "app", DISCORD_BOT_TOKEN: "bt" }, ctx);
    assert.deepEqual(await res.json(), { type: 6 });
    await Promise.all(pending);

    assert.equal(threadName, "Who is Davian?");
    assert.equal(posted[0].content, "*Checking the journal…*");
    const answerMsg = posted[1];
    assert.equal(answerMsg.content, "<@4242>");
    assert.deepEqual(answerMsg.allowed_mentions, { users: ["4242"] });
    assert.match(answerMsg.embeds[0].description, /Davian went back to the winery/);
    assert.equal(answerMsg.components[0].components[0].custom_id, "followup:abc");
    assert.deepEqual(deleted, ["msg1"]);
    // The model saw the earlier question and answer.
    assert.match(prompt, /Q: Who is Davian\?\nA: Davian runs the winery\./);
    const saved = JSON.parse(kv.store.get("conv:abc")!);
    assert.equal(saved.threadId, "thread9");
    assert.equal(saved.turns.length, 2);
    assert.equal(kv.store.get("thread:thread9"), "abc");
  } finally {
    c.channelIds.pop();
  }
});

test("/q inside a follow-up thread keeps the thread's history", async () => {
  c.channelIds.push("123");
  try {
    let prompt = "";
    const { env } = makeEnv(async (_m, input) => {
      prompt = input.messages.map((m: any) => m.content).join("\n");
      return { response: "TITLE: x\nAnswer three.\nSOURCES: none" };
    });
    const kv = env.LORE as FakeKV;
    kv.store.set("thread:thread9", "abc");
    kv.store.set("conv:abc", JSON.stringify({ campaign: "cos2", title: "Q1", threadId: "thread9", turns: [{ q: "Q1", a: "A1" }, { q: "Q2", a: "A2" }] }));
    const { req, pub } = await signed({
      type: 2,
      token: "tok",
      channel_id: "thread9",
      channel: { id: "thread9", parent_id: "123", type: 11 },
      member: { user: { id: "4242", global_name: "June" } },
      data: { name: "q", options: [{ name: "question", value: "And then?" }] },
    });
    let sent: any;
    const m = mockFetch((url, init) => {
      if (url === "https://discord.com/api/v10/webhooks/app/tok" && init.method === "POST") {
        sent = JSON.parse(String(init.body));
        return jsonRes({ id: "m" });
      }
      if (url.endsWith("/messages/@original") && init.method === "DELETE") return new Response(null, { status: 204 });
    });
    restore = m.restore;
    const { ctx, pending } = ctxStub();
    const res = await worker.fetch(req, { ...env, DISCORD_PUBLIC_KEY: pub, DISCORD_APPLICATION_ID: "app" }, ctx);
    assert.equal(((await res.json()) as any).type, 4);
    await Promise.all(pending);
    assert.match(prompt, /Q: Q2\nA: A2/);
    assert.equal(sent.components[0].components[0].custom_id, "followup:abc");
    assert.equal(JSON.parse(kv.store.get("conv:abc")!).turns.length, 3);
  } finally {
    c.channelIds.pop();
  }
});

test("with channel access, the answer is the bot's own message and the private placeholder goes away", async () => {
  c.channelIds.push("123");
  try {
    const { env } = makeEnv(async () => ({ response: "TITLE: x\nDavian runs the winery.\nSOURCES: none" }));
    const { req, pub } = await signed({
      type: 2,
      token: "tok",
      channel_id: "123",
      member: { user: { id: "4242", global_name: "June" } },
      data: { name: "q", options: [{ name: "question", value: "Who runs the winery?" }] },
    });
    let sent: any;
    let deleted = false;
    const m = mockFetch((url, init) => {
      if (url === "https://discord.com/api/v10/channels/123/messages" && init.method === "POST") {
        sent = JSON.parse(String(init.body));
        assert.equal((init.headers as any).Authorization, "Bot bt");
        return jsonRes({ id: "m1" });
      }
      if (url === "https://discord.com/api/v10/webhooks/app/tok/messages/@original" && init.method === "DELETE") {
        deleted = true;
        return new Response(null, { status: 204 });
      }
    });
    restore = m.restore;
    const { ctx, pending } = ctxStub();
    const res = await worker.fetch(req, { ...env, DISCORD_PUBLIC_KEY: pub, DISCORD_APPLICATION_ID: "app", DISCORD_BOT_TOKEN: "bt" }, ctx);
    const first: any = await res.json();
    assert.equal(first.data.flags, 64); // only the asker sees "Checking the journal…"
    await Promise.all(pending);
    assert.equal(sent.content, "<@4242>");
    assert.deepEqual(sent.allowed_mentions, { users: ["4242"] });
    assert.match(sent.embeds[0].description, /Davian runs the winery/);
    assert.ok(deleted);
  } finally {
    c.channelIds.pop();
  }
});
