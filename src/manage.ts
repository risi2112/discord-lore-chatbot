// Arri's controls for a posted game: edit it, cancel it, bring it back.
//
// - When a trivia post goes up, Arri gets a DM card with Edit post and Cancel game buttons.
//   Right-clicking a post and picking Apps > Edit game gives her the same card privately.
// - Every action checks that the person clicking owns the Discord app.
// - Changes are stored by editGame (trivia.ts) and the post is redrawn in place, so answers,
//   d6s and attendance stay.
// - Only a new time, a cancellation and bringing a game back ping, once, the players who are in.
// - The morning trivia task compares posted games with Arri's calendar and sets the queue row's
//   Calendar field to "Off" or "Moved". The bot asks her about it here and never acts by itself.

import { CAMPAIGNS } from "./config";
import { EPHEMERAL, ResponseType, clip, editOriginal, json } from "./discord";
import type { Env } from "./env";
import { propValue } from "./notion";
import { getSettings, type TriviaText } from "./settings";
import {
  cleanMessage,
  closeAt,
  discord,
  editGame,
  editPost,
  ensureThread,
  getGame,
  getOpen,
  loadRsvps,
  notion,
  privately,
  rosterText,
  threadName,
  touchedAt,
  whenTag,
  type Game,
  type GameEdit,
} from "./trivia";
import { formatWhen, parseWhen } from "./when";

export const MANAGE_PREFIX = "gm:";
export const MANAGE_COMMAND = "Edit game";

const why = (err: unknown) => (err instanceof Error ? err.message : String(err));
const KEEP_SECONDS = 90 * 24 * 60 * 60;
const cardKey = (id: string) => `manage:card:${id}`;
const askedKey = (id: string) => `manage:asked:${id}`;

interface Card {
  channelId: string;
  messageId: string;
  content: string;
}

// The Discord app's owner (or its team members), plus anyone in DASHBOARD_USER_IDS.
export async function ownerIds(env: Env): Promise<Set<string>> {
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

const clickerId = (interaction: any) => String(interaction.member?.user?.id ?? interaction.user?.id ?? "");
const campaignOf = (g: Game) => CAMPAIGNS.find((c) => c.id === g.campaign);
const started = (g: Game, now = Date.now()) => now >= Date.parse(g.start);

// --- The card ---

async function card(env: Env, g: Game, t: TriviaText, note?: string) {
  const campaign = campaignOf(g);
  const link = `https://discord.com/channels/${campaign?.guildId ?? "@me"}/${g.channelId}/${g.messageId}`;
  const lines = [
    `**${campaign?.name ?? "Game night"}**`,
    g.off ? `❌ **Cancelled**${g.why ? `: ${g.why}` : ""} · was ${whenTag(g.start)}` : `🗓️ ${whenTag(g.start)}`,
    ...(g.note ? [`📝 ${g.note}`] : []),
    rosterText(await loadRsvps(env, g.id), false, t),
    `[Go to the post](${link})`,
    ...(note ? [`\n${note}`] : []),
  ];
  const button = (label: string, action: string, emoji: string, style = 2) => ({
    type: 2,
    style,
    label,
    custom_id: `${MANAGE_PREFIX}${action}:${g.id}`,
    emoji: { name: emoji },
  });
  const edit = button("Edit post", "edit", "✏️");
  return {
    content: clip(lines.join("\n"), 2000),
    components: [{ type: 1, components: g.off ? [button("Bring it back", "back", "↩️"), edit] : [edit, button("Cancel game", "cancel", "❌")] }],
  };
}

async function dm(env: Env, userId: string, message: { content: string; components: unknown[] }) {
  const channel = await discord(env, "/users/@me/channels", "POST", { recipient_id: userId });
  const sent = await discord(env, `/channels/${channel.id}/messages`, "POST", { ...message, allowed_mentions: { parse: [] } });
  return { channelId: String(channel.id), messageId: String(sent.id) };
}

const saveCard = (env: Env, id: string, c: Card) => env.LORE.put(cardKey(id), JSON.stringify(c), { expirationTtl: KEEP_SECONDS });

// Keeps the DM card in step with the game (for changes made from anywhere else).
async function refreshCard(env: Env, g: Game, t: TriviaText, skipMessageId?: string) {
  const saved = await env.LORE.get<Card>(cardKey(g.id), "json");
  if (!saved) return;
  const next = await card(env, g, t);
  if (saved.content === next.content) return;
  if (saved.messageId !== skipMessageId) {
    await discord(env, `/channels/${saved.channelId}/messages/${saved.messageId}`, "PATCH", { ...next, allowed_mentions: { parse: [] } });
  }
  await saveCard(env, g.id, { ...saved, content: next.content });
}

// --- Forms ---

function textInput(id: string, label: string, opts: { value?: string; placeholder?: string; long?: boolean; required?: boolean; max: number }) {
  return {
    type: 1,
    components: [
      {
        type: 4,
        custom_id: id,
        label,
        style: opts.long ? 2 : 1,
        required: !!opts.required,
        max_length: opts.max,
        ...(opts.value ? { value: opts.value } : {}),
        ...(opts.placeholder ? { placeholder: opts.placeholder } : {}),
      },
    ],
  };
}

// The post's text without the "Tap your answer" line the bot adds.
function editableBody(g: Game, t: TriviaText): string {
  const body = g.body.trimEnd();
  return body.endsWith(t.tapLine) ? body.slice(0, -t.tapLine.length).trimEnd() : body;
}

const editForm = (g: Game, t: TriviaText) => ({
  custom_id: `${MANAGE_PREFIX}saveedit:${g.id}`,
  title: "Edit post",
  components: [
    textInput("body", "Post text (keep A to D in the same order)", { value: editableBody(g, t), long: true, required: true, max: 1700 }),
    textInput("when", "Game date and time (Eastern)", { value: formatWhen(g.start), required: true, max: 60 }),
    textInput("note", "Note to players (optional)", { value: g.note, placeholder: "We're starting late tonight", max: 200 }),
  ],
});

const cancelForm = (g: Game) => ({
  custom_id: `${MANAGE_PREFIX}savecancel:${g.id}`,
  title: "Cancel this game",
  components: [textInput("why", "Message to players (optional)", { placeholder: "Too many people out, see you in January", long: true, max: 300 })],
});

function input(components: any[] | undefined, id: string): string {
  for (const c of components || []) {
    if (c?.custom_id === id && typeof c.value === "string") return c.value.trim();
    const inner = input(c?.components ?? (c?.component ? [c.component] : undefined), id);
    if (inner) return inner;
  }
  return "";
}

// --- Making a change ---

// Saves the change, redraws the post, tells the thread and the queue, then updates the card she
// clicked. The change is saved first: if the redraw fails, the schedule tries again each minute.
async function apply(env: Env, interaction: any, before: Game, change: GameEdit, notice?: string) {
  const settings = await getSettings(env);
  const t = settings.text;
  const problems: string[] = [];
  const g = await editGame(env, before, change);
  const rsvps = await loadRsvps(env, g.id);

  await editPost(env, g, rsvps, Date.now() >= closeAt(g, settings.closeBeforeMinutes), t).catch((err) => {
    console.error("manage: post edit failed", why(err));
    problems.push("⚠️ Discord didn't take the change to the post. I'll keep trying for a few minutes.");
  });

  if (g.start !== before.start && g.threadId && threadName(g, t) !== threadName(before, t)) {
    await discord(env, `/channels/${g.threadId}`, "PATCH", { name: clip(threadName(g, t), 100) }).catch((err) => console.error("manage: thread rename failed", why(err)));
  }
  if (notice) {
    const going = Object.keys(rsvps).filter((u) => rsvps[u].s === "in").slice(0, 100);
    const thread = await ensureThread(env, g, t);
    const sent =
      thread &&
      (await discord(env, `/channels/${thread}/messages`, "POST", {
        content: clip(`${going.map((u) => `<@${u}>`).join(" ")} ${notice}`.trim(), 2000),
        allowed_mentions: { users: going },
      }).catch((err) => console.error("manage: notice failed", why(err))));
    if (!sent) problems.push("⚠️ I couldn't post in the game's thread, so players weren't pinged.");
  }

  // Keep the queue row in step, so the morning calendar check compares against the new time.
  await notion(env, `/pages/${g.id}`, "PATCH", {
    properties: {
      "Game start": { date: { start: g.start } },
      Status: { select: { name: g.off ? "Cancelled" : "Posted" } },
      Calendar: { select: null },
    },
  }).catch((err) => {
    console.error("manage: queue update failed", why(err));
    problems.push("⚠️ The Trivia Queue in Notion didn't update.");
  });
  await env.LORE.delete(askedKey(g.id));

  await editOriginal(env.DISCORD_APPLICATION_ID, interaction.token, await card(env, g, t, problems.join("\n") || undefined));
  await refreshCard(env, g, t, interaction.message?.id).catch((err) => console.error("manage: card refresh failed", why(err)));
}

// --- Clicks, forms and the right-click command ---

const NOT_YOURS = "Only Arri can change a game.";

// Apps > Edit game on a message.
export async function handleManageCommand(interaction: any, env: Env): Promise<Response> {
  if (!(await ownerIds(env)).has(clickerId(interaction))) return privately(NOT_YOURS);
  const target = String(interaction.data?.target_id ?? "");
  for (const id of await getOpen(env)) {
    const g = await getGame(env, id);
    if (!g || g.messageId !== target) continue;
    const c = await card(env, g, (await getSettings(env)).text);
    return json({ type: ResponseType.MESSAGE, data: { flags: EPHEMERAL, ...c, allowed_mentions: { parse: [] } } });
  }
  return privately("That isn't a game post I can edit. This works on trivia posts for games that haven't happened yet.");
}

export async function handleManage(interaction: any, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (!(await ownerIds(env)).has(clickerId(interaction))) return privately(NOT_YOURS);
  const [action, id, extra] = String(interaction.data?.custom_id ?? "").slice(MANAGE_PREFIX.length).split(":");
  const g = await getGame(env, id);
  if (!g) return privately("This game isn't active anymore.");
  const t = (await getSettings(env)).text;
  const form = (data: unknown) => json({ type: ResponseType.MODAL, data });
  const run = (work: Promise<void>) => {
    ctx.waitUntil(work.catch((err) => console.error("manage failed", action, g.id, why(err))));
    return json({ type: ResponseType.DEFERRED_UPDATE });
  };
  if (started(g) && action !== "keep") return privately("This game has already started, so I left the post as it was.");

  switch (action) {
    case "edit":
      return form(editForm(g, t));
    case "cancel":
      return g.off ? run(apply(env, interaction, g, {})) : form(cancelForm(g));

    case "saveedit": {
      const body = input(interaction.data.components, "body");
      const typed = input(interaction.data.components, "when");
      const note = input(interaction.data.components, "note");
      if (!body) return privately("The post needs some text, so nothing was changed.");
      // The form shows minutes only; leaving it alone must not count as a new time.
      const start = typed === formatWhen(g.start) ? g.start : parseWhen(typed, g.start);
      if (!start) return privately(`I couldn't read "${clip(typed, 60)}" as a date and time, so nothing was changed. Try it like this: ${formatWhen(g.start)}`);
      if (Date.parse(start) <= Date.now()) return privately(`${formatWhen(start)} is in the past, so nothing was changed.`);
      const moved = start !== g.start && !g.off;
      return run(apply(env, interaction, g, { body: cleanMessage(body, t.tapLine), start, note }, moved ? `the game moved to ${whenTag(start)}.` : undefined));
    }

    case "savecancel": {
      // Submitting twice must not ping twice.
      if (g.off) return run(apply(env, interaction, g, {}));
      const reason = input(interaction.data.components, "why");
      return run(apply(env, interaction, g, { off: true, why: reason }, `this game is cancelled.${reason ? ` ${reason}` : ""}`));
    }
    case "back":
      if (!g.off) return run(apply(env, interaction, g, {}));
      return run(apply(env, interaction, g, { off: false, why: "" }, `the game is back on for ${whenTag(g.start)}.`));

    // Answers to the calendar question.
    case "move": {
      const start = new Date(Number(extra) * 1000).toISOString();
      if (!(Date.parse(start) > Date.now())) return privately("That time has already passed.");
      const moved = start !== g.start;
      return run(apply(env, interaction, g, { start }, moved && !g.off ? `the game moved to ${whenTag(start)}.` : undefined));
    }
    case "keep":
      return run(
        (async () => {
          await notion(env, `/pages/${g.id}`, "PATCH", { properties: { Calendar: { select: { name: "Kept" } } } });
          await editOriginal(env.DISCORD_APPLICATION_ID, interaction.token, await card(env, g, t, "Okay, I left the post as it is."));
        })(),
      );
  }
  return privately("Unknown button.");
}

// --- On the schedule ---

const CALENDAR_EVERY_MINUTES = 5;
// Also remembered here, in case storage hasn't caught up by the next minute's run.
const sentCards = new WeakMap<object, Set<string>>();

// Sends the card for each new post, keeps its attendance current, and asks about calendar
// changes. Returns the number of outside calls made.
export async function manageTick(env: Env, now = Date.now()): Promise<number> {
  if (!env.DISCORD_BOT_TOKEN || !env.TRIVIA_DATA_SOURCE || !env.NOTION_TOKEN) return 0;
  const t = (await getSettings(env)).text;
  let calls = 0;
  let owner: string | undefined;
  const ownerId = async () => (owner ??= [...(await ownerIds(env))].pop());
  const seen = sentCards.get(env.LORE as object) ?? new Set<string>();
  sentCards.set(env.LORE as object, seen);

  for (const id of await getOpen(env)) {
    try {
      const g = await getGame(env, id);
      if (!g || started(g, now)) continue;
      if (!(await env.LORE.get(cardKey(id)))) {
        if (seen.has(id)) continue;
        const to = await ownerId();
        if (!to) continue;
        const c = await card(env, g, t);
        calls += 2;
        seen.add(id);
        await saveCard(env, id, { ...(await dm(env, to, c)), content: c.content });
      } else if (now - (await touchedAt(env, id)) < 3 * 60_000) {
        calls++;
        await refreshCard(env, g, t);
      }
    } catch (err) {
      console.error("manage card failed", id, why(err));
    }
  }

  if (new Date(now).getUTCMinutes() % CALENDAR_EVERY_MINUTES === 3) {
    calls += await askAboutCalendar(env, t, ownerId, now).catch((err) => {
      console.error("calendar question failed", why(err));
      return 1;
    });
  }
  return calls;
}

async function askAboutCalendar(env: Env, t: TriviaText, ownerId: () => Promise<string | undefined>, now: number): Promise<number> {
  let calls = 1;
  const res = await notion(env, `/data_sources/${env.TRIVIA_DATA_SOURCE}/query`, "POST", {
    filter: { or: ["Off", "Moved"].map((name) => ({ property: "Calendar", select: { equals: name } })) },
    page_size: 5,
  });
  for (const page of res.results || []) {
    const id = String(page.id).replace(/-/g, "");
    const mark = (name: string | null) => {
      calls++;
      return notion(env, `/pages/${id}`, "PATCH", { properties: { Calendar: { select: name ? { name } : null } } });
    };
    const g = await getGame(env, id);
    const kind = propValue(page.properties?.Calendar);
    const to = page.properties?.["Calendar start"]?.date?.start as string | undefined;
    const newStart = kind === "Moved" && to?.includes("T") ? Date.parse(to) : NaN;
    // Nothing to ask: the game is over, already cancelled, or already at that time.
    if (!g || started(g, now) || g.off || (kind === "Moved" && !(newStart > now && newStart !== Date.parse(g.start)))) {
      await mark(null);
      continue;
    }
    if (await env.LORE.get(askedKey(id))) {
      await mark("Asked");
      continue;
    }
    const owner = await ownerId();
    if (!owner) continue;
    const name = campaignOf(g)?.name ?? "Your game";
    const button = (label: string, custom: string, style = 2) => ({ type: 2, style, label, custom_id: `${MANAGE_PREFIX}${custom}` });
    calls += 2;
    await dm(env, owner, {
      content:
        kind === "Moved"
          ? `📆 **${name}** is at ${whenTag(new Date(newStart).toISOString())} on your calendar, but the post says ${whenTag(g.start)}. Update the post? Players who are in get one ping.`
          : `📆 **${name}** on ${whenTag(g.start)} isn't on your calendar anymore. Cancel it? Nothing changes unless you tap.`,
      components: [
        {
          type: 1,
          components: [
            kind === "Moved" ? button("Update the time", `move:${id}:${Math.floor(newStart / 1000)}`, 1) : button("Cancel game", `cancel:${id}`, 4),
            button(kind === "Moved" ? "Leave it" : "Keep it", `keep:${id}`),
          ],
        },
      ],
    });
    await env.LORE.put(askedKey(id), "1", { expirationTtl: 7 * 24 * 3600 });
    await mark("Asked");
  }
  return calls;
}
