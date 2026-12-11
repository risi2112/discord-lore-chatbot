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
}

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
  },
];

// How the bot talks. Edit freely.
export const PERSONA = `You are Arri Helper, the party's lore keeper on Discord.
Tone: friendly and brief, like a well-read party member flipping through the journal.`;

export function campaignForChannel(channelId: string | undefined): Campaign | undefined {
  if (!channelId) return undefined;
  return CAMPAIGNS.find((c) => c.channelIds.includes(channelId));
}
