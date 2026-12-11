// Finds the picture on an NPC's (or player character's) wiki card, so
// "Who is Ireena?" can show her portrait on the answer card.

export interface Person {
  name: string;
  pageId: string;
}

export interface Picture {
  bytes: Uint8Array;
  filename: string;
  contentType: string;
}

const NOTION_VERSION = "2025-09-03";
const MAX_BYTES = 8 * 1024 * 1024; // keep well under Discord's upload limit
const TIMEOUT_MS = 4000;

const GENERIC = new Set("the of and lady lord sir madame father mother brother sister old young saint mr mrs miss dr".split(" "));
const nameWords = (name: string) =>
  (name.toLowerCase().match(/[a-z0-9']+/g) || []).filter((w) => w.length >= 3 && !GENERIC.has(w));

// Small spelling slips ("Perriwimple" for "Parriwimple") still count as the same name.
function closeEnough(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 5 || Math.abs(a.length - b.length) > 2) return false;
  const allowed = a.length >= 8 ? 2 : 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length] <= allowed;
}

// Only questions that are about a person get a picture: "Who is Ireena?", "Tell me about
// Father Donavich", or just "Ireena?". After the lead-in, the rest of the question has to be
// mostly that person's name, so "What's happening with the wine?" never picks up a face.
const LEAD_IN =
  /^\s*(?:(?:who|what)\s*(?:'s|’s|\s+is|\s+was|\s+are|\s+were)|tell me (?:more )?about|what do (?:we|i) know about|remind me who)\s+/i;
const FILLER = new Set("the a an again exactly".split(" "));

export function personAskedAbout(question: string, people: Person[] | undefined): Person | undefined {
  if (!people?.length) return undefined;
  const q = question.trim().replace(/[?!.]+$/, "");
  const leadIn = q.match(LEAD_IN);
  const rest = leadIn ? q.slice(leadIn[0].length) : q;
  const restWords = (rest.toLowerCase().match(/[a-z0-9']+/g) || []).filter((w) => !FILLER.has(w));
  // Without a lead-in, only a bare name (up to three words) counts.
  if (!leadIn && restWords.length > 3) return undefined;
  if (!restWords.length || restWords.length > 4) return undefined;

  let best: { p: Person; score: number } | undefined;
  for (const p of people) {
    const name = nameWords(p.name);
    const matched = restWords.filter((w) => name.some((n) => n === w || closeEnough(w, n))).length;
    // Most of what's left must be the name ("Ireena", "Ireena Kolyana", "Father Donavich").
    if (!matched || matched * 2 < restWords.filter((w) => !GENERIC.has(w)).length) continue;
    if (!best || matched > best.score || (matched === best.score && p.name.length > best.p.name.length)) best = { p, score: matched };
  }
  return best?.p;
}

function extensionFor(contentType: string, url: string): string {
  if (/png/i.test(contentType)) return "png";
  if (/webp/i.test(contentType)) return "webp";
  if (/gif/i.test(contentType)) return "gif";
  if (/jpe?g/i.test(contentType)) return "jpg";
  const m = url.split("?")[0].match(/\.(png|webp|gif|jpe?g)$/i);
  return m ? m[1].toLowerCase().replace("jpeg", "jpg") : "png";
}

// The first image in the top few blocks of the page, downloaded so it can be
// attached to the Discord message (Notion's own image links expire after an hour).
export async function fetchPicture(token: string, pageId: string): Promise<Picture | null> {
  try {
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    const res = await fetch(`https://api.notion.com/v1/blocks/${pageId}/children?page_size=5`, {
      signal,
      headers: { Authorization: `Bearer ${token}`, "Notion-Version": NOTION_VERSION },
    });
    if (!res.ok) return null;
    const data: any = await res.json();
    const image = (data.results || []).find((b: any) => b?.type === "image")?.image;
    const url: string | undefined = image?.file?.url || image?.external?.url;
    if (!url) return null;
    const img = await fetch(url, { signal });
    if (!img.ok) return null;
    const contentType = img.headers.get("content-type") || "";
    if (contentType && !contentType.startsWith("image/")) return null;
    const bytes = new Uint8Array(await img.arrayBuffer());
    if (!bytes.length || bytes.length > MAX_BYTES) return null;
    return { bytes, filename: `portrait.${extensionFor(contentType, url)}`, contentType: contentType || "image/png" };
  } catch (err) {
    console.warn("portrait fetch failed", err instanceof Error ? err.message : String(err));
    return null;
  }
}
