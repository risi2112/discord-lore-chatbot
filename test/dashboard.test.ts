import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import worker from "../src/index";
import { getSettings } from "../src/settings";
import { cleanMessage, loadD6s, postButtons } from "../src/trivia";
import { FakeKV, jsonRes, mockFetch } from "./helpers";

let restore: (() => void) | undefined;
afterEach(() => restore?.());

const ctx = () => {
  const pending: Promise<unknown>[] = [];
  return { ctx: { waitUntil: (p: Promise<unknown>) => pending.push(p) } as any, done: () => Promise.all(pending) };
};

function env(kv = new FakeKV()) {
  return { LORE: kv, ADMIN_KEY: "pw", NOTION_TOKEN: "nt", DISCORD_BOT_TOKEN: "bt", DISCORD_APPLICATION_ID: "app", PUBLIC_URL: "https://bot.example" } as any;
}

async function call(e: any, path: string, init: RequestInit = {}, cookie?: string) {
  const headers = new Headers(init.headers);
  if (cookie) headers.set("cookie", cookie);
  if (init.method && init.method !== "GET") headers.set("x-lore-dashboard", "1");
  const c = ctx();
  const res = await worker.fetch(new Request(`https://bot.example${path}`, { ...init, headers }), e, c.ctx);
  await c.done();
  return res;
}

async function login(e: any) {
  const res = await call(e, "/auth/password", { method: "POST", body: JSON.stringify({ password: "pw" }) });
  assert.equal(res.status, 200);
  return res.headers.get("set-cookie")!.split(";")[0];
}

test("the API needs a session, and a wrong password or forged cookie doesn't get one", async () => {
  const e = env();
  assert.equal((await call(e, "/api/settings")).status, 401);
  assert.equal((await call(e, "/auth/password", { method: "POST", body: JSON.stringify({ password: "nope" }) })).status, 401);
  assert.equal((await call(e, "/api/settings", {}, "lm_session=eyJ1IjoiYWRtaW4ifQ.forged")).status, 401);
  const cookie = await login(e);
  assert.equal((await call(e, "/api/settings", {}, cookie)).status, 200);
  // Changes also need the dashboard's own header.
  const noHeader = await worker.fetch(
    new Request("https://bot.example/api/settings", { method: "PUT", headers: { cookie }, body: "{}" }),
    e,
    ctx().ctx,
  );
  assert.equal(noHeader.status, 400);
});

test("saved wording and timing change what the bot sends", async () => {
  const e = env();
  const cookie = await login(e);
  const res = await call(e, "/api/settings", { method: "PUT", body: JSON.stringify({ closeBeforeMinutes: 45, text: { buttonIn: "Count me in", tapLine: "Pick one for a d6!" } }) }, cookie);
  assert.equal(res.status, 200);
  const s = await getSettings(e);
  assert.equal(s.closeBeforeMinutes, 45);
  assert.equal((postButtons("g", "cos2", s.text) as any)[1].components[0].label, "Count me in");
  assert.match(cleanMessage("Question?", s.text.tapLine), /Pick one for a d6!$/);
  // Blank text goes back to the default.
  await call(e, "/api/settings", { method: "PUT", body: JSON.stringify({ text: { buttonIn: "" } }) }, cookie);
  assert.equal((await getSettings(e)).text.buttonIn, "I'm in");
});

test("bad settings are refused with a reason", async () => {
  const e = env();
  const cookie = await login(e);
  const res = await call(e, "/api/settings", { method: "PUT", body: JSON.stringify({ closeBeforeMinutes: -5, campaigns: { cos2: { askChannelIds: ["not-a-channel"] } } }) }, cookie);
  assert.equal(res.status, 400);
  const body: any = await res.json();
  assert.equal(body.errors.length, 2);
});

test("going live: a trivia channel set on the dashboard is the one the bot uses", async () => {
  const e = env();
  const cookie = await login(e);
  await call(e, "/api/settings", { method: "PUT", body: JSON.stringify({ campaigns: { awa: { askChannelIds: ["1581029869842735157"], triviaChannelId: "1581029869842735999" } } }) }, cookie);
  const s = await getSettings(e);
  assert.equal(s.campaigns.awa.triviaChannelId, "1581029869842735999");
});

test("d6s: add one for a known player, mark it used, add one by Discord name for later", async () => {
  const kv = new FakeKV();
  const e = env(kv);
  kv.store.set("trivia:player:toa2:z1", JSON.stringify({ n: "The Z", names: ["thez76"] }));
  const m = mockFetch((url, init) => {
    if (url.includes("/data_sources/")) return jsonRes({ results: [] });
    return jsonRes({});
  });
  restore = m.restore;
  const cookie = await login(e);
  await call(e, "/api/d6s/add", { method: "POST", body: JSON.stringify({ campaign: "toa2", userId: "z1", label: "Hand award Dec 12" }) }, cookie);
  const [d] = await loadD6s(e, "toa2", "z1");
  assert.equal(d.label, "Hand award Dec 12");
  await call(e, "/api/d6s/toggle", { method: "POST", body: JSON.stringify({ campaign: "toa2", userId: "z1", id: d.id }) }, cookie);
  assert.equal((await loadD6s(e, "toa2", "z1"))[0].used, true);

  await call(e, "/api/d6s/add", { method: "POST", body: JSON.stringify({ campaign: "awa", name: "Lex.", label: "Mon Dec 14" }) }, cookie);
  const overview: any = await (await call(e, "/api/d6s", {}, cookie)).json();
  assert.equal(overview.pending[0].names[0], "lex.");
  assert.equal(overview.players.toa2[0].name, "The Z");
  assert.equal(overview.known.toa2[0].userId, "z1");
});
