import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import worker from "../src/index";
import { manageTick } from "../src/manage";
import { getSettings, saveSettings } from "../src/settings";
import { triviaTick } from "../src/trivia";
import { dayBeforeAt, nyDay, nyHour } from "../src/when";
import { FakeKV, jsonRes, mockFetch, rt } from "./helpers";
import { signed } from "./sign";

let restore: (() => void) | undefined;
afterEach(() => restore?.());

const ID = "0123456789abcdef0123456789abcdef";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// A summer game, far enough ahead that "already started" checks using the real clock pass.
const START = Date.parse("2031-07-11T19:30:00-04:00");
const NUDGE = Date.parse("2031-07-10T11:00:00-04:00");
const ids = ["111111111111111111", "222222222222222222", "333333333333333333"];
const snowflakeAt = (ms: number) => String(BigInt(ms - 1420070400000) << 22n);

async function setup(opts: { rows?: any[]; postedAt?: number; roster?: string[]; nudge?: boolean; failThread?: boolean } = {}) {
  const kv = new FakeKV();
  const e = { LORE: kv, NOTION_TOKEN: "nt", DISCORD_BOT_TOKEN: "bt", DISCORD_APPLICATION_ID: "app", TRIVIA_DATA_SOURCE: "q" } as any;
  kv.store.set("dashboard:owners", JSON.stringify(["arri"]));
  const msg = snowflakeAt(opts.postedAt ?? START - 4 * DAY);
  kv.store.set("trivia:open", JSON.stringify(["g1"]));
  kv.store.set("manage:card:g1", JSON.stringify({ channelId: "dm1", messageId: "c", content: "" }));
  kv.store.set("trivia:game:g1", JSON.stringify({ id: "g1", campaign: "cos1", channelId: "ch", messageId: msg, threadId: "th1", start: new Date(START).toISOString(), answer: "B", label: "x", body: "Q", layout: 3 }));
  const r = await saveSettings(e, { nudge: opts.nudge ?? true, campaigns: { cos1: { players: (opts.roster ?? ids).map((id, i) => ({ id, n: `P${i}` })) } } });
  assert.ok(r.ok);
  const sent: { url: string; method: string; body: any }[] = [];
  let fail = !!opts.failThread;
  const rows = opts.rows ?? [];
  const m = mockFetch((url, init) => {
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    sent.push({ url, method: String(init.method), body });
    if (url.endsWith("/data_sources/q/query")) return jsonRes({ results: JSON.stringify(body).includes("created_time") ? rows : [] });
    if (url.includes("/children")) return jsonRes({ results: [{ type: "code", code: { rich_text: rt("Which is FALSE?\n\nLmk who's playing ❤️") } }] });
    if (url.includes("api.notion.com")) {
      const row = rows.find((x) => url.endsWith(`/pages/${x.id}`));
      if (row && body?.properties?.Status) row.properties.Status.select.name = body.properties.Status.select.name;
      return jsonRes(row ?? {});
    }
    if (url.endsWith("/users/@me/channels")) return jsonRes({ id: "dm1" });
    if (url.includes("/channels/th1/messages") && fail) return (fail = false), jsonRes({}, 500);
    return jsonRes({ id: "m" });
  });
  restore = m.restore;
  const rsvp = (u: string, s: string) => (kv.store.set(`trivia:rsvp:g1:${u}`, "1"), kv.meta.set(`trivia:rsvp:g1:${u}`, { s, n: u }));
  return { e, kv, sent, rsvp, msg, thread: () => sent.filter((s) => s.url.includes("/channels/th1/messages")).map((s) => s.body), dms: () => sent.filter((s) => s.url.includes("/channels/dm1/messages") && s.method === "POST").map((s) => s.body) };
}

test("New York hours and days", () => {
  assert.equal(nyHour(Date.parse("2026-12-18T00:30:00Z")), 19);
  assert.equal(nyHour(Date.parse("2026-12-18T05:10:00Z")), 0);
  assert.equal(nyDay(START) - nyDay(START - 4 * DAY), 4);
  assert.equal(nyDay(Date.parse("2026-11-02T12:00:00-05:00")) - nyDay(Date.parse("2026-10-31T23:00:00-04:00")), 2); // over the clock change
});

test("11 AM the day before, whatever time the game starts and over clock and month changes", () => {
  const at = (start: string) => new Date(dayBeforeAt(start, 11)).toISOString();
  assert.equal(at("2026-12-19T00:30:00Z"), "2026-12-17T16:00:00.000Z"); // Fri 7:30 PM
  assert.equal(at("2027-01-18T18:00:00Z"), "2027-01-17T16:00:00.000Z"); // Mon 1 PM
  assert.equal(at("2027-01-02T00:30:00Z"), "2026-12-31T16:00:00.000Z"); // Jan 1
  assert.equal(at("2027-03-14T23:30:00Z"), "2027-03-13T16:00:00.000Z"); // clocks go forward on game day
  assert.equal(at("2027-11-08T00:30:00Z"), "2027-11-06T15:00:00.000Z"); // clocks go back on game day
});

test("11 AM the day before: one ping, only to players who haven't answered", async () => {
  const { e, rsvp, thread, msg } = await setup();
  rsvp(ids[0], "in");
  rsvp(ids[1], "out");
  await triviaTick(e, NUDGE - 60_000);
  assert.equal(thread().length, 0);
  await triviaTick(e, NUDGE);
  assert.equal(thread().length, 1);
  await triviaTick(e, NUDGE + 60_000);
  await triviaTick(e, START - DAY);
  await triviaTick(e, START - 5 * HOUR);
  assert.equal(thread().length, 1);
  assert.deepEqual(thread()[0].allowed_mentions, { users: [ids[2]] });
  assert.equal(thread()[0].content, `<@${ids[2]}> are you in for <t:${START / 1000}:F>? Tap **I'm in** or **Can't make it** here: https://discord.com/channels/1134541915912679494/ch/${msg}`);
});

test("no nudge when everyone answered, it's switched off, there's no roster, or the game is cancelled", async () => {
  for (const kind of ["answered", "off", "empty", "cancelled"]) {
    const s = await setup({ nudge: kind !== "off", roster: kind === "empty" ? [] : ids });
    if (kind === "answered") for (const u of ids) s.rsvp(u, "out");
    if (kind === "cancelled") s.kv.store.set("trivia:edit:g1", JSON.stringify({ off: true }));
    await triviaTick(s.e, START - DAY + 60_000);
    assert.equal(s.thread().length, 0, kind);
    restore?.();
  }
});

test("a late post gets 6 hours first, and nobody is pinged at night", async () => {
  const { e, thread } = await setup({ postedAt: START - 23 * HOUR }); // 8:30 PM the night before
  await triviaTick(e, START - 22 * HOUR);
  await triviaTick(e, START - 16 * HOUR); // 3:30 AM
  assert.equal(thread().length, 0);
  await triviaTick(e, START - 9.5 * HOUR); // 10 AM
  assert.equal(thread().length, 1);
});

test("moving a nudged game by an hour doesn't nudge again; moving it a week does", async () => {
  const { e, kv, thread } = await setup();
  await triviaTick(e, START - DAY);
  kv.store.set("trivia:edit:g1", JSON.stringify({ start: new Date(START + HOUR).toISOString() }));
  await triviaTick(e, START - 20 * HOUR + 15 * HOUR);
  assert.equal(thread().length, 1);
  kv.store.set("trivia:edit:g1", JSON.stringify({ start: new Date(START + 7 * DAY).toISOString() }));
  await triviaTick(e, START + HOUR);
  assert.equal(thread().length, 1);
  await triviaTick(e, START + 6 * DAY);
  assert.equal(thread().length, 2);
});

test("a failed nudge is never sent twice", async () => {
  const { e, thread } = await setup({ failThread: true });
  await triviaTick(e, START - DAY);
  await triviaTick(e, START - DAY + 60_000);
  assert.equal(thread().length, 1);
});

const row = (over: any = {}) => ({
  id: over.id ?? ID,
  url: "https://app.notion.com/p/x",
  created_time: new Date(over.created ?? START - 4 * DAY - 9 * HOUR).toISOString(),
  properties: {
    Table: { type: "select", select: { name: "CoS1" } },
    Status: { type: "select", select: { name: over.status ?? "Draft" } },
    Calendar: { type: "select", select: over.calendar ? { name: over.calendar } : null },
    Answer: { type: "select", select: { name: "B" } },
    "Bot note": { type: "rich_text", rich_text: rt(over.note ?? "") },
    "Game start": { type: "date", date: { start: new Date(START).toISOString() } },
  },
});
const noon = (daysBefore: number) => START - daysBefore * DAY - 7.5 * HOUR + 3 * 60_000;

test("a waiting draft: reminders at noon 3 days and 1 day before, with the draft and a button", async () => {
  const { e, dms } = await setup({ rows: [row()] });
  await manageTick(e, noon(4));
  await manageTick(e, noon(3) - HOUR); // 11 AM
  assert.equal(dms().length, 0);
  for (const at of [noon(3), noon(3) + HOUR, noon(2), noon(1), noon(1) + HOUR, noon(0)]) await manageTick(e, at);
  assert.equal(dms().length, 2);
  assert.match(dms()[0].content, /Curse of Strahd[\s\S]*isn't up yet[\s\S]*Which is FALSE\?[\s\S]*Answer: \|\|B\|\|/);
  assert.doesNotMatch(dms()[0].content, /Lmk who/);
  assert.equal(dms()[0].components[0].components[0].custom_id, `gm:post:${ID}`);
});

test("no reminder for a posted game, one off the calendar, or a draft she was just shown", async () => {
  for (const rows of [[row({ status: "Posted" })], [row({ id: "v2" }), row({ status: "Posted" })], [row({ calendar: "Off" })], [row({ created: noon(1) - HOUR })]]) {
    const { e, dms } = await setup({ rows });
    await manageTick(e, noon(1));
    assert.equal(dms().length, 0);
    restore?.();
  }
});

test("an approved post that failed: she's told why, once", async () => {
  const { e, dms } = await setup({ rows: [row({ status: "Failed", note: "Set Answer to A, B, C or D." })] });
  await manageTick(e, noon(4));
  await manageTick(e, noon(1));
  assert.equal(dms().length, 1);
  assert.match(dms()[0].content, /didn't go up: Set Answer/);
  assert.equal(dms()[0].components[0].components[0].label, "Try again");
});

test("Post it approves the draft, only for Arri, and only once", async () => {
  const rows = [row()];
  const { e, sent } = await setup({ rows });
  const tap = async (user: string) => {
    const { req, pub } = await signed({ type: 3, token: "tok", user: { id: user }, message: { id: "d", content: "⏰ x\n\nDraft text" }, data: { custom_id: `gm:post:${ID}` } });
    const pending: Promise<unknown>[] = [];
    const res = await worker.fetch(req, { ...e, DISCORD_PUBLIC_KEY: pub }, { waitUntil: (p: Promise<unknown>) => pending.push(p) } as any);
    await Promise.all(pending);
    return (await res.json()) as any;
  };
  assert.match((await tap(ids[0])).data.content, /Only Arri/);
  assert.equal(rows[0].properties.Status.select.name, "Draft");
  assert.equal((await tap("arri")).type, 6);
  assert.equal(rows[0].properties.Status.select.name, "Approved");
  const edit = () => sent.filter((s) => s.url.includes("/webhooks/app/tok")).pop()!.body;
  assert.match(edit().content, /Approved\. It goes up[\s\S]*Draft text/);
  assert.deepEqual(edit().components, []);
  await tap("arri");
  assert.match(edit().content, /already marked Approved/);
  assert.equal(sent.filter((s) => s.method === "PATCH" && s.url.endsWith(`/pages/${ID}`)).length, 1);
});

test("rosters: checked on save, and kept when an older dashboard page saves without them", async () => {
  const { e } = await setup();
  const bad = await saveSettings(e, { campaigns: { cos1: { players: [{ id: "", n: "June" }] } } });
  assert.ok(!bad.ok && /"June" needs a Discord user ID/.test(bad.errors[0]));
  assert.ok((await saveSettings(e, { campaigns: { cos1: { triviaChannelId: "1303002610491461752" } } })).ok);
  assert.equal((await getSettings(e)).campaigns.cos1.players.length, 3);
});
