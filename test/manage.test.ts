import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import worker from "../src/index";
import { manageTick } from "../src/manage";
import { triviaTick } from "../src/trivia";
import { formatWhen, parseWhen } from "../src/when";
import { FakeKV, jsonRes, mockFetch } from "./helpers";
import { signed } from "./sign";

let restore: (() => void) | undefined;
afterEach(() => restore?.());

// Real time is used for "is it in the past" checks, so the game is a week out.
const ID = "abc123";
const CH = "1303002610491461752";
const DAY = 86_400_000;
const START = new Date(Math.floor(Date.now() / 60_000) * 60_000 + 7 * DAY).toISOString();
const unix = (iso: string) => Math.floor(Date.parse(iso) / 1000);

function setup(opts: { calendar?: any[]; failPost?: boolean } = {}) {
  const kv = new FakeKV();
  const e = { LORE: kv, NOTION_TOKEN: "nt", DISCORD_BOT_TOKEN: "bt", DISCORD_APPLICATION_ID: "app", TRIVIA_DATA_SOURCE: "q" } as any;
  kv.store.set("dashboard:owners", JSON.stringify(["arri"]));
  kv.store.set("trivia:open", JSON.stringify([ID]));
  kv.store.set(
    `trivia:game:${ID}`,
    JSON.stringify({ id: ID, campaign: "cos1", channelId: CH, messageId: "msg1", threadId: "th1", start: START, answer: "B", label: "Fri Dec 18", body: "Which is **FALSE**?\n- A\n- B\n\nTap your answer below to win **1d6**! 🎲", layout: 3 }),
  );
  for (const [u, s, n] of [["u1", "in", "Eris"], ["u2", "in", "Erik"], ["u3", "out", "Sev"]]) {
    kv.store.set(`trivia:rsvp:${ID}:${u}`, "1");
    kv.meta.set(`trivia:rsvp:${ID}:${u}`, { s, n });
  }
  const sent: { url: string; method: string; body: any }[] = [];
  let calendar = opts.calendar ?? [];
  let n = 0;
  const m = mockFetch((url, init) => {
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    sent.push({ url, method: String(init.method), body });
    if (url.endsWith("/data_sources/q/query")) return jsonRes({ results: JSON.stringify(body).includes("Calendar") ? calendar : [] });
    if (url.includes("api.notion.com")) {
      calendar = [];
      return jsonRes({});
    }
    if (url.endsWith("/users/@me/channels")) return jsonRes({ id: "dm1" });
    if (url.endsWith("/messages/msg1") && opts.failPost) return jsonRes({ message: "no" }, 500);
    return jsonRes({ id: `m${++n}` });
  });
  restore = m.restore;
  const of = (part: string) => sent.filter((s) => s.url.includes(part));
  return { e, kv, sent, of, post: () => of("/messages/msg1").pop()?.body, thread: () => of("/channels/th1/messages").map((s) => s.body) };
}

async function interact(e: any, body: any, user = "arri") {
  const { req, pub } = await signed({ token: "tok", user: { id: user }, message: { id: "card1" }, ...body });
  const pending: Promise<unknown>[] = [];
  const res = await worker.fetch(req, { ...e, DISCORD_PUBLIC_KEY: pub }, { waitUntil: (p: Promise<unknown>) => pending.push(p) } as any);
  await Promise.all(pending);
  return (await res.json()) as any;
}
const tap = (e: any, id: string, user?: string) => interact(e, { type: 3, data: { custom_id: id } }, user);
const submit = (e: any, id: string, fields: Record<string, string>, user?: string) =>
  interact(e, { type: 5, data: { custom_id: id, components: Object.entries(fields).map(([custom_id, value]) => ({ type: 1, components: [{ type: 4, custom_id, value }] })) } }, user);

test("dates: the pre-filled format round-trips, and common ways of typing one work", () => {
  const now = Date.parse("2026-12-15T16:00:00-05:00");
  const cur = "2026-12-19T00:30:00.000Z"; // Fri Dec 18, 7:30 PM in New York
  const at = (s: string) => parseWhen(s, cur, now);
  assert.equal(formatWhen(cur), "Dec 18, 2026 7:30 PM");
  assert.equal(at(formatWhen(cur)), cur);
  assert.equal(at("Saturday Dec 19 at 8pm"), "2026-12-20T01:00:00.000Z");
  assert.equal(at("12/19 8:15 PM"), "2026-12-20T01:15:00.000Z");
  assert.equal(at("8pm"), "2026-12-19T01:00:00.000Z"); // same day, new time
  assert.equal(at("Jan 8"), "2027-01-09T00:30:00.000Z"); // next January, same time
  assert.equal(at("July 9, 2027 7:30 PM"), "2027-07-09T23:30:00.000Z"); // summer time
  for (const bad of ["", "next friday", "Friday", "tomorrow 8pm", "Feb 30", "13pm", "soon"]) assert.equal(at(bad), undefined, bad);
});

test("a new post sends Arri one card with the buttons", async () => {
  const { e, of } = setup();
  await manageTick(e);
  await manageTick(e);
  assert.equal(of("/users/@me/channels").length, 1);
  assert.equal(of("/users/@me/channels")[0].body.recipient_id, "arri");
  const c = of("/channels/dm1/messages");
  assert.equal(c.length, 1);
  assert.match(c[0].body.content, /Playing:\*\* Erik, Eris/);
  assert.deepEqual(c[0].body.components[0].components.map((b: any) => b.label), ["Edit post", "Cancel game"]);
});

test("cancel: banner on the post, trivia stays, attendance goes, one ping to those who are in", async () => {
  const { e, kv, of, post, thread } = setup();
  assert.equal((await tap(e, `gm:cancel:${ID}`)).type, 9);
  assert.equal((await submit(e, `gm:savecancel:${ID}`, { why: "Too many out @everyone" })).type, 6);
  assert.match(post().content, /^## ❌ This game is cancelled\nToo many out/);
  assert.match(post().content, /Which is \*\*FALSE\*\*/);
  assert.doesNotMatch(post().content, /Playing/);
  assert.deepEqual(post().allowed_mentions, { parse: [] });
  assert.equal(post().components[0].components.length, 4);
  assert.deepEqual(post().components[1].components.map((b: any) => b.label), ["My d6"]);
  assert.match(thread()[0].content, /^<@u1> <@u2> this game is cancelled\. Too many out/);
  assert.deepEqual(thread()[0].allowed_mentions, { users: ["u1", "u2"] });
  assert.equal(of(`/pages/${ID}`).pop()!.body.properties.Status.select.name, "Cancelled");
  assert.match(of("/webhooks/app/tok").pop()!.body.components[0].components[0].label, /Bring it back/);

  // Submitting again doesn't ping again, and attendance taps are turned away.
  await submit(e, `gm:savecancel:${ID}`, { why: "" });
  assert.equal(thread().length, 1);
  assert.match((await tap(e, `tv:r:${ID}:in`, "u9")).data.content, /cancelled/);
  // The trivia still counts.
  assert.match((await tap(e, `tv:a:${ID}:B`, "u9")).data.content, /Correct/);

  // The schedule saving an older copy of the game doesn't undo it, and there's no pre-game ping.
  const raw = JSON.parse(kv.store.get(`trivia:game:${ID}`)!);
  kv.store.set(`trivia:game:${ID}`, JSON.stringify({ ...raw, off: undefined, why: undefined }));
  const before = thread().length;
  await triviaTick(e, Date.parse(START) - 29 * 60_000);
  assert.match(post().content, /This game is cancelled/);
  assert.equal(thread().length, before);
});

test("bring it back restores the post and pings once", async () => {
  const { e, post, thread } = setup();
  await submit(e, `gm:savecancel:${ID}`, { why: "" });
  await tap(e, `gm:back:${ID}`);
  assert.doesNotMatch(post().content, /cancelled/);
  assert.match(post().content, /Playing:\*\* Erik, Eris/);
  assert.match(thread()[1].content, /the game is back on/);
  await tap(e, `gm:back:${ID}`);
  assert.equal(thread().length, 2);
});

test("edit: wording and notes don't ping; a new time does, and moves the pre-game ping", async () => {
  const { e, post, thread, of } = setup();
  const form = (await tap(e, `gm:edit:${ID}`)).data;
  const fields = Object.fromEntries(form.components.map((r: any) => [r.components[0].custom_id, r.components[0].value ?? ""]));
  assert.equal(fields.body, "Which is **FALSE**?\n- A\n- B"); // without the line the bot adds
  for (const r of form.components) assert.ok(r.components[0].label.length <= 45);

  await submit(e, `gm:saveedit:${ID}`, { ...fields, body: "Which is **NOT** true?\n- A\n- B", note: "Bring snacks" });
  assert.match(post().content, /📝 Bring snacks/);
  assert.match(post().content, /NOT\*\* true[\s\S]*Tap your answer/);
  assert.match(post().content, /Erik, Eris/);
  assert.equal(thread().length, 0);

  const later = new Date(Date.parse(START) + DAY).toISOString();
  await submit(e, `gm:saveedit:${ID}`, { ...fields, when: formatWhen(later) });
  assert.match(post().content, new RegExp(`<t:${unix(later)}:F>`));
  assert.match(thread()[0].content, /^<@u1> <@u2> the game moved to/);
  assert.equal(of(`/pages/${ID}`).pop()!.body.properties["Game start"].date.start, later);
  assert.ok(of("/channels/th1").some((s) => s.method === "PATCH" && / game night$/.test(s.body.name)));

  await triviaTick(e, Date.parse(START) - 29 * 60_000); // the old time
  assert.equal(thread().length, 1);
  await triviaTick(e, Date.parse(later) - 29 * 60_000);
  assert.match(thread()[1].content, /game starts in 30 minutes/);
});

test("a date it can't read, or one in the past, changes nothing", async () => {
  const { e, of } = setup();
  for (const when of ["next friday", "Dec 1, 2020 7:30 PM"]) {
    const r = await submit(e, `gm:saveedit:${ID}`, { body: "x", when, note: "" });
    assert.equal(r.type, 4);
    assert.match(r.data.content, /nothing was changed/);
  }
  assert.equal(of("/messages/msg1").length, 0);
});

test("nobody but Arri can use any of it", async () => {
  const { e, sent } = setup();
  const tries = [
    await tap(e, `gm:edit:${ID}`, "u1"),
    await tap(e, `gm:back:${ID}`, "u1"),
    await tap(e, `gm:move:${ID}:${unix(START) + 3600}`, "u1"),
    await submit(e, `gm:savecancel:${ID}`, { why: "lol" }, "u1"),
    await interact(e, { type: 2, data: { name: "Edit game", target_id: "msg1" } }, "u1"),
  ];
  for (const r of tries) assert.match(r.data.content, /Only Arri/);
  assert.equal(sent.length, 0);
});

test("right-click, Edit game: the card shows privately on game posts only", async () => {
  const { e } = setup();
  const r = await interact(e, { type: 2, data: { name: "Edit game", target_id: "msg1" } });
  assert.equal(r.data.flags, 64);
  assert.equal(r.data.components[0].components[0].label, "Edit post");
  assert.match((await interact(e, { type: 2, data: { name: "Edit game", target_id: "other" } })).data.content, /isn't a game post/);
});

test("if Discord refuses the edit, Arri is told and the schedule tries again", async () => {
  const { e, of } = setup({ failPost: true });
  await submit(e, `gm:savecancel:${ID}`, { why: "" });
  assert.match(of("/webhooks/app/tok").pop()!.body.content, /keep trying/);
  const n = of("/messages/msg1").length;
  await triviaTick(e);
  assert.equal(of("/messages/msg1").length, n + 1);
});

const MINUTE_3 = () => Math.floor(Date.now() / 3_600_000) * 3_600_000 + 3 * 60_000;
const row = (kind: string, start?: string) => ({ id: ID, properties: { Calendar: { type: "select", select: { name: kind } }, "Calendar start": { type: "date", date: start ? { start } : null } } });

test("off the calendar: Arri is asked once, and nothing changes unless she taps", async () => {
  const { e, kv, of, thread } = setup({ calendar: [row("Off")] });
  await manageTick(e, MINUTE_3());
  const q = of("/channels/dm1/messages").map((s) => s.body).find((b) => /isn't on your calendar/.test(b.content))!;
  assert.deepEqual(q.components[0].components.map((b: any) => b.custom_id), [`gm:cancel:${ID}`, `gm:keep:${ID}`]);
  assert.equal(of(`/pages/${ID}`).pop()!.body.properties.Calendar.select.name, "Asked");
  assert.equal(of("/messages/msg1").length, 0);
  assert.equal(thread().length, 0);
  await tap(e, `gm:keep:${ID}`);
  assert.equal(of(`/pages/${ID}`).pop()!.body.properties.Calendar.select.name, "Kept");
  assert.ok(!kv.store.get(`trivia:edit:${ID}`));
});

test("moved on the calendar: one tap updates the post", async () => {
  const later = new Date(Date.parse(START) + 3_600_000).toISOString();
  const { e, of, post, thread } = setup({ calendar: [row("Moved", later)] });
  await manageTick(e, MINUTE_3());
  const q = of("/channels/dm1/messages").map((s) => s.body).find((b) => /on your calendar, but/.test(b.content))!;
  await tap(e, q.components[0].components[0].custom_id);
  assert.match(post().content, new RegExp(`<t:${unix(later)}:F>`));
  assert.equal(thread().length, 1);
});

test("a calendar flag that matches the post already is cleared without asking", async () => {
  const { e, of } = setup({ calendar: [row("Moved", START)] });
  await manageTick(e, MINUTE_3());
  assert.ok(!of("/channels/dm1/messages").some((s) => /calendar/.test(s.body.content)));
  assert.equal(of(`/pages/${ID}`).pop()!.body.properties.Calendar.select, null);
});
