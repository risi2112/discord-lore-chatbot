// Minimal types for the bindings this Worker uses.

export interface AiSearchChunk {
  id?: string;
  text: string;
  score?: number;
  item?: { key?: string; timestamp?: number; metadata?: Record<string, string> };
}

export interface AiSearchInstance {
  search(options: {
    query?: string;
    messages?: { role: string; content: string }[];
    ai_search_options?: Record<string, unknown>;
  }): Promise<{ chunks?: AiSearchChunk[] }>;
  items: {
    upload(
      name: string,
      content: string | Blob | ReadableStream,
      options?: { metadata?: Record<string, string> },
    ): Promise<{ id: string; key?: string }>;
    delete(itemId: string): Promise<void>;
  };
}

export interface Env {
  AI: { run(model: string, input: Record<string, unknown>): Promise<unknown> };
  ASSETS?: { fetch(req: Request | string): Promise<Response> };
  PUBLIC_URL?: string;
  LORE: KVNamespace;

  // Public Discord app values (wrangler.jsonc "vars")
  DISCORD_PUBLIC_KEY: string;
  DISCORD_APPLICATION_ID: string;

  // Secrets (set in the Cloudflare dashboard, never in code)
  DISCORD_BOT_TOKEN: string;
  NOTION_TOKEN: string;
  ADMIN_KEY: string;
  ANTHROPIC_API_KEY?: string;
  DISCORD_CLIENT_SECRET?: string; // for "Log in with Discord" on the dashboard
  SESSION_SECRET?: string; // optional; signs dashboard logins (ADMIN_KEY is used if unset)
  DASHBOARD_USER_IDS?: string; // optional; extra Discord user ids allowed in (the app owner always is)

  // Settings (wrangler.jsonc "vars")
  ANSWER_MODEL?: string; // "workers-ai" or "claude"
  WORKERS_AI_MODEL?: string;
  CLAUDE_MODEL?: string;
  MAX_PAGES_PER_SYNC?: string;
  LOG_DATA_SOURCE?: string; // Notion "Arri Helper Log" data source; empty = no logging
  TRIVIA_DATA_SOURCE?: string; // Notion "Trivia Queue" data source; empty = no trivia

  // AI Search instances, one per campaign, looked up by name from config.ts
  [binding: string]: unknown;
}

export function searchFor(env: Env, binding: string): AiSearchInstance {
  const inst = env[binding] as AiSearchInstance | undefined;
  if (!inst || typeof (inst as AiSearchInstance).search !== "function") {
    throw new Error(`AI Search binding "${binding}" is missing from wrangler.jsonc`);
  }
  return inst;
}
