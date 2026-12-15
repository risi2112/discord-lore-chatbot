import { answer } from "./answer";
import { BOT_NAME, BOT_PICTURE, BRANDING_VERSION, CAMPAIGNS, playerColor, type Campaign } from "./config";
import { campaignForChannelIn, getSettings } from "./settings";
import {
  THREAD_FULL_NOTE,
  conversationForThread,
  linkThread,
  loadConversation,
  newConversationId,
  saveConversation,
  threadFull,
  type Conversation,
  type Turn,
} from "./conversation";
import { answerLink, findRecentAnswer, journalStamp, questionKey, rememberAnswer } from "./recent";
import {
  COMMAND_NAMES,
  EPHEMERAL,
  FOLLOW_UP_PREFIX,
  InteractionType,
  ResponseType,
  clip,
  deleteMessage,
  followUpButton,
  followUpModal,
  cardSummary,
  json,
  postAnswerWithPing,
  registerCommands,
  sendMessage,
  setBotPicture,
  startThread,
  verifyDiscordRequest,
  type Embed,
  type Upload,
} from "./discord";
import { fetchPicture, personAskedAbout } from "./portrait";
import { Budget, logQuestion } from "./notion";
import type { Env } from "./env";
import { loadProgress, syncCampaign, type CampaignContext } from "./sync";
import { TRIVIA_PREFIX, handleTriviaComponent, triviaTick } from "./trivia";
import { handleDashboard } from "./dashboard";
import { MANAGE_COMMAND, MANAGE_PREFIX, handleManage, handleManageCommand, manageTick } from "./manage";
import { conversationFromRecapId } from "./recaps";

// The schedule fires every minute. A campaign with pages still to load syncs
// every time; one that is caught up only checks Notion every 5th minute.
const CAUGHT_UP_EVERY_MINUTES = 5;

function adminOk(req: Request, env: Env): boolean {
  const key = new URL(req.url).searchParams.get("key");
  return !!env.ADMIN_KEY && key === env.ADMIN_KEY;
}

// Registers /ask with Discord the first time the schedule runs (and again
// whenever COMMANDS_VERSION changes), so no manual step is needed.
const COMMANDS_VERSION = "4"; // bump when COMMANDS change

export async function ensureCommands(env: Env): Promise<void> {
  if (!env.DISCORD_BOT_TOKEN) return;
  if ((await env.LORE.get("commands-version")) === COMMANDS_VERSION) return;
  const res = await registerCommands(env.DISCORD_APPLICATION_ID, env.DISCORD_BOT_TOKEN);
  if (res.ok) await env.LORE.put("commands-version", COMMANDS_VERSION);
  else console.error("command registration failed", res.status, await res.text());
}

// Sets the bot's picture once (and again whenever BRANDING_VERSION changes).
export async function ensureBranding(env: Env): Promise<void> {
  if (!env.DISCORD_BOT_TOKEN || !env.ASSETS) return;
  if ((await env.LORE.get("branding-version")) === BRANDING_VERSION) return;
  const res = await env.ASSETS.fetch(new Request(`https://assets.local/${BOT_PICTURE}`));
  if (!res.ok) return console.error("bot picture missing", res.status);
  const problems = await setBotPicture(env.DISCORD_BOT_TOKEN, new Uint8Array(await res.arrayBuffer()), BOT_NAME);
  if (problems.length) console.error("bot picture", problems.join("; "));
  else await env.LORE.put("branding-version", BRANDING_VERSION);
}

// One run shares a single request budget across campaigns (the free plan allows
// 50 outside requests per run). Campaigns with pages still to load go first, taking
// turns by minute; caught-up campaigns are checked for edits every 5th minute.
async function syncAll(env: Env, minute?: number, only?: string, reserved = 0) {
  const results: Record<string, unknown> = {};
  const budget = new Budget(Math.max(10, 45 - reserved));
  let pagesLeft = Math.max(1, Number(env.MAX_PAGES_PER_SYNC || 5));
  const campaigns = only ? CAMPAIGNS.filter((c) => c.id === only) : CAMPAIGNS;

  const loading: Campaign[] = [];
  const caughtUp: Campaign[] = [];
  for (const c of campaigns) {
    const p = await loadProgress(env, c).catch(() => null);
    (p && p.loaded >= p.total ? caughtUp : loading).push(c);
  }
  const turn = minute ?? 0;
  const rotate = <T>(list: T[]) => (list.length ? [...list.slice(turn % list.length), ...list.slice(0, turn % list.length)] : list);
  // On check minutes the caught-up campaigns go first: their check is cheap, and otherwise
  // a long first load elsewhere would hold back edits (or a newly added wiki) until it ends.
  const checkCaughtUp = minute === undefined || minute % CAUGHT_UP_EVERY_MINUTES === 0;
  const order = checkCaughtUp ? [...caughtUp, ...rotate(loading)] : rotate(loading);

  for (const c of order) {
    if (pagesLeft <= 0 || budget.used >= budget.limit - 4) break;
    try {
      const r = await syncCampaign(env, c, { budget, limit: pagesLeft });
      pagesLeft -= r.indexed;
      results[c.id] = r;
    } catch (err) {
      results[c.id] = { error: String(err instanceof Error ? err.message : err) };
    }
  }
  return results;
}

interface Asker {
  userId?: string;
  name: string;
}

function askerOf(interaction: any): Asker {
  return {
    userId: interaction.member?.user?.id ?? interaction.user?.id,
    name: interaction.member?.nick || interaction.member?.user?.global_name || interaction.member?.user?.username || "Someone",
  };
}

// The channel the interaction happened in, and its parent when that channel is a thread.
async function whereFrom(interaction: any, env: Env): Promise<{ channelId?: string; parentId?: string; campaign?: Campaign; inThread: boolean }> {
  const settings = await getSettings(env);
  const campaignForChannel = (id: string | undefined) => campaignForChannelIn(settings, id);
  const channelId: string | undefined = interaction.channel_id ?? interaction.channel?.id;
  const parentId: string | undefined = interaction.channel?.parent_id ?? undefined;
  const direct = campaignForChannel(channelId);
  const viaParent = direct ? undefined : campaignForChannel(parentId);
  return { channelId, parentId, campaign: direct ?? viaParent, inThread: !direct && !!viaParent };
}

// Builds the answer card: "June asked", the question in italics, the answer, and links to its sources.
async function makeCard(env: Env, campaign: Campaign, question: string, asker: Asker, history: Turn[]) {
  const author = { name: clip(`${asker.name} asked`, 256) };
  const asked = question.charAt(0).toUpperCase() + question.slice(1);
  const q = clip(/[?.!]$/.test(asked) ? asked : `${asked}?`, 300).replace(/\*/g, "");
  const color = playerColor(asker.userId);
  let embed: Embed;
  let picture: Upload | undefined;
  let log = { answer: "", sources: "", answeredBy: "Failed" };
  try {
    // "Who is Ireena?" also fetches the picture from her wiki card, alongside the answer.
    const context = await env.LORE.get<CampaignContext>(`context:${campaign.id}`, "json").catch(() => null);
    const person = env.NOTION_TOKEN ? personAskedAbout(question, context?.people) : undefined;
    const [a, progress, pic] = await Promise.all([
      answer(env, campaign, question, history),
      loadProgress(env, campaign).catch(() => null),
      person ? fetchPicture(env.NOTION_TOKEN, person.pageId) : Promise.resolve(null),
    ]);
    const loading =
      progress && progress.loaded < progress.total ? ` · Journal still loading (${progress.loaded} of ${progress.total} pages)` : "";
    embed = {
      author,
      description: clip(`*${q}*\n\n${a.body}`, 4000),
      color,
      footer: { text: clip((a.sources ? `Sources: ${a.sources}` : "Searched the recaps and wiki") + loading, 2000) },
    };
    if (a.links.length) {
      // Each source links to the paragraph in the Notion recap it came from.
      const links = a.links.map((l) => `[${l.label}](${l.url})`).join(" · ");
      embed.description = clip(`*${q}*\n\n${a.body}\n\n${links}`, 4000);
      embed.footer = loading ? { text: loading.replace(/^ · /, "") } : undefined;
    }
    if (pic && a.found) {
      picture = pic;
      embed.thumbnail = { url: `attachment://${pic.filename}` };
    } else if (campaign.mascot && env.PUBLIC_URL) embed.thumbnail = { url: `${env.PUBLIC_URL}/${campaign.mascot}` };
    log = { answer: a.body, sources: a.sources, answeredBy: a.model };
  } catch (err) {
    console.error("answer failed", err);
    embed = { author, description: `*${q}*\n\nCouldn't reach the journal just now. Try again in a minute, or ask Arri.`, color };
    log.answer = String(err instanceof Error ? err.message : err);
  }
  return { embed, log, picture };
}

async function logToNotion(env: Env, campaign: Campaign, question: string, asker: Asker, log: { answer: string; sources: string; answeredBy: string }) {
  if (!env.LOG_DATA_SOURCE || !env.NOTION_TOKEN) return;
  await logQuestion(env.NOTION_TOKEN, env.LOG_DATA_SOURCE, { question, askedBy: asker.name, campaign: campaign.logName, ...log }).catch((err) =>
    console.error("Notion log failed", err),
  );
}

async function rememberTurn(env: Env, convId: string, conv: Conversation, question: string, answerText: string, inThread: boolean) {
  conv.turns.push({ q: question, a: answerText });
  if (inThread) conv.threadAnswers = (conv.threadAnswers ?? 0) + 1;
  await saveConversation(env, convId, conv).catch((err) => console.error("conversation save failed", err));
}

const notLinked = (channelId?: string) =>
  json({
    type: ResponseType.MESSAGE,
    data: { flags: EPHEMERAL, content: `This channel isn't linked to a campaign yet. Channel ID: \`${channelId}\` (add it to config.ts).` },
  });

const privately = (content: string) => json({ type: ResponseType.MESSAGE, data: { flags: EPHEMERAL, content, allowed_mentions: { parse: [] } } });

// Buttons for an answer card: "Follow up", unless its thread is full (then a note instead).
function finishCard(embed: Embed, convId: string, conv: Conversation) {
  if (!threadFull(conv)) return followUpButton(convId);
  embed.footer = { text: embed.footer?.text ? `${embed.footer.text}\n${THREAD_FULL_NOTE}` : THREAD_FULL_NOTE };
  return [];
}

// /q, /ask, /helper: answer in the channel (or in a follow-up thread, with its history).
async function handleCommand(interaction: any, env: Env, ctx: ExecutionContext): Promise<Response> {
  const where = await whereFrom(interaction, env);
  const campaign = where.campaign;
  if (!campaign) return notLinked(where.channelId);
  const question = String(interaction.data.options?.find((o: any) => o.name === "question")?.value ?? "").trim();
  const asker = askerOf(interaction);

  let convId: string | null = null;
  let conv: Conversation | null = null;
  if (where.inThread && where.channelId) {
    convId = await conversationForThread(env, where.channelId);
    if (convId) conv = await loadConversation(env, convId);
    if (threadFull(conv)) return privately(THREAD_FULL_NOTE);
  }

  // Asked recently in this channel, and the journal hasn't changed since? Point to that answer instead.
  let stamp = "";
  if (!where.inThread && where.channelId) {
    const context = await env.LORE.get<CampaignContext>(`context:${campaign.id}`, "json").catch(() => null);
    stamp = await journalStamp(env, campaign);
    const earlier = await findRecentAnswer(env, where.channelId, question, context?.people, stamp).catch(() => undefined);
    // Only answers saved with their card can be shown again; older ones just get a fresh answer.
    if (earlier?.embed) {
      // Show the same card again, privately, with its Follow up button (the thread hangs off the original).
      const card = [{ ...(earlier.embed as Embed), thumbnail: undefined }];
      return json({
        type: ResponseType.MESSAGE,
        data: {
          flags: EPHEMERAL,
          content: `This was asked earlier today (${answerLink(earlier)}). Here's the answer:`,
          embeds: card,
          components: followUpButton(earlier.convId),
          allowed_mentions: { parse: [] },
        },
      });
    }
  }

  // Discord needs a reply within 3 seconds: post a placeholder now, answer after.
  ctx.waitUntil(
    (async () => {
      if (!convId || !conv) {
        convId = newConversationId();
        conv = { campaign: campaign.id, title: question, turns: [], threadId: where.inThread ? where.channelId : undefined };
        if (where.inThread && where.channelId) await linkThread(env, where.channelId, convId);
      }
      const { embed, log, picture } = await makeCard(env, campaign, question, asker, conv.turns);
      // Count this answer before deciding on the button, so the 5th thread answer shows the note.
      const willBe: Conversation = { ...conv, threadAnswers: (conv.threadAnswers ?? 0) + (where.inThread ? 1 : 0) };
      const components = finishCard(embed, convId, willBe);
      // Post the answer as the bot's own message (pings the asker, no "original message was
      // deleted" line), then remove the private "Checking the journal…" note. If the bot can't
      // post there, answer through the command instead.
      let messageId =
        env.DISCORD_BOT_TOKEN && where.channelId
          ? await sendMessage(env.DISCORD_BOT_TOKEN, where.channelId, {
              content: asker.userId ? `<@${asker.userId}>` : undefined,
              ping: asker.userId,
              embeds: [embed],
              components,
              file: picture,
            })
          : undefined;
      if (messageId) {
        await fetch(`https://discord.com/api/v10/webhooks/${env.DISCORD_APPLICATION_ID}/${interaction.token}/messages/@original`, {
          method: "DELETE",
        }).catch(() => undefined);
      } else {
        messageId = await postAnswerWithPing(env.DISCORD_APPLICATION_ID, interaction.token, asker.userId, [embed], components, picture);
      }
      if (messageId && !where.inThread && !conv.cardMessageId) conv.cardMessageId = messageId;
      await rememberTurn(env, convId, conv, question, log.answer, where.inThread);
      if (messageId && !where.inThread && where.channelId && log.answeredBy !== "Failed" && !/nothing in the journal/i.test(log.answer)) {
        const context = await env.LORE.get<CampaignContext>(`context:${campaign.id}`, "json").catch(() => null);
        await rememberAnswer(env, where.channelId, {
          key: questionKey(question),
          person: personAskedAbout(question, context?.people)?.pageId,
          messageId,
          channelId: where.channelId,
          guildId: interaction.guild_id,
          convId,
          at: Date.now(),
          stamp: stamp || (await journalStamp(env, campaign)),
          embed,
        }).catch((err) => console.error("recent save failed", err));
      }
      await logToNotion(env, campaign, question, asker, log);
    })(),
  );
  // A private placeholder only the asker sees; the answer arrives as a separate message that pings.
  // (Not deferred: after a deferred reply Discord would turn the answer into an edit.)
  return privately("*Checking the journal…*");
}

// Finds a text box's value in a submitted pop-up, wherever Discord nested it.
function findInput(components: any[] | undefined, id: string): string | undefined {
  for (const c of components || []) {
    if (c?.custom_id === id && typeof c.value === "string") return c.value;
    const inner = findInput(c?.components, id) ?? (c?.component ? findInput([c.component], id) : undefined);
    if (inner !== undefined) return inner;
  }
  return undefined;
}

// "Follow up" button: open the pop-up with a text box (unless the thread is full).
async function handleFollowUpButton(interaction: any, env: Env): Promise<Response> {
  const convId = String(interaction.data.custom_id).slice(FOLLOW_UP_PREFIX.length);
  const conv = (await loadConversation(env, convId).catch(() => null)) ?? (await conversationFromRecapId(env, convId).catch(() => null));
  if (threadFull(conv)) return privately(THREAD_FULL_NOTE);
  return json({ type: ResponseType.MODAL, data: followUpModal(convId, conv?.about ?? cardSummary(interaction.message)) });
}

// The pop-up was submitted: answer in the conversation's thread, opening it if needed.
async function handleFollowUpSubmit(interaction: any, env: Env, ctx: ExecutionContext): Promise<Response> {
  const where = await whereFrom(interaction, env);
  const convId = String(interaction.data.custom_id).slice(FOLLOW_UP_PREFIX.length);
  // A TL;DR post sits in a recaps channel that isn't an /ask channel: its conversation names the table.
  const stored = (await loadConversation(env, convId).catch(() => null)) ?? (await conversationFromRecapId(env, convId).catch(() => null));
  // The card decides the table, not the channel: a TL;DR posted in another table's channel
  // (like the private test channel) still answers from its own table's journal.
  const campaign = CAMPAIGNS.find((c) => c.id === stored?.campaign) ?? where.campaign;
  if (!campaign) return notLinked(where.channelId);
  const question = String(findInput(interaction.data.components, "question") ?? "").trim();
  const asker = askerOf(interaction);
  const cardMessageId: string | undefined = interaction.message?.id;

  ctx.waitUntil(
    (async () => {
      const tellAsker = (content: string) =>
        fetch(`https://discord.com/api/v10/webhooks/${env.DISCORD_APPLICATION_ID}/${interaction.token}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ content, flags: EPHEMERAL }),
        }).catch(() => undefined);

      const conv: Conversation = (await loadConversation(env, convId)) ?? stored ?? { campaign: campaign.id, title: question, turns: [] };
      if (threadFull(conv)) {
        await tellAsker(THREAD_FULL_NOTE);
        return;
      }

      // Which thread to answer in.
      // In a TL;DR's thread, whereFrom can't tell it's a thread (the recaps channel isn't linked).
      const inThread = where.inThread || (!!conv.threadId && where.channelId === conv.threadId);
      let threadId = inThread ? where.channelId : conv.threadId;
      const anchor = conv.cardMessageId || cardMessageId;
      if (!threadId && where.channelId && anchor) {
        try {
          threadId = await startThread(env.DISCORD_BOT_TOKEN, where.channelId, anchor, conv.title || question);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // A thread opened from a message shares the message's id, so an existing one can be reused.
          if (msg.includes("160004")) threadId = anchor;
          else {
            console.error("thread failed", msg);
            await tellAsker("Couldn't open a follow-up thread. Shadow Broker may need permission to create threads in this channel. Ask Arri.");
            return;
          }
        }
      }
      if (!threadId) return;
      if (conv.threadId !== threadId) {
        conv.threadId = threadId;
        await linkThread(env, threadId, convId);
      }

      const placeholder = await sendMessage(env.DISCORD_BOT_TOKEN, threadId, { content: "*Checking the journal…*" });
      if (!placeholder) {
        await tellAsker("Couldn't post in the follow-up thread. Shadow Broker may need permission to send messages in threads. Ask Arri.");
        return;
      }
      const { embed, log, picture } = await makeCard(env, campaign, question, asker, conv.turns);
      const components = finishCard(embed, convId, { ...conv, threadAnswers: (conv.threadAnswers ?? 0) + 1 });
      await sendMessage(env.DISCORD_BOT_TOKEN, threadId, {
        file: picture,
        content: asker.userId ? `<@${asker.userId}>` : undefined,
        ping: asker.userId,
        embeds: [embed],
        components,
      });
      await deleteMessage(env.DISCORD_BOT_TOKEN, threadId, placeholder);
      // Bots can't open a thread on someone's screen, so hand the asker a one-tap link to it.
      if (!where.inThread && where.channelId !== threadId) await tellAsker(`💬 Your answer is in the thread: <#${threadId}>`);
      await rememberTurn(env, convId, conv, question, log.answer, true);
      await logToNotion(env, campaign, question, asker, log);
    })(),
  );
  // Close the pop-up without posting anything here; the answer goes in the thread.
  return json({ type: ResponseType.DEFERRED_UPDATE });
}

async function handleInteraction(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const body = await req.text();
  const ok = await verifyDiscordRequest(
    env.DISCORD_PUBLIC_KEY,
    req.headers.get("x-signature-ed25519"),
    req.headers.get("x-signature-timestamp"),
    body,
  );
  if (!ok) return new Response("Bad request signature", { status: 401 });

  const interaction = JSON.parse(body);
  if (interaction.type === InteractionType.PING) return json({ type: ResponseType.PONG });

  if (interaction.type === InteractionType.APPLICATION_COMMAND && (COMMAND_NAMES as readonly string[]).includes(interaction.data?.name)) {
    return handleCommand(interaction, env, ctx);
  }
  if (interaction.type === InteractionType.APPLICATION_COMMAND && interaction.data?.name === MANAGE_COMMAND) {
    return handleManageCommand(interaction, env);
  }
  const customId: string = interaction.data?.custom_id ?? "";
  if ((interaction.type === InteractionType.MESSAGE_COMPONENT || interaction.type === InteractionType.MODAL_SUBMIT) && customId.startsWith(MANAGE_PREFIX)) {
    return handleManage(interaction, env, ctx);
  }
  if (interaction.type === InteractionType.MESSAGE_COMPONENT && customId.startsWith(TRIVIA_PREFIX)) {
    return handleTriviaComponent(interaction, env, ctx);
  }
  if (interaction.type === InteractionType.MESSAGE_COMPONENT && customId.startsWith(FOLLOW_UP_PREFIX)) {
    return handleFollowUpButton(interaction, env);
  }
  if (interaction.type === InteractionType.MODAL_SUBMIT && customId.startsWith(FOLLOW_UP_PREFIX)) {
    return handleFollowUpSubmit(interaction, env, ctx);
  }

  return json({ type: ResponseType.MESSAGE, data: { flags: EPHEMERAL, content: "Unknown command." } });
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);

    if (req.method === "POST" && url.pathname === "/") return handleInteraction(req, env, ctx);

    // The dashboard: its page, sign-in and API.
    const dash = await handleDashboard(req, env, ctx);
    if (dash) return dash;

    // Admin links, protected by ADMIN_KEY: open them in a browser.
    if (url.pathname.startsWith("/admin/")) {
      if (!adminOk(req, env)) return new Response("Not found", { status: 404 });
      if (url.pathname === "/admin/register") {
        const res = await registerCommands(env.DISCORD_APPLICATION_ID, env.DISCORD_BOT_TOKEN);
        if (res.ok) await env.LORE.put("commands-version", COMMANDS_VERSION);
        return new Response(res.ok ? "The /ask command is registered." : `Discord said ${res.status}: ${await res.text()}`, {
          status: res.ok ? 200 : 500,
        });
      }
      if (url.pathname === "/admin/sync") return json(await syncAll(env, undefined, url.searchParams.get("campaign") || undefined));
      if (url.pathname === "/admin/trivia") return json({ calls: await triviaTick(env) });
    }

    // Visiting the bot's address registers /ask right away if it isn't yet.
    ctx.waitUntil(
      (async () => {
        await ensureCommands(env).catch((err) => console.error("register failed", err));
        await ensureBranding(env).catch((err) => console.error("branding failed", err));
      })(),
    );
    return new Response("Shadow Broker is running.", { status: 200 });
  },

  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      (async () => {
        await ensureCommands(env);
        await ensureBranding(env).catch((err) => console.error("branding failed", err));
        // Trivia first: posting an approved draft or a pre-game ping can't wait for the sync.
        const triviaCalls = await triviaTick(env).catch((err) => {
          console.error("trivia failed", err instanceof Error ? err.message : String(err));
          return 1;
        });
        const manageCalls = await manageTick(env).catch((err) => {
          console.error("manage failed", err instanceof Error ? err.message : String(err));
          return 1;
        });
        const results = await syncAll(env, new Date(event.scheduledTime).getUTCMinutes(), undefined, triviaCalls + manageCalls);
        if (Object.keys(results).length) console.log("sync", JSON.stringify(results));
      })(),
    );
  },
} satisfies ExportedHandler<Env>;
