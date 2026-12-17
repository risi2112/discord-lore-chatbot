# Arri Helper

A Discord lore keeper for your campaigns. Players type `/ask` in their table's channel. The bot looks through that table's session recaps and player wiki in Notion, then posts an answer with the session it came from.

- Runs on Cloudflare, so it works whenever players need it, whether or not your laptop is on.
- Answers come from a free Workers AI model. Claude takes over only if that fails (optional).
- It only reads the Notion databases you share with it. Anything in those databases is fair game for players, so never put GM-only notes there.

**Starting table:** CoS 2 (Thursday). It reads two databases: **CoS Journals 2** (the recaps) and **CoS 2 Campaign Wiki** (NPCs, items, locations, quests, players).

## Current setup (CoS 2 pilot)

- Worker: `https://arri-helper.risi2112.workers.dev`, deployed automatically from `main`
- Discord: app **Arri Helper** in Arri's D&D Universe; test channel **#ask-the-journal** (private)
- Notion: connection **Arri Helper** (read-only) with access to CoS Journals 2 and CoS 2 Campaign Wiki only
- Cloudflare: AI Search instance `cos2-lore`, KV namespace `arri-helper-lore`
- Commands: `/ask`, `/q` and `/helper` all do the same thing
- Answers are cards: the player's question on top, a short title, the answer (bullets for lists), and the sources at the bottom. Each player's cards have their own stripe color (set one by hand in `PLAYER_COLORS` in `src/config.ts`)
- Backup: every question and answer is copied to the **Arri Helper Log** database in Notion (TTRPG page). The Notion connection can insert pages there; it can't edit anything

---

## Setup checklist

Plan on about an hour. Do the steps in order: later steps need values from earlier ones. Keep a scratch note open for the values marked 📋.

### 1. Discord app

1. Go to <https://discord.com/developers/applications>. Open your existing **Arri Helper** app, or create one with **New Application**.
2. On **General Information**, note the **Application ID** and **Public Key**. These are public values: put them in `wrangler.jsonc` under `vars` (`DISCORD_APPLICATION_ID`, `DISCORD_PUBLIC_KEY`).
3. On **Bot**, click **Reset Token** and copy 📋 **Bot Token**. Discord shows it only once.
4. Add the app to **Arri's D&D Universe** with this link (swap in the Application ID): `https://discord.com/oauth2/authorize?client_id=APPLICATION_ID&scope=applications.commands%20bot&permissions=2048`

Leave this tab open. You'll come back in step 5.

### 2. Notion connection (read-only)

1. Go to <https://www.notion.so/profile/integrations> and click **New integration**.
   - Name: `Arri Helper`. Type: Internal. Choose your workspace.
   - Under **Capabilities**, keep only **Read content**.
2. Copy 📋 **Internal Integration Secret**.
3. Share the two databases with it, and nothing else:
   - Open **CoS Journals 2** → `•••` menu → **Connections** → add **Arri Helper**.
   - Open **CoS 2 Player Wiki → Source Databases → CoS 2 Campaign Wiki** → `•••` → **Connections** → add **Arri Helper**.

   Don't connect the parent **CoS 2** or **TTRPG** pages. Connecting a page shares everything under it.

### 3. Claude backup (optional, recommended)

At <https://console.anthropic.com>, create an API key, copy 📋 **Anthropic API Key**, and add a few dollars of credit. If you skip this, a night that runs past the free allowance gets "try again later" instead of an answer.

### 4. Cloudflare

All of this happens in the same Cloudflare account as arridnd.com.

1. **Search index:** In the sidebar, open **AI Search** (under AI) and create an instance named exactly `cos2-lore`. When it asks for a data source, choose the built-in storage / upload option. Don't pick a website or bucket, because the bot fills it itself.
2. **Storage:** Open **Storage & Databases → Workers KV** and create a namespace named `arri-helper-lore`. Copy 📋 its **ID**.
3. **Paste the KV ID:** In this GitHub repo, open `wrangler.jsonc` and click the pencil icon. Replace `PASTE_KV_NAMESPACE_ID_HERE` with the ID and commit.
4. **Create the Worker from GitHub:** Open **Workers & Pages → Create → Import a repository**. Connect GitHub if asked, pick `arri-helper`, keep the default deploy command, and deploy.
5. **Add the secrets:** Open the Worker → **Settings → Variables and Secrets**. Add each of these as type **Secret**:

   | Name | Value |
   |---|---|
   | `DISCORD_BOT_TOKEN` | 📋 Bot Token |
   | `NOTION_TOKEN` | 📋 Internal Integration Secret |
   | `ADMIN_KEY` | Make up a long random password. It protects the admin links below. |
   | `ANTHROPIC_API_KEY` | 📋 Anthropic API Key (optional) |

6. Copy 📋 the Worker's address from its overview page. It looks like `https://arri-helper.<something>.workers.dev`.

### 5. Connect Discord to the Worker

Back in the Discord Developer Portal → **General Information**, paste the Worker address into **Interactions Endpoint URL** and save. Discord sends a test request. If saving fails, the Worker isn't deployed yet or `DISCORD_PUBLIC_KEY` in `wrangler.jsonc` is wrong.

### 6. Register `/ask`

This happens on its own the first time the 10-minute schedule runs (within 10 minutes of deploying). To do it right away, open this in your browser, using your Worker address and admin password:

```
https://arri-helper.<something>.workers.dev/admin/register?key=YOUR_ADMIN_KEY
```

It should say "The /ask command is registered."

### 7. Load the notes

While a campaign has pages left to load, the bot loads 5 pages every minute. CoS 2 has about 134 pages (20 recaps and about 114 wiki entries), so the first full load takes about 25 minutes; cards show "Journal still loading" until it finishes. After that it checks Notion every 5 minutes.

To speed it up, open this link repeatedly. Each visit indexes another batch and shows what's left:

```
https://arri-helper.<something>.workers.dev/admin/sync?key=YOUR_ADMIN_KEY
```

When `remaining` reaches 0 for `cos2`, everything is loaded. From then on, new recaps and wiki edits show up within about 5 minutes.

### 8. Link the CoS 2 channel

1. Create the channel, for example `#ask-the-journal`, with the same permissions as your other CoS 2 channels.
2. Type `/ask test` there. The bot replies privately: "This channel isn't linked to a campaign yet. Channel ID: `1234…`".
3. In GitHub, edit `src/config.ts`. Under the `cos2` entry, replace `// "PASTE_CHANNEL_ID_HERE",` with `"1234…",` and commit. Cloudflare redeploys on its own within a minute or two.
4. Optional: **Server Settings → Integrations → Arri Helper → /ask** lets you allow the command only in that channel.

### 9. Try it

Ask a few things you know the answers to:

- `/ask what was in Davian's delivery log?`
- `/ask who is Ireena?`
- `/ask what quests are we on?`
- `/ask what's Strahd's weakness?` It should say this isn't in the recaps and not make something up.

---

## Settings you might change

All of these are in `wrangler.jsonc` under `vars`. Edit, commit, and Cloudflare redeploys.

- `ANSWER_MODEL`: `"workers-ai"` (free model, Claude as backup) or `"claude"` (always Claude, about a cent or less per question).
- `WORKERS_AI_MODEL`: which free model answers. Default `@cf/openai/gpt-oss-120b`.
- `MAX_PAGES_PER_SYNC`: pages indexed per check. Lower it if the Worker's logs show "exceeded CPU".

The bot's personality is `PERSONA` in `src/config.ts`.

## Adding another table

1. Create another AI Search instance (for example `toa-lore`). Add a line for it to `ai_search` in `wrangler.jsonc` with a new binding name (for example `SEARCH_TOA`).
2. Add an entry to `CAMPAIGNS` in `src/config.ts` with that binding name and the table's Notion data source IDs.
3. Share that table's journal and wiki databases with the Notion integration.
4. Link its channel the same way as step 8.

Each table gets its own index, so one table's answers can never pull from another table's notes.

## When something's off

- **The bot says "thinking…" and never answers:** Open the Worker → **Logs** in Cloudflare and look at the latest request.
- **Answers miss recent events:** Open `/admin/sync?key=…` to see whether anything is still waiting to be indexed.
- **A confidently wrong answer:** Switch `ANSWER_MODEL` to `"claude"`.

## For developers

- `src/index.ts`: Discord endpoint, admin links, scheduled sync
- `src/answer.ts`: search, prompt, and model calls
- `src/sync.ts` and `src/notion.ts`: Notion to AI Search indexing
- `npm test` runs the tests. `npm run typecheck` checks types.

## Game-night trivia

Replaces Apollo's "who's attending" posts. Code: `src/trivia.ts`.

1. Four days before a game, the "D&D trivia drafts" scheduled task writes the trivia into the Notion **Trivia Queue** (under Trivia Drafts) as **Draft**, with the table, game start time and correct answer letter. The Discord message is the page's code block.
2. Arri reviews it in that Claude chat and says "approved". Claude sets Status to **Approved**.
3. Within a minute, Lore Master posts it in the table's game channel (`triviaChannelId` in `src/config.ts`) with A–D answer buttons, **I'm in / Can't make it**, and **My d6**, opens a "<Weekday> game night" thread on it, and sets the queue Status to **Posted**. A table without `triviaChannelId` gets **Not live**; a draft missing its answer letter or start time gets **Failed** with a note.
4. Answers are private and the first tap is final. A right answer gets a private d6 card with **Mark as used** (and Undo), a quiet "earned a d6" line in the thread (no ping), and a "Trivia d6 (date)" checkbox on the player's character page in the campaign wiki. The bot finds that page by the wiki's **Discord** column (the player's Discord username, display name or server nickname; separate several with commas). d6s don't expire; **My d6** shows them anytime.
5. 30 minutes before the game, answers close and the thread pings everyone who clicked **I'm in**.

### Editing and cancelling a posted game

Code: `src/manage.ts`. Only the Discord app's owner can use any of this.

- When a post goes up, the bot DMs Arri a card with **Edit post** and **Cancel game**. Right-clicking the post and picking **Apps > Edit game** shows the same card privately.
- **Edit post** changes the text, the date and time, or a note to players. The post updates in place, so answers, d6s and attendance stay. Only a new time pings, once, the players who are in. The 30-minute ping moves with it.
- **Cancel game** puts a banner on the post, hides the attendance buttons and turns off the pre-game ping. The trivia keeps working until the original cutoff. **Bring it back** undoes it.
- Changes are stored apart from the game itself (`trivia:edit:<id>`), so the schedule can't overwrite them with an older copy.
- The queue row follows along: Game start is updated, and Status becomes **Cancelled**.
- **Calendar check:** each morning the trivia task compares posted games with Arri's calendar and sets the row's **Calendar** to **Off**, or to **Moved** with **Calendar start**. Within 5 minutes the bot DMs her a question with a button, then marks the row **Asked**. It never changes a post by itself.

Reminders and nudges:

- **Draft reminder:** if a game is coming up and its draft is still waiting, the bot DMs Arri the draft with a **Post it** button at noon New York time, three days before the game and again the day before. It also DMs her once if an approved post fails to go up. Drafts whose game is off the calendar are skipped.
- **Day-before nudge:** at 11 AM New York time the day before a game, the bot pings the players who haven't tapped **I'm in** or **Can't make it**, once, in the game's thread. Rosters, wording and an on/off switch are on the dashboard's Trivia tab. Nobody is pinged between 10 PM and 10 AM, for a cancelled game, or in the first 6 hours after a post goes up. A game that moves by a day or more gets one new nudge. Rosters are kept in storage, never in this repo, because the repo is public.

To make a table live: put its game channel's ID in `triviaChannelId`, and make sure Lore Master can send messages and create threads there. `/admin/trivia?key=…` runs the trivia step right away.

## Dashboard

`https://arri-helper.risi2112.workers.dev/dashboard` — change the bot without editing code. Code: `src/dashboard.ts` (sign-in and API), `src/settings.ts` (what can be changed), `public/dashboard.html` (the page).

- **Trivia:** which channel each table's trivia posts to (or "Not live"), how many minutes before the game answers close and the "I'm in" ping goes out, and the wording of every trivia message and button, with a live preview.
- **d6s:** every player's d6s per table; mark used/unused (ticks their Notion checkbox), remove, or give one by hand (to a player who has used a trivia button, or by Discord name for later).
- **Trivia queue:** live games (who's in, how many answered and got it right) and the Notion queue; Approve posts a draft right away.
- **Answers:** the /ask persona, Claude-first or free-model-first, and which channels answer /ask for each table.

Saved settings live in KV under `settings` and take effect within 20 seconds. Anything never saved falls back to `src/config.ts` and `wrangler.jsonc`.

**Sign-in.** "Log in with Discord" lets in only the Discord app's owner (plus any IDs in an optional `DASHBOARD_USER_IDS` var). One-time setup:
1. Discord Developer Portal → the app → **OAuth2** → copy the **Client Secret** (Reset Secret if none is shown) and add it in Cloudflare → the Worker → Settings → Variables and Secrets as a Secret named `DISCORD_CLIENT_SECRET`.
2. Same OAuth2 page → **Redirects** → add `https://arri-helper.risi2112.workers.dev/auth/callback` and save.

The admin password (`ADMIN_KEY`) also works on the sign-in page, under "Use the admin password instead".
