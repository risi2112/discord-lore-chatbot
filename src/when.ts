// Reads a date and time Arri types in the edit form, in New York time.

const TIME_ZONE = "America/New_York";
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

function parts(ms: number) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: TIME_ZONE, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" })
      .formatToParts(new Date(ms))
      .map((x) => [x.type, Number(x.value)]),
  );
  return { y: p.year, m: p.month, d: p.day, h: p.hour, min: p.minute };
}

function fromNewYork(y: number, m: number, d: number, h: number, min: number): number {
  const wall = Date.UTC(y, m - 1, d, h, min);
  let t = wall;
  // Twice, so a guess on the wrong side of a clock change settles.
  for (let i = 0; i < 2; i++) {
    const p = parts(t);
    t += wall - Date.UTC(p.y, p.m - 1, p.d, p.h, p.min);
  }
  return t;
}

// "Dec 18, 2026 7:30 PM", the format the form is pre-filled with.
export function formatWhen(iso: string): string {
  const p = parts(Date.parse(iso));
  const month = MONTHS[p.m - 1];
  return `${month[0].toUpperCase()}${month.slice(1)} ${p.d}, ${p.y} ${p.h % 12 || 12}:${String(p.min).padStart(2, "0")} ${p.h < 12 ? "AM" : "PM"}`;
}

// Understands "Dec 19, 2026 8:00 PM", "Saturday Dec 19 8pm", "12/19 8pm", and a date or a
// time on its own (the other half stays as it was). Returns undefined if it can't tell.
export function parseWhen(input: string, currentIso: string, now = Date.now()): string | undefined {
  let rest = input.trim().toLowerCase();
  const cur = parts(Date.parse(currentIso));

  let { h, min } = cur;
  let found = false;
  const clock = rest.match(/\b(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m?\b\.?/) ?? rest.match(/\b(\d{1,2}):(\d{2})\b/);
  if (clock) {
    h = Number(clock[1]);
    min = Number(clock[2] ?? 0);
    if (clock[3]) {
      if (h < 1 || h > 12) return undefined;
      h = (h % 12) + (clock[3] === "p" ? 12 : 0);
    }
    if (h > 23 || min > 59) return undefined;
    rest = rest.replace(clock[0], " ");
    found = true;
  }

  let { y, m, d } = cur;
  const named = rest.match(new RegExp(`\\b(${MONTHS.join("|")})[a-z]*\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?\\b`));
  const slashed = rest.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/);
  const date = named ?? slashed;
  if (date) {
    m = named ? MONTHS.indexOf(named[1]) + 1 : Number(date[1]);
    d = Number(date[2]);
    if (date[3]) y = Number(date[3]) + (date[3].length === 2 ? 2000 : 0);
    else {
      // No year given: the next time that date comes around.
      y = parts(now).y;
      if (fromNewYork(y, m, d, 23, 59) < now) y++;
    }
    const check = new Date(Date.UTC(y, m - 1, d));
    if (check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) return undefined;
    rest = rest.replace(date[0], " ");
    found = true;
  }
  // Anything left that isn't a weekday or filler means it was misread ("next friday", "tomorrow 8pm").
  rest = rest.replace(/\b(mon|tue|wed|thu|fri|sat|sun)[a-z]*\b/g, (w) => (date ? " " : w)).replace(/\b(at|on|et|est|edt)\b|[,.@\s-]/g, "");
  if (!found || rest) return undefined;
  return new Date(fromNewYork(y, m, d, h, min)).toISOString();
}

// A given hour, New York time, on the calendar day before a game.
export function dayBeforeAt(iso: string, hour: number): number {
  const p = parts(Date.parse(iso));
  return fromNewYork(p.y, p.m, p.d - 1, hour, 0);
}

// The hour (0 to 23) and the calendar day in New York. Days count up by one, so they can be subtracted.
export const nyHour = (at: number) => Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "2-digit", hourCycle: "h23" }).format(at));
export const nyDay = (at: number) => Date.parse(new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(at)) / 86_400_000;
