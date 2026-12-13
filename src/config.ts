// Campaigns the bot knows about.
//
// Each campaign has:
//   - channelIds: the Discord channel(s) where /ask answers from this campaign.
//     Use /ask in a channel that isn't linked yet and the bot replies with that
//     channel's ID, so you can paste it here.
//   - searchBinding: the AI Search binding name from wrangler.jsonc.
//   - journalsDataSource / wikiDataSource: Notion data source IDs.
//
// Adding a table later = add an entry here + an AI Search instance and binding
// in wrangler.jsonc + share its Notion databases with the integration.

export interface Campaign {
  id: string; // short slug, used for storage keys
  name: string; // shown in answers
  channelIds: string[];
  searchBinding: string;
  journalsDataSource: string;
  wikiDataSource?: string;
  logName: string; // the Campaign option in the Arri Helper Log database
  mascot?: string; // image file in public/, shown in the corner of this campaign's cards
  // Game-night trivia (see trivia.ts):
  triviaTable: string; // this table's name in the Trivia Queue's Table column
  triviaChannelId?: string; // where approved trivia is posted; empty = not live yet
  guildId?: string; // the Discord server, for links to the posted trivia
  recapChannelId?: string; // where this table's TL;DRs go once testing is over
  playerWikiUrl?: string; // the Notion player wiki, linked under each TL;DR
  notebookUrl?: string; // the NotebookLM notebook, linked under each TL;DR
  podcastUrl?: string; // the table's podcast page, linked when a recap has no Audio Log episode link
}

// While testing, every table's TL;DR goes here instead (Arri's private #awa-ask-the-journal).
export const RECAP_TEST_CHANNEL_ID = "1581029869842735157";

// The bot's own picture (Discord profile and command-menu icon), from public/.
// Change the file or bump BRANDING_VERSION to make the bot update it.
export const BOT_PICTURE = "pen-d20.png";
export const BRANDING_VERSION = "3";
export const BOT_NAME = "Shadow Broker";

export const CAMPAIGNS: Campaign[] = [
  {
    id: "cos2",
    name: "Curse of Strahd (Thursday table)",
    channelIds: [
      "1580995218399039599", // #ask-the-journal (private, for testing)
    ],
    searchBinding: "SEARCH_COS2",
    journalsDataSource: "2ad47c77-cb6b-8188-a6b2-000b15ec8417", // CoS Journals 2
    wikiDataSource: "99447c77-cb6b-820e-8858-0713969d0693", // CoS 2 Campaign Wiki
    logName: "CoS 2",
    notebookUrl: "https://notebook.google.com/notebook/594c23ff-f050-4de2-bcab-30c3102a3332",
    podcastUrl: "https://open.spotify.com/show/033IMuw7tRiY2XOQiajZab",
    playerWikiUrl: "https://www.notion.so/43047c77cb6b81ff8b4fccefa0e436ce",
    guildId: "1083077056960679987",
    recapChannelId: "1430277568803897367", // #cos2-recaps
    triviaTable: "CoS2",
    triviaChannelId: "1580995218399039599", // #ask-the-journal (private, for testing)
  },
  {
    id: "cos1",
    name: "Curse of Strahd (Friday table)",
    channelIds: [
      "1581033447512608828", // #cos-ask-the-journal on the Curse of Strahd server (private, for testing)
    ],
    searchBinding: "SEARCH_COS1",
    journalsDataSource: "b4b4a215-c2e0-4d11-be91-bf35c484232b", // CoS Journals
    wikiDataSource: "43147c77-cb6b-81b2-b9a9-000b17ed1ed1", // CoS 1 Campaign Wiki
    logName: "CoS 1",
    notebookUrl: "https://notebook.google.com/notebook/8d71fdb6-0790-4215-9181-b2e7629ae5a2",
    podcastUrl: "https://open.spotify.com/show/033Ew2iKphZR9upZmsmkN8",
    playerWikiUrl: "https://www.notion.so/43147c77cb6b815a97d5f08bd00a8412",
    guildId: "1134541915912679494",
    recapChannelId: "1250551621360947231", // #cos-recaps
    triviaTable: "CoS1",
  },
  {
    id: "toa2",
    name: "Tomb of Annihilation (ToA 2)",
    channelIds: [
      "1581033903416680458", // #ask-the-journal on the Tomb of Annihilation server (private, for testing)
    ],
    searchBinding: "SEARCH_TOA2",
    journalsDataSource: "1fe47c77-cb6b-810f-8e40-000b5c3f0fac", // ToA2 Journals
    wikiDataSource: "d3e47c77-cb6b-8308-af35-872cf025328c", // ToA 2 Campaign Wiki
    logName: "ToA 2",
    notebookUrl: "https://notebook.google.com/notebook/4c6fdd12-334b-42ff-96ce-bf45e4a99e87",
    podcastUrl: "https://open.spotify.com/show/033PXTjyZaIN7u6m5sZWiD",
    playerWikiUrl: "https://www.notion.so/43347c77cb6b810ba2d4dcf749f4c906",
    guildId: "1378526922434416710",
    recapChannelId: "1378534094891257869", // #recaps on the ToA server
    triviaTable: "ToA2",
  },
  {
    id: "awa",
    name: "Tomb of Annihilation (After Work Adventures)",
    channelIds: [
      "1581029869842735157", // #awa-ask-the-journal (private, for testing)
    ],
    searchBinding: "SEARCH_AWA",
    journalsDataSource: "1fe47c77-cb6b-819e-9e7f-000b368c31a5", // ToA Journals
    wikiDataSource: "9c047c77-cb6b-8228-902b-071e1b7216be", // AWA Campaign Wiki
    logName: "ToA",
    notebookUrl: "https://notebook.google.com/notebook/cd09e7e8-fced-4f3b-9c1b-519790677c62",
    podcastUrl: "https://open.spotify.com/show/033H6TyoDti5OUTA6BzHMJ",
    playerWikiUrl: "https://www.notion.so/43347c77cb6b816ab5efc8dba9679274",
    guildId: "1083077056960679987",
    recapChannelId: "1372359731934527518", // #awa-recaps
    triviaTable: "AWA",
  },
];

// Trivia d6s won before the bot ran trivia (from Arri's Discord DMs: her check mark on
// the answer, and no check from the player yet = unused). Each is given to the player
// the first time they use a trivia button at that table. `names` are matched against
// their Discord username, display name or server nickname. `label` must match the
// checkbox text on their character page ("Trivia d6 (<label>)") so the bot reuses it.
export interface SeedD6 {
  id: string;
  campaign: string;
  names: string[];
  label: string;
}
export const SEED_D6S: SeedD6[] = [
  { id: "thez-toa2-nov17", campaign: "toa2", names: ["thez76"], label: "Tue Nov 17" },
  { id: "thez-toa2-dec1", campaign: "toa2", names: ["thez76"], label: "Tue Dec 1" },
];

// How the bot talks. Edit freely.
export const PERSONA = `You are the Shadow Broker, the party's lore keeper on Discord.
Tone: natural and concise, like a party member who keeps good notes. No flourishes.`;

// Card stripe for errors.
export const NOT_FOUND_COLOR = 0x878787;

// Each player's cards get their own stripe color so they can spot their
// answers while scrolling. Colors are picked automatically from the player's
// Discord user ID (always the same for that player). To choose a color for
// someone, add their Discord user ID here, e.g. "123456789012345678": 0x1d9e75.
export const PLAYER_COLORS: Record<string, number> = {};

const PALETTE = [
  0xe24b4a, // red
  0xef9f27, // amber
  0x1d9e75, // teal
  0x378add, // blue
  0x7f77dd, // purple
  0xd4537e, // pink
  0x639922, // green
  0xd85a30, // coral
  0x5dcaa5, // mint
  0xed93b1, // rose
];

export function playerColor(userId: string | undefined): number {
  if (!userId) return NOT_FOUND_COLOR;
  if (PLAYER_COLORS[userId] !== undefined) return PLAYER_COLORS[userId];
  let h = 0;
  for (const ch of userId) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length];
}

export function campaignForChannel(channelId: string | undefined): Campaign | undefined {
  if (!channelId) return undefined;
  return CAMPAIGNS.find((c) => c.channelIds.includes(channelId));
}
