import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { Campaign } from "../src/config";
import { Budget, toRow } from "../src/notion";
import { conversationFromRecapId, listRecaps, noteRecap, paragraphs, postRecap, recapMessage, recapParts } from "../src/recaps";
import { FakeKV, jsonRes, mockFetch } from "./helpers";

let restore: (() => void) | undefined;
afterEach(() => restore?.());

const campaign: Campaign = {
  id: "cos2",
  name: "CoS 2",
  channelIds: [],
  searchBinding: "SEARCH_COS2",
  journalsDataSource: "journals-ds",
  logName: "CoS 2",
  triviaTable: "CoS2",
};

test("paragraphs puts a blank line between Notion paragraphs", () => {
  assert.equal(paragraphs("One.\nTwo.\n\n\nThree."), "One.\n\nTwo.\n\nThree.");
});

const BODY = `## Lights Out
The whole party lay unconscious.

## Current Situation
Stationed at: Wizard of Wines, the vat room
Traveling to: —
Next up: The druid chose not to finish them.

## TL;DR
The party went down to the vat room.

It was a brutal fight.

## Session Details
Session: 21
Session date: 2026-12-11
Area: Wizard of Wines Winery, Nowhere Real`;

test("recapParts reads the TL;DR and Session Details", () => {
  const p = recapParts(BODY);
  assert.equal(p.tldr, "The party went down to the vat room.\n\nIt was a brutal fight.");
  assert.deepEqual(p.details, { session: 21, date: "2026-12-11", areas: ["Wizard of Wines Winery", "Nowhere Real"] });
  assert.deepEqual(recapParts("## Scene\nNothing else here."), {});
  assert.deepEqual(recapParts("## Session Details\nSession: 4\nSession date: 2026-1-8\nArea: —").details, { session: 4, date: "2026-01-08", areas: [] });
});

function blankPage(id: string, title: string) {
  return {
    object: "page",
    id,
    last_edited_time: "e1",
    properties: {
      Page: { type: "title", title: [{ plain_text: title }] },
      Session: { type: "number", number: null },
      "Session Date": { type: "date", date: null },
      Area: { type: "multi_select", multi_select: [] },
    },
  };
}

const schema = {
  properties: {
    Session: { type: "number" },
    "Session Date": { type: "date" },
    Area: { type: "multi_select", multi_select: { options: [{ name: "Wizard of Wines Winery" }, { name: "Town of Vallaki" }] } },
  },
};

test("noteRecap fills empty fields with real Area options only, and stores the TL;DR", async () => {
  const kv = new FakeKV();
  const env: any = { LORE: kv, NOTION_TOKEN: "n" };
  let patched: any;
  const m = mockFetch((url, init) => {
    if (url.endsWith("/data_sources/journals-ds")) return jsonRes(schema);
    if (url.includes("/pages/43547c77-cb6b-80cf-b885-f22bc6833323") && init.method === "PATCH") {
      patched = JSON.parse(String(init.body));
      return jsonRes({});
    }
  });
  restore = m.restore;
  const row = toRow(blankPage("43547c77-cb6b-80cf-b885-f22bc6833323", "test"));
  const note = await noteRecap(env, new Budget(10), campaign, row, BODY);
  assert.match(note!, /filled Session, Session Date, Area/);
  assert.deepEqual(patched.properties, {
    Session: { number: 21 },
    "Session Date": { date: { start: "2026-12-11" } },
    Area: { multi_select: [{ name: "Wizard of Wines Winery" }] },
  });
  const [r] = await listRecaps(env);
  assert.equal(r.session, 21);
  assert.equal(r.tldr, "The party went down to the vat room.\n\nIt was a brutal fight.");
  assert.equal(r.url, "https://www.notion.so/43547c77cb6b80cfb885f22bc6833323");

  // A page that already has its Session number is left alone.
  const numbered = toRow({ ...blankPage("p2", "Old"), properties: { ...blankPage("p2", "Old").properties, Session: { type: "number", number: 20 } } });
  const before = m.calls.length;
  await noteRecap(env, new Budget(10), campaign, numbered, BODY);
  assert.equal(m.calls.length, before);
});

test("postRecap posts to the test channel while testing, with Ask and Read buttons", async () => {
  const kv = new FakeKV();
  const env: any = { LORE: kv, NOTION_TOKEN: "n", DISCORD_BOT_TOKEN: "b" };
  let sent: any;
  let sentTo = "";
  const m = mockFetch((url, init) => {
    if (url.endsWith("/data_sources/journals-ds")) return jsonRes(schema);
    if (url.includes("/pages/") && init.method === "PATCH") return jsonRes({});
    if (url.includes("discord.com/api/v10/channels/")) {
      sentTo = url.split("/channels/")[1].split("/")[0];
      sent = JSON.parse(String(init.body));
      return jsonRes({ id: "msg1" });
    }
  });
  restore = m.restore;
  const row = toRow(blankPage("43547c77-cb6b-80cf-b885-f22bc6833323", "Tainted Vats"));
  await noteRecap(env, new Budget(10), campaign, row, BODY);
  const res = await postRecap(env, "cos2", "43547c77cb6b80cfb885f22bc6833323");
  assert.ok(res.ok);
  assert.equal(sentTo, "1581029869842735157"); // the private test channel, not #cos2-recaps
  assert.equal(sent.embeds[0].title, "TL;DR · Session 21: Tainted Vats");
  assert.equal(sent.components[0].components[0].custom_id, "followup:recap-cos2-43547c77cb6b80cfb885f22bc6833323");
  assert.equal(sent.components.length, 1); // only the Ask button; the links live in the card
  assert.equal(sent.components[0].components[0].style, 1);
  const d = sent.embeds[0].description;
  assert.match(d, /📖 \[Full recap\]\(https:\/\/www\.notion\.so\/43547c77cb6b80cfb885f22bc6833323\)/);
  assert.match(d, /📚 \[Notion wiki\]/);
  assert.match(d, /🧠 \[Notebook wiki\]\(https:\/\/notebook\.google\.com\/notebook\/594c23ff/);
  assert.match(d, /🎧 \[Podcast\]\(https:\/\/open\.spotify\.com\/show\//); // no episode link yet: the table's podcast page
  assert.match(sent.embeds[0].description, /vat room\.\n\nIt was/);
  assert.deepEqual(sent.allowed_mentions, { parse: [] });

  // The follow-up conversation knows the table and starts from the TL;DR, even once expired.
  await kv.delete("conv:recap-cos2-43547c77cb6b80cfb885f22bc6833323");
  const conv = await conversationFromRecapId(env, "recap-cos2-43547c77cb6b80cfb885f22bc6833323");
  assert.equal(conv?.campaign, "cos2");
  assert.match(conv!.turns[0].a, /vat room/);
  assert.equal((await listRecaps(env))[0].posts[0].test, true);
});

test("recapMessage keeps long TL;DRs inside Discord's limits", () => {
  const msg = recapMessage({ campaign: "cos2", pageId: "a".repeat(32), title: "T".repeat(300), tldr: "x".repeat(5000), url: "https://www.notion.so/x", seenAt: 0, posts: [] });
  assert.ok(msg.embeds[0].title!.length <= 256);
  assert.ok(msg.embeds[0].description!.length <= 4000);
});

test("the card links the wiki and the session audio, and posted cards update when the page changes", async () => {
  const kv = new FakeKV();
  const env: any = { LORE: kv, NOTION_TOKEN: "n", DISCORD_BOT_TOKEN: "b" };
  const edits: any[] = [];
  const m = mockFetch((url, init) => {
    if (url.includes("discord.com/api/v10/channels/") && init.method === "PATCH") {
      edits.push(JSON.parse(String(init.body)));
      return jsonRes({});
    }
    if (url.includes("discord.com/api/v10/channels/")) return jsonRes({ id: "msg1" });
  });
  restore = m.restore;
  const cos2: Campaign = { ...campaign, playerWikiUrl: "https://www.notion.so/wiki" };
  const page = (audio: string | null) =>
    toRow({
      object: "page",
      id: "43547c77-cb6b-80cf-b885-f22bc6833323",
      last_edited_time: "e",
      properties: {
        Page: { type: "title", title: [{ plain_text: "Tainted Vats" }] },
        Session: { type: "number", number: 20 },
        "Audio Log": { type: "url", url: audio },
      },
    });
  await noteRecap(env, new Budget(10), cos2, page(null), BODY);
  await postRecap(env, "cos2", "43547c77cb6b80cfb885f22bc6833323");
  const note = await noteRecap(env, new Budget(10), cos2, page("https://creators.spotify.com/ep1"), BODY);
  assert.match(note!, /updated 1 posted TL;DR card/);
  assert.match(edits[0].embeds[0].description, /🎧 \[Session audio\]\(https:\/\/creators\.spotify\.com\/ep1\)/);
  assert.doesNotMatch(edits[0].embeds[0].description, /Podcast/);
});
