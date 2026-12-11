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

// Only questions about who/what someone is get a picture, not every question that mentions a name.
const ABOUT = /^\s*(who|what)\s*(?:'s|’s|\s+is|\s+was|\s+are|\s+were)\b|\btell me (?:about|more about)\b|\bwhat do (?:we|i) know about\b/i;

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

export function personAskedAbout(question: string, people: Person[] | undefined): Person | undefined {
  if (!people?.length) return undefined;
  const q = question.trim();
  const bare = /^[\p{L}'.-]+(?:\s+[\p{L}'.-]+){0,2}\??$/u.test(q); // just a name, e.g. "Ireena?" or "Father Donavich"
  if (!ABOUT.test(q) && !bare) return undefined;
  const asked = new Set(q.toLowerCase().match(/[a-z0-9']+/g) || []);
  let best: { p: Person; score: number } | undefined;
  for (const p of people) {
    const askedWords = [...asked];
    const score = nameWords(p.name).filter((w) => asked.has(w) || askedWords.some((a) => closeEnough(a, w))).length;
    if (score > 0 && (!best || score > best.score || (score === best.score && p.name.length > best.p.name.length))) best = { p, score };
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
