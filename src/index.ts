import { answer } from "./answer";
import { BOT_PICTURE, BRANDING_VERSION, CAMPAIGNS, NOT_FOUND_COLOR, campaignForChannel, playerColor } from "./config";
import { COMMAND_NAMES, EPHEMERAL, InteractionType, ResponseType, clip, json, postAnswerWithPing, registerCommands, setBotPicture, verifyDiscordRequest, type Embed } from "./discord";
import { logQuestion } from "./notion";
import type { Env } from "./env";
import { loadProgress, syncCampaign } from "./sync";

// The schedule fires every minute. A campaign with pages still to load syncs
// every time; one that is caught up only checks Notion every 5th minute.
const CAUGHT_UP_EVERY_MINUTES = 5;

function adminOk(req: Request, env: Env): boolean {
  const key = new URL(req.url).searchParams.get("key");
  return !!env.ADMIN_KEY && key === env.ADMIN_KEY;
}

// Registers /ask with Discord the first time the schedule runs (and again
// whenever COMMANDS_VERSION changes), so no manual step is needed.
const COMMANDS_VERSION = "3"; // bump when COMMANDS change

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
  const problems = await setBotPicture(env.DISCORD_BOT_TOKEN, new Uint8Array(await res.arrayBuffer()));
  if (problems.length) console.error("bot picture", problems.join("; "));
  else await env.LORE.put("branding-version", BRANDING_VERSION);
}

async function syncAll(env: Env, minute?: number) {
  const results: Record<string, unknown> = {};
  for (const c of CAMPAIGNS) {
    try {
      if (minute !== undefined && minute % CAUGHT_UP_EVERY_MINUTES !== 0) {
        const p = await loadProgress(env, c);
        if (p && p.loaded >= p.total) continue; // caught up; wait for the next 5th minute
      }
      results[c.id] = await syncCampaign(env, c);
    } catch (err) {
      results[c.id] = { error: String(err instanceof Error ? err.message : err) };
    }
  }
  return results;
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
    const channelId: string | undefined = interaction.channel_id ?? interaction.channel?.id;
    const campaign = campaignForChannel(channelId);
    if (!campaign) {
      return json({
        type: ResponseType.MESSAGE,
        data: {
          flags: EPHEMERAL,
          content: `This channel isn't linked to a campaign yet. Channel ID: \`${channelId}\` (add it to config.ts).`,
        },
      });
    }

    const question = String(interaction.data.options?.find((o: any) => o.name === "question")?.value ?? "").trim();
    const userId: string | undefined = interaction.member?.user?.id ?? interaction.user?.id;
    const user = interaction.member?.nick || interaction.member?.user?.global_name || interaction.member?.user?.username || "Someone";

    // Discord needs a reply within 3 seconds: post a placeholder now, answer after.
    ctx.waitUntil(
      (async () => {
        // "June asked", then the question in italics, then the answer and its sources.
        const author = { name: clip(`${user} asked`, 256) };
        const asked = question.charAt(0).toUpperCase() + question.slice(1);
        const q = clip(/[?.!]$/.test(asked) ? asked : `${asked}?`, 300).replace(/\*/g, "");
        const color = playerColor(userId);
        let embed: Embed;
        let log = { answer: "", sources: "", answeredBy: "Failed" };
        try {
          const [a, progress] = await Promise.all([answer(env, campaign, question), loadProgress(env, campaign).catch(() => null)]);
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
          if (campaign.mascot && env.PUBLIC_URL) embed.thumbnail = { url: `${env.PUBLIC_URL}/${campaign.mascot}` };
          log = { answer: a.body, sources: a.sources, answeredBy: a.model };
        } catch (err) {
          console.error("answer failed", err);
          embed = {
            author,
            description: `*${q}*\n\nCouldn't reach the journal just now. Try again in a minute, or ask Arri.`,
            color,
          };
          log.answer = String(err instanceof Error ? err.message : err);
        }
        await postAnswerWithPing(env.DISCORD_APPLICATION_ID, interaction.token, userId, [embed]);
        if (env.LOG_DATA_SOURCE && env.NOTION_TOKEN) {
          await logQuestion(env.NOTION_TOKEN, env.LOG_DATA_SOURCE, {
            question,
            askedBy: user,
            campaign: campaign.logName,
            ...log,
          }).catch((err) => console.error("Notion log failed", err));
        }
      })(),
    );
    // A normal (not deferred) placeholder, so the answer can arrive as a separate message that pings.
    return json({ type: ResponseType.MESSAGE, data: { content: "*Checking the journal…*", allowed_mentions: { parse: [] } } });
  }

  return json({ type: ResponseType.MESSAGE, data: { flags: EPHEMERAL, content: "Unknown command." } });
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);

    if (req.method === "POST" && url.pathname === "/") return handleInteraction(req, env, ctx);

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
      if (url.pathname === "/admin/sync") return json(await syncAll(env));
    }

    // Visiting the bot's address registers /ask right away if it isn't yet.
    ctx.waitUntil(
      (async () => {
        await ensureCommands(env).catch((err) => console.error("register failed", err));
        await ensureBranding(env).catch((err) => console.error("branding failed", err));
      })(),
    );
    return new Response("Arri Helper is running.", { status: 200 });
  },

  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      (async () => {
        await ensureCommands(env);
        await ensureBranding(env).catch((err) => console.error("branding failed", err));
        const results = await syncAll(env, new Date(event.scheduledTime).getUTCMinutes());
        if (Object.keys(results).length) console.log("sync", JSON.stringify(results));
      })(),
    );
  },
} satisfies ExportedHandler<Env>;
