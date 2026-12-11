// Fakes for Cloudflare bindings and outside APIs used in tests.

export class FakeKV {
  store = new Map<string, string>();
  meta = new Map<string, unknown>();
  writes = 0;
  async get(key: string, type?: string): Promise<any> {
    const v = this.store.get(key);
    if (v == null) return null;
    return type === "json" ? JSON.parse(v) : v;
  }
  async put(key: string, value: string, opts?: { metadata?: unknown }) {
    this.writes++;
    this.store.set(key, value);
    if (opts?.metadata !== undefined) this.meta.set(key, opts.metadata);
  }
  async list(opts: { prefix?: string } = {}) {
    const keys = [...this.store.keys()]
      .filter((k) => k.startsWith(opts.prefix ?? ""))
      .sort()
      .map((name) => ({ name, metadata: this.meta.get(name) }));
    return { keys, list_complete: true };
  }
  async delete(key: string) {
    this.store.delete(key);
  }
}

export class FakeSearch {
  items_: Map<string, { key: string; text: string }> = new Map();
  deleted: string[] = [];
  next = 1;
  searchResult: any = { chunks: [] };
  lastSearch: any;
  items = {
    upload: async (name: string, content: any) => {
      const id = `item${this.next++}`;
      this.items_.set(id, { key: name, text: String(content) });
      return { id, key: name };
    },
    delete: async (id: string) => {
      if (!this.items_.has(id)) throw new Error("no such item");
      this.items_.delete(id);
      this.deleted.push(id);
    },
  };
  async search(opts: any) {
    this.lastSearch = opts;
    return this.searchResult;
  }
}

type Handler = (url: string, init: RequestInit) => Response | Promise<Response> | undefined;

export function mockFetch(handler: Handler) {
  const calls: { url: string; init: RequestInit }[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: any, init: RequestInit = {}) => {
    const url = typeof input === "string" ? input : input.url;
    calls.push({ url, init });
    const res = await handler(url, init);
    if (!res) throw new Error(`unexpected fetch ${url}`);
    return res;
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = original) };
}

export const jsonRes = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

export function rt(text: string) {
  return [{ type: "text", plain_text: text }];
}

export function journalPage(id: string, title: string, session: number, edited: string) {
  return {
    object: "page",
    id,
    last_edited_time: edited,
    properties: {
      Page: { type: "title", title: rt(title) },
      Session: { type: "number", number: session },
      "Session Date": { type: "date", date: { start: "2026-12-04" } },
      Area: { type: "multi_select", multi_select: [{ name: "Wizard of Wines Winery" }] },
    },
  };
}

export function wikiPage(id: string, name: string, tags: string, where: string, edited: string) {
  return {
    object: "page",
    id,
    last_edited_time: edited,
    properties: {
      Name: { type: "title", title: rt(name) },
      Tags: { type: "multi_select", multi_select: [{ name: tags }] },
      Where: { type: "multi_select", multi_select: [{ name: where }] },
      Relevant: { type: "checkbox", checkbox: false },
    },
  };
}

export function para(text: string, extra: Record<string, unknown> = {}) {
  return { object: "block", id: `b-${Math.random()}`, type: "paragraph", has_children: false, paragraph: { rich_text: rt(text) }, ...extra };
}
