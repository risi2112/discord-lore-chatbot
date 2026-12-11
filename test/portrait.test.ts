import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { CAMPAIGNS } from "../src/config";
import { buildContext } from "../src/sync";
import { fetchPicture, personAskedAbout } from "../src/portrait";
import worker from "../src/index";
import { FakeKV, FakeSearch, jsonRes, mockFetch } from "./helpers";

let restore: (() => void) | undefined;
afterEach(() => restore?.());

const people = [
  { name: "Ireena Kolyana", pageId: "p-ireena" },
  { name: "Ismark Kolyana", pageId: "p-ismark" },
  { name: "Father Donavich", pageId: "p-donavich" },
  { name: "Parriwimple", pageId: "p-parri" },
];

test("pictures only for questions about who someone is", () => {
  assert.equal(personAskedAbout("Who is Ireena?", people)?.pageId, "p-ireena");
  assert.equal(personAskedAbout("who's ismark", people)?.pageId, "p-ismark");
  assert.equal(personAskedAbout("Tell me about Father Donavich", people)?.pageId, "p-donavich");
  assert.equal(personAskedAbout("Ireena?", people)?.pageId, "p-ireena");
  assert.equal(personAskedAbout("Who is perriwimple?", people)?.pageId, "p-parri");
  assert.equal(personAskedAbout("who is irena", people)?.pageId, "p-ireena");
  assert.equal(personAskedAbout("Where did Ireena go after the funeral?", people), undefined);
  assert.equal(
    personAskedAbout('What\'s happening with the "Wine Flowing Again" what are the details for Break the Curse?', people),
    undefined,
  );
  assert.equal(personAskedAbout("What is Ireena's relationship with Strahd?", people), undefined);
  assert.equal(personAskedAbout("What do we know about Ismark?", people)?.pageId, "p-ismark");
  assert.equal(personAskedAbout("Who is the burgomaster?", people), undefined);
  // "Kolyana" alone is ambiguous; the full name wins.
  assert.equal(personAskedAbout("Who is Ireena Kolyana?", people)?.pageId, "p-ireena");
});

test("the wiki's NPC and player cards become the people list", () => {
  const ctx = buildContext(
    [],
    [
      { id: "a", edited: "", title: "Ireena Kolyana", props: { Tags: "NPC" } },
      { id: "b", edited: "", title: "Vallaki", props: { Tags: "Location" } },
      { id: "c", edited: "", title: "Gwynolin", props: { Tags: "Player" } },
    ] as any,
  );
  assert.deepEqual(ctx.people, [
    { name: "Ireena Kolyana", pageId: "a" },
    { name: "Gwynolin", pageId: "c" },
  ]);
});

test("fetchPicture downloads the first image on the card", async () => {
  const m = mockFetch((url) => {
    if (url.startsWith("https://api.notion.com/v1/blocks/p-ireena/children"))
      return jsonRes({ results: [{ type: "image", image: { type: "file", file: { url: "https://files.example/ireena.webp?sig=1" } } }] });
    if (url.startsWith("https://files.example/")) return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/webp" } });
  });
  restore = m.restore;
  const pic = await fetchPicture("t", "p-ireena");
  assert.equal(pic?.filename, "portrait.webp");
  assert.deepEqual([...pic!.bytes], [1, 2, 3]);
});

test("a card without a picture just answers", async () => {
  const m = mockFetch((url) => {
    if (url.startsWith("https://api.notion.com/v1/blocks/")) return jsonRes({ results: [{ type: "paragraph", paragraph: {} }] });
  });
  restore = m.restore;
  assert.equal(await fetchPicture("t", "p-x"), null);
});

test("Who is Ireena? posts her picture with the answer", async () => {
  const c = CAMPAIGNS[0];
  c.channelIds.push("123");
  try {
    const kv = new FakeKV();
    kv.store.set(
      "context:cos2",
      JSON.stringify({ roster: "", sessions: "", labels: { "wiki-pireena.md": "Wiki: Ireena Kolyana" }, people: [{ name: "Ireena Kolyana", pageId: "p-ireena" }] }),
    );
    const search = new FakeSearch();
    const env: any = {
      LORE: kv,
      SEARCH_COS2: search,
      AI: { run: async () => ({ response: "TITLE: Ireena\nIreena Kolyana is Ismark's sister.\nSOURCES: Wiki: Ireena Kolyana" }) },
      NOTION_TOKEN: "n",
      DISCORD_APPLICATION_ID: "app",
    };
    let form: FormData | undefined;
    const m = mockFetch((url, init) => {
      if (url.startsWith("https://api.notion.com/v1/blocks/p-ireena/children"))
        return jsonRes({ results: [{ type: "image", image: { type: "file", file: { url: "https://files.example/i.webp" } } }] });
      if (url.startsWith("https://files.example/")) return new Response(new Uint8Array([9]), { headers: { "content-type": "image/webp" } });
      if (url === "https://discord.com/api/v10/webhooks/app/tok" && init.method === "POST") {
        form = init.body as FormData;
        return jsonRes({ id: "m" });
      }
      if (url.endsWith("/messages/@original")) return new Response(null, { status: 204 });
    });
    restore = m.restore;
    const pending: Promise<unknown>[] = [];
    const ctx: any = { waitUntil: (p: Promise<unknown>) => pending.push(p) };
    const { req, pub } = await (await import("./sign")).signed({
      type: 2,
      token: "tok",
      channel_id: "123",
      member: { user: { id: "1", global_name: "June" } },
      data: { name: "q", options: [{ name: "question", value: "Who is Ireena?" }] },
    });
    await worker.fetch(req, { ...env, DISCORD_PUBLIC_KEY: pub }, ctx);
    await Promise.all(pending);
    assert.ok(form instanceof FormData);
    const payload = JSON.parse(String(form!.get("payload_json")));
    assert.equal(payload.embeds[0].thumbnail.url, "attachment://portrait.webp");
    assert.deepEqual(payload.attachments, [{ id: 0, filename: "portrait.webp" }]);
    assert.ok(form!.get("files[0]"));
  } finally {
    c.channelIds.pop();
  }
});
