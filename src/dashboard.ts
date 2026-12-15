// The dashboard's sign-in and JSON API. The page itself is public/dashboard.html.
//
// Sign-in: "Log in with Discord" (OAuth, identify scope only). Only the owner of the
// Discord app (Arri), or IDs listed in DASHBOARD_USER_IDS, get in. The admin password
// (ADMIN_KEY) also works, as a fallback. Sessions are a signed cookie that lasts 30 days.

import { CAMPAIGNS } from "./config";
import { json } from "./discord";
import type { Env } from "./env";
import { DEFAULT_TEXT, defaultSettings, getSettings, saveSettings } from "./settings";
import { listRecaps, postRecap } from "./recaps";
import {
  closeAt,
  discord,
  getGame,
  getOpen,
  linkCheckboxes,
  loadD6s,
  loadPending,
  loadPlayer,
  loadRsvps,
  notion,
  saveD6s,
  savePending,
  toggleD6,
  triviaTick,
  type D6,
} from "./trivia";

const SESSION_COOKIE = "lm_session";
const STATE_COOKIE = "lm_state";
const SESSION_DAYS = 30;
const enc = new TextEncoder();

// --- Cookies and signing ---

function cookies(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.get("cookie") || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

const cookie = (name: string, value: string, maxAge: number) =>
  `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function fromB64url(s: string): string {
  return atob(s.replace(/-/g, "+").replace(/_/g, "/"));
}

function signingKey(env: Env): string | undefined {
  return env.SESSION_SECRET || env.ADMIN_KEY || undefined;
}

async function hmac(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(data))));
}

function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export interface Session {
  u: string; // Discord user id, or "admin"
  n: string; // name to show
  exp: number;
}

export async function makeSession(env: Env, u: string, n: string): Promise<string> {
  const secret = signingKey(env);
  if (!secret) throw new Error("no signing key");
  const payload = b64url(enc.encode(JSON.stringify({ u, n, exp: Date.now() + SESSION_DAYS * 86_400_000 } satisfies Session)));
  return `${payload}.${await hmac(secret, payload)}`;
}

export async function readSession(env: Env, req: Request): Promise<Session | null> {
  const secret = signingKey(env);
  const raw = cookies(req)[SESSION_COOKIE];
  if (!secret || !raw) return null;
  const [payload, sig] = raw.split(".");
  if (!payload || !sig || !sameText(sig, await hmac(secret, payload))) return null;
  try {
    const s = JSON.parse(fromB64url(payload)) as Session;
    return s.exp > Date.now() ? s : null;
  } catch {
    return null;
  }
}

// The Discord app's owner (or its team members), plus anyone in DASHBOARD_USER_IDS.
async function allowedUsers(env: Env): Promise<Set<string>> {
  const ids = new Set((env.DASHBOARD_USER_IDS || "").split(",").map((s) => s.trim()).filter(Boolean));
  let owners = await env.LORE.get<string[]>("dashboard:owners", "json").catch(() => null);
  if (!owners) {
    const app = await discord(env, "/applications/@me", "GET").catch(() => null);
    owners = [];
    if (app?.owner?.id) owners.push(String(app.owner.id));
    for (const m of app?.team?.members || []) if (m?.user?.id) owners.push(String(m.user.id));
    if (owners.length) await env.LORE.put("dashboard:owners", JSON.stringify(owners), { expirationTtl: 6 * 3600 });
  }
  for (const o of owners) ids.add(o);
  return ids;
}

const redirectUri = (env: Env, req: Request) => `${env.PUBLIC_URL || new URL(req.url).origin}/auth/callback`;

function page(title: string, message: string, status = 200): Response {
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<body style="font:16px/1.5 system-ui,sans-serif;background:#1e1f22;color:#dbdee1;display:grid;place-items:center;min-height:100vh;margin:0">
<div style="max-width:420px;padding:24px;text-align:center"><h1 style="font-size:20px;color:#fff">${esc(title)}</h1><p>${esc(message)}</p>
<p><a href="/dashboard" style="color:#00a8fc">Back to the dashboard</a></p></div>`,
    { status, headers: { "content-type": "text/html; charset=utf-8" } },
  );
}

async function handleAuth(req: Request, env: Env, url: URL): Promise<Response> {
  if (url.pathname === "/auth/login") {
    if (!env.DISCORD_CLIENT_SECRET) return page("Discord login isn't set up yet", "Add the DISCORD_CLIENT_SECRET secret in Cloudflare, then try again. The admin password works meanwhile.", 503);
    const state = b64url(crypto.getRandomValues(new Uint8Array(16)));
    const target = new URL("https://discord.com/oauth2/authorize");
    target.searchParams.set("client_id", env.DISCORD_APPLICATION_ID);
    target.searchParams.set("response_type", "code");
    target.searchParams.set("scope", "identify");
    target.searchParams.set("redirect_uri", redirectUri(env, req));
    target.searchParams.set("state", state);
    target.searchParams.set("prompt", "none");
    return new Response(null, { status: 302, headers: { location: target.toString(), "set-cookie": cookie(STATE_COOKIE, state, 600) } });
  }

  if (url.pathname === "/auth/callback") {
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    if (!code || !state || state !== cookies(req)[STATE_COOKIE]) return page("Login didn't finish", "The login link expired or was opened in another browser. Try again.", 400);
    const tokenRes = await fetch("https://discord.com/api/v10/oauth2/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: env.DISCORD_APPLICATION_ID,
        client_secret: env.DISCORD_CLIENT_SECRET || "",
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri(env, req),
      }),
    });
    if (!tokenRes.ok) {
      console.error("dashboard oauth token failed", tokenRes.status, (await tokenRes.text()).slice(0, 200));
      return page("Login didn't finish", "Discord didn't accept the login. Check that the redirect URL is added in the Discord Developer Portal.", 400);
    }
    const token: any = await tokenRes.json();
    const meRes = await fetch("https://discord.com/api/v10/users/@me", { headers: { Authorization: `Bearer ${token.access_token}` } });
    if (!meRes.ok) return page("Login didn't finish", "Couldn't read your Discord account. Try again.", 400);
    const me: any = await meRes.json();
    if (!(await allowedUsers(env)).has(String(me.id))) return page("Not allowed", "This dashboard is only for the bot's owner.", 403);
    const session = await makeSession(env, String(me.id), me.global_name || me.username || "you");
    const headers = new Headers({ location: "/dashboard" });
    headers.append("set-cookie", cookie(SESSION_COOKIE, session, SESSION_DAYS * 86_400));
    headers.append("set-cookie", cookie(STATE_COOKIE, "", 0));
    return new Response(null, { status: 302, headers });
  }

  if (url.pathname === "/auth/password" && req.method === "POST") {
    const body: any = await req.json().catch(() => ({}));
    if (!env.ADMIN_KEY || typeof body.password !== "string" || !sameText(body.password, env.ADMIN_KEY)) {
      return json({ error: "That password isn't right." }, 401);
    }
    const session = await makeSession(env, "admin", "Admin");
    return new Response(JSON.stringify({ ok: true }), {
      headers: { "content-type": "application/json", "set-cookie": cookie(SESSION_COOKIE, session, SESSION_DAYS * 86_400) },
    });
  }

  if (url.pathname === "/auth/logout") {
    return new Response(null, { status: 302, headers: { location: "/dashboard", "set-cookie": cookie(SESSION_COOKIE, "", 0) } });
  }
  return new Response("Not found", { status: 404 });
}

// --- API ---

const campaignList = () => CAMPAIGNS.map((c) => ({ id: c.id, name: c.name, table: c.triviaTable }));

async function listKeys(env: Env, prefix: string): Promise<{ name: string; metadata?: unknown }[]> {
  const out: { name: string; metadata?: unknown }[] = [];
  let cursor: string | undefined;
  do {
    const res: any = await env.LORE.list({ prefix, cursor });
    out.push(...(res.keys || []));
    cursor = res.list_complete ? undefined : res.cursor;
  } while (cursor);
  return out;
}

// Every server the bot is in, with its text channels, for the channel pickers.
async function channelList(env: Env) {
  const cached = await env.LORE.get("dashboard:channels", "json").catch(() => null);
  if (cached) return cached;
  const guilds: any[] = (await discord(env, "/users/@me/guilds", "GET").catch(() => [])) || [];
  const out = [];
  for (const g of guilds.slice(0, 10)) {
    const channels: any[] = (await discord(env, `/guilds/${g.id}/channels`, "GET").catch(() => [])) || [];
    const categories = new Map(channels.filter((c) => c.type === 4).map((c) => [c.id, c]));
    const text = channels
      .filter((c) => c.type === 0 || c.type === 5)
      .map((c) => {
        const cat = categories.get(c.parent_id);
        return { id: c.id, name: c.name, category: cat?.name ?? "", order: [cat?.position ?? -1, c.position ?? 0] };
      })
      .sort((a, b) => a.order[0] - b.order[0] || a.order[1] - b.order[1])
      .map(({ order: _o, ...c }) => c);
    out.push({ id: g.id, name: g.name, channels: text });
  }
  await env.LORE.put("dashboard:channels", JSON.stringify(out), { expirationTtl: 300 });
  return out;
}

async function d6Overview(env: Env) {
  const keys = await listKeys(env, "trivia:d6:");
  const players: Record<string, { userId: string; name: string; d6s: D6[] }[]> = {};
  for (const c of CAMPAIGNS) players[c.id] = [];
  for (const k of keys) {
    const [, , campaign, userId] = k.name.split(":");
    if (!players[campaign]) continue;
    const [d6s, p] = await Promise.all([loadD6s(env, campaign, userId), loadPlayer(env, campaign, userId)]);
    if (d6s.length) players[campaign].push({ userId, name: p?.n ?? `Player ${userId.slice(-4)}`, d6s });
  }
  for (const list of Object.values(players)) list.sort((a, b) => a.name.localeCompare(b.name));
  // Everyone who has used a trivia button, for the "add a d6" picker.
  const known: Record<string, { userId: string; name: string }[]> = {};
  for (const c of CAMPAIGNS) {
    const pk = await listKeys(env, `trivia:player:${c.id}:`);
    known[c.id] = [];
    for (const k of pk) {
      const userId = k.name.split(":")[3];
      const p = await loadPlayer(env, c.id, userId);
      known[c.id].push({ userId, name: p?.n ?? userId });
    }
    known[c.id].sort((a, b) => a.name.localeCompare(b.name));
  }
  return { players, known, pending: await loadPending(env) };
}

async function queueOverview(env: Env) {
  const settings = await getSettings(env);
  let rows: any[] = [];
  let error: string | undefined;
  if (env.TRIVIA_DATA_SOURCE) {
    try {
      const res = await notion(env, `/data_sources/${env.TRIVIA_DATA_SOURCE}/query`, "POST", {
        sorts: [{ property: "Game start", direction: "descending" }],
        page_size: 25,
      });
      // Rows with a Recap link are TL;DRs, approved in the recap chat; they aren't trivia.
      rows = (res.results || []).filter((p: any) => !p.properties?.Recap?.url).map((p: any) => {
        const pr = p.properties || {};
        const txt = (x: any) => (x?.title || x?.rich_text || []).map((t: any) => t.plain_text).join("");
        return {
          id: p.id,
          name: txt(pr.Name),
          table: pr.Table?.select?.name ?? "",
          start: pr["Game start"]?.date?.start ?? "",
          answer: pr.Answer?.select?.name ?? "",
          status: pr.Status?.select?.name ?? "",
          note: txt(pr["Bot note"]),
          posted: pr["Posted message"]?.url ?? "",
          url: p.url,
        };
      });
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
  }
  const live = [];
  for (const id of await getOpen(env)) {
    const g = await getGame(env, id);
    if (!g) continue;
    const rsvps = await loadRsvps(env, id);
    const answers = await listKeys(env, `trivia:ans:${id}:`);
    let right = 0;
    for (const a of answers) if ((await env.LORE.get(a.name)) === g.answer) right++;
    const names = (s: string) => Object.values(rsvps).filter((r) => r.s === s).map((r) => r.n);
    live.push({
      id,
      campaign: g.campaign,
      label: g.label,
      start: g.start,
      closesAt: new Date(closeAt(g, settings.closeBeforeMinutes)).toISOString(),
      pinged: !!g.pinged,
      playing: names("in"),
      maybe: names("maybe"),
      out: names("out"),
      answers: answers.length,
      right,
    });
  }
  return { rows, live, error };
}

async function handleApi(req: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
  const session = await readSession(env, req);
  if (url.pathname === "/api/me") {
    if (!session) return json({ signedIn: false, discordLogin: !!env.DISCORD_CLIENT_SECRET, passwordLogin: !!env.ADMIN_KEY }, 401);
    return json({ signedIn: true, name: session.n, admin: session.u === "admin" });
  }
  if (!session) return json({ error: "Sign in first." }, 401);
  // Changes need this header, which other sites can't send without permission.
  if (req.method !== "GET" && req.headers.get("x-lore-dashboard") !== "1") return json({ error: "Bad request." }, 400);
  const body: any = req.method === "GET" ? {} : await req.json().catch(() => ({}));

  switch (`${req.method} ${url.pathname}`) {
    case "GET /api/settings":
      return json({ settings: await getSettings(env), defaults: defaultSettings(env), defaultText: DEFAULT_TEXT, campaigns: campaignList() });

    case "PUT /api/settings": {
      const r = await saveSettings(env, body);
      return r.ok ? json({ settings: r.settings }) : json({ errors: r.errors }, 400);
    }

    case "GET /api/channels":
      if (url.searchParams.get("refresh")) await env.LORE.delete("dashboard:channels");
      return json({ guilds: await channelList(env) });

    case "GET /api/d6s":
      return json(await d6Overview(env));

    case "POST /api/d6s/add": {
      const campaign = CAMPAIGNS.find((c) => c.id === body.campaign);
      const label = String(body.label ?? "").trim().slice(0, 60);
      if (!campaign || !label) return json({ error: "Pick a table and give the d6 a label, like a game date." }, 400);
      const id = `manual-${Date.now().toString(36)}`;
      if (body.userId) {
        const d6s = await loadD6s(env, campaign.id, String(body.userId));
        d6s.push({ id, label, used: false });
        await saveD6s(env, campaign.id, String(body.userId), d6s);
        const p = await loadPlayer(env, campaign.id, String(body.userId));
        ctx.waitUntil(linkCheckboxes(env, campaign, String(body.userId), p?.names ?? [], [id]));
        return json({ ok: true });
      }
      const name = String(body.name ?? "").trim().toLowerCase();
      if (!name) return json({ error: "Pick a player or type their Discord name." }, 400);
      const pending = await loadPending(env);
      pending.push({ id, campaign: campaign.id, names: [name], label, addedAt: Date.now() });
      await savePending(env, pending);
      return json({ ok: true, pending: true });
    }

    case "POST /api/d6s/toggle": {
      if (!CAMPAIGNS.some((c) => c.id === body.campaign)) return json({ error: "Unknown table." }, 400);
      await toggleD6(env, body.campaign, String(body.userId), String(body.id), ctx);
      return json({ ok: true });
    }

    case "POST /api/d6s/remove": {
      if (!CAMPAIGNS.some((c) => c.id === body.campaign)) return json({ error: "Unknown table." }, 400);
      const d6s = await loadD6s(env, body.campaign, String(body.userId));
      const gone = d6s.find((d) => d.id === body.id);
      await saveD6s(env, body.campaign, String(body.userId), d6s.filter((d) => d.id !== body.id));
      // Its checkbox goes to Notion's trash, where it can be restored.
      if (gone?.blockId) ctx.waitUntil(notion(env, `/blocks/${gone.blockId}`, "DELETE").catch((err) => console.error("checkbox delete failed", err)));
      return json({ ok: true });
    }

    case "POST /api/d6s/pending/remove": {
      await savePending(env, (await loadPending(env)).filter((p) => p.id !== body.id));
      return json({ ok: true });
    }

    case "GET /api/recaps": {
      const s = await getSettings(env);
      return json({ recaps: await listRecaps(env), testMode: s.recapTestMode });
    }

    case "POST /api/recaps/post": {
      if (!CAMPAIGNS.some((c) => c.id === body.campaign) || typeof body.pageId !== "string") return json({ error: "Unknown recap." }, 400);
      const r = await postRecap(env, body.campaign, body.pageId);
      return r.ok ? json({ ok: true, post: r.post }) : json({ error: r.error }, 400);
    }

    case "GET /api/queue":
      return json(await queueOverview(env));

    case "POST /api/queue/approve": {
      if (!env.TRIVIA_DATA_SOURCE || typeof body.id !== "string") return json({ error: "Unknown draft." }, 400);
      await notion(env, `/pages/${body.id}`, "PATCH", { properties: { Status: { select: { name: "Approved" } } } });
      // Post right away instead of waiting for the next minute.
      ctx.waitUntil(triviaTick(env).catch((err) => console.error("trivia run failed", err)));
      return json({ ok: true });
    }
  }
  return json({ error: "Not found." }, 404);
}

export async function handleDashboard(req: Request, env: Env, ctx: ExecutionContext): Promise<Response | null> {
  const url = new URL(req.url);
  if (url.pathname.startsWith("/auth/")) return handleAuth(req, env, url);
  if (url.pathname.startsWith("/api/")) {
    try {
      return await handleApi(req, env, ctx, url);
    } catch (err) {
      console.error("dashboard api failed", url.pathname, err instanceof Error ? err.message : String(err));
      return json({ error: "Something went wrong. Try again in a minute." }, 500);
    }
  }
  if (url.pathname === "/dashboard" || url.pathname === "/dashboard/") {
    if (!env.ASSETS) return new Response("Dashboard files missing", { status: 500 });
    const res = await env.ASSETS.fetch(new Request(new URL("/dashboard", url)));
    const headers = new Headers(res.headers);
    headers.set("cache-control", "no-store");
    headers.set("x-frame-options", "DENY");
    return new Response(res.body, { status: res.status, headers });
  }
  return null;
}
