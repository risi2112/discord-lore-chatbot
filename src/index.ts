import { answer } from "./answer";
import { CAMPAIGNS, campaignForChannel } from "./config";
import { EPHEMERAL, InteractionType, ResponseType, clip, editOriginal, json, registerCommands, verifyDiscordRequest } from "./discord";
import type { Env } from "./env";
import { syncCampaign } from "./sync";

function adminOk(req: Request, env: Env): boolean {
  const key = new URL(req.url).searchParams.get("key");
  return !!env.ADMIN_KEY && key === env.ADMIN_KEY;
}

// Registers /ask with Discord the first time the schedule runs (and again
// whenever COMMANDS_VERSION changes), so no manual step is needed.
const COMMANDS_VERSION = "1";

export async function ensureCommands(env: Env): Promise<void> {
  if (!env.DISCORD_BOT_TOKEN) return;
  if ((await env.LORE.get("commands-version")) === COMMANDS_VERSION) return;
  const res = await registerCommands(env.DISCORD_APPLICATION_ID, env.DISCORD_BOT_TOKEN);
  if (res.ok) await env.LORE.put("commands-version", COMMANDS_VERSION);
  else console.error("command registration failed", res.status, await res.text());
}

async function syncAll(env: Env) {
  const results: Record<string, unknown> = {};
  for (const c of CAMPAIGNS) {
    try {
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

  if (interaction.type === InteractionType.APPLICATION_COMMAND && interaction.data?.name === "ask") {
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
    const user = interaction.member?.nick || interaction.member?.user?.global_name || interaction.member?.user?.username || "Someone";

    // Discord needs a reply within 3 seconds: say "thinking" now, answer after.
    ctx.waitUntil(
      (async () => {
        let reply: string;
        try {
          reply = await answer(env, campaign, question);
        } catch (err) {
          console.error("answer failed", err);
          reply = "I couldn't reach my notes just now. Try again in a minute, or ask the DM.";
        }
        const header = `**${user} asked:** ${clip(question, 300)}\n\n`;
        await editOriginal(env.DISCORD_APPLICATION_ID, interaction.token, header + reply);
      })(),
    );
    return json({ type: ResponseType.DEFERRED_MESSAGE });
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
    ctx.waitUntil(ensureCommands(env).catch((err) => console.error("register failed", err)));
    return new Response("Arri Helper is running.", { status: 200 });
  },

  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      (async () => {
        await ensureCommands(env);
        console.log("sync", JSON.stringify(await syncAll(env)));
      })(),
    );
  },
} satisfies ExportedHandler<Env>;
