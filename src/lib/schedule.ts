/** When a schedule runs, in words, and the few shapes of it that can be changed here. The time is the schedule's own zone's. */

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const NUMBER = /^\d+$/;
const clock = (hour: number, minute: number) => `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;

/** What can be edited here. */
export interface Simple {
  every: 'day' | 'weekdays' | 'week' | 'month';
  /** of the week, 0 is Sunday; or of the month */
  day: number;
  /** "09:00" */
  time: string;
}

const fieldsOf = (cron: string) => {
  const parts = cron.trim().split(/\s+/);
  // The platform's sixth field is a year.
  return parts.length === 6 && parts[5] === '*' ? parts.slice(0, 5) : parts;
};

/** Null: made by hand in a way that this app doesn't edit. */
export function simpleOf(cron: string): Simple | null {
  const [min, hour, dom, month, dow, ...more] = fieldsOf(cron);
  if (more.length || month !== '*' || !NUMBER.test(min) || !NUMBER.test(hour) || !dow) return null;
  const time = clock(+hour, +min);
  if (dom === '*' && dow === '*') return { every: 'day', day: 1, time };
  if (dom === '*' && dow === '1-5') return { every: 'weekdays', day: 1, time };
  if (dom === '*' && /^[0-7]$/.test(dow)) return { every: 'week', day: +dow % 7, time };
  if (NUMBER.test(dom) && dow === '*') return { every: 'month', day: +dom, time };
  return null;
}

export function cronOf({ every, day, time }: Simple): string {
  const [hour, minute] = time.split(':').map(Number);
  const days = { day: '* * *', weekdays: '* * 1-5', week: `* * ${day}`, month: `${day} * *` }[every];
  return `${minute} ${hour} ${days}`;
}

/** The days a schedule keeps to: "Every day", "Weekdays", "Mon, Wed, Fri"; null for other shapes. */
function daysOf(dow: string): string | null {
  if (dow === '*') return 'Every day';
  if (dow === '1-5') return 'Weekdays';
  if (dow === '0,6' || dow === '6,0') return 'Weekends';
  if (/^[0-7]$/.test(dow)) return `Every ${DAYS[+dow % 7]}`;
  if (/^[0-7](,[0-7])+$/.test(dow)) return dow.split(',').map((d) => DAYS[+d % 7].slice(0, 3)).join(', ');
  return null;
}

/** "Every Monday, 09:00". One that has no simple words is shown as it was written. */
export function cronWords(cron: string): string {
  const raw = `Custom schedule: ${cron.trim().slice(0, 60)}`;
  const [min, hour, dom, month, dow, ...more] = fieldsOf(cron);
  if (!dow || more.length || month !== '*') return raw;
  const simple = simpleOf(cron);
  if (simple?.every === 'month') return `Every month on day ${simple.day}, ${simple.time}`;
  const days = dom === '*' ? daysOf(dow) : null;
  if (!days) return raw;
  if (simple) return `${days}, ${simple.time}`;
  const on = dow === '*' ? '' : `${days}, `;
  const start = (s: string) => (on ? on + s.charAt(0).toLowerCase() + s.slice(1) : s);
  // Others start anew with each hour or day: "every 7 minutes" would be wrong.
  const even = (field: string, of: number) => (field === '*' ? '1' : (/^\*\/([1-9]\d*)$/.exec(field)?.[1] ?? null))?.replace(/.+/, (n) => (of % +n ? '' : n)) || null;
  const step = even(min, 60);
  const span = /^(\d+)-(\d+)$/.exec(hour);
  const often = step ? (step === '1' ? 'Every minute' : `Every ${step} minutes`) : NUMBER.test(min) ? 'Every hour' : null;
  if (often && hour === '*') return start(!step && +min ? `Every hour at :${min.padStart(2, '0')}` : often);
  if (often && span) return start(`${often}, ${clock(+span[1], step ? 0 : +min)}–${clock(+span[2], step ? 59 : +min)}`);
  const hours = even(hour, 24);
  if (hours && NUMBER.test(min)) return start(`Every ${hours} hours${+min ? ` at :${min.padStart(2, '0')}` : ''}`);
  if (NUMBER.test(min) && /^\d+(,\d+)+$/.test(hour)) return `${days}, ${hour.split(',').map((h) => clock(+h, +min)).join(' and ')}`;
  return raw;
}

export const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

/** The values a field allows; null for what isn't plain numbers. */
function valuesOf(field: string, low: number, high: number): Set<number> | null {
  const out = new Set<number>();
  for (const item of field.split(',')) {
    const m = /^(?:\*|\?|(\d+)(?:-(\d+))?)(?:\/([1-9]\d*))?$/.exec(item);
    if (!m) return null;
    const from = m[1] === undefined ? low : +m[1];
    const to = m[2] !== undefined ? +m[2] : m[1] === undefined || m[3] ? high : from;
    for (let n = from; n <= to; n += +(m[3] ?? 1)) out.add(n);
  }
  return out;
}

/** What a clock in the zone shows, as if it were UTC. */
function wall(zone: string, at: number): number {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' }).formatToParts(at).map((x) => [x.type, +x.value]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
}

const DAY = 864e5;
const YEARS_AHEAD = 4 * 366;
/** When it runs next: the platform keeps the time to itself. Null: not known. */
export function nextRun(cron: string, zone: string | null, now = Date.now()): string | null {
  const f = fieldsOf(cron);
  if (f.length !== 5) return null;
  const [mins, hours, days, months, week] = [valuesOf(f[0], 0, 59), valuesOf(f[1], 0, 23), valuesOf(f[2], 1, 31), valuesOf(f[3], 1, 12), valuesOf(f[4], 0, 7)];
  if (!mins || !hours || !days || !months || !week) return null;
  const of = zone || 'UTC';
  try {
    const today = Math.floor(wall(of, now) / DAY) * DAY;
    for (let i = 0; i < YEARS_AHEAD; i++) {
      const d = new Date(today + i * DAY);
      const dow = d.getUTCDay();
      // Day of the month and of the week: the platform wants both.
      if (!months.has(d.getUTCMonth() + 1) || !days.has(d.getUTCDate()) || !(week.has(dow) || (dow === 0 && week.has(7)))) continue;
      for (const h of [...hours].sort((a, b) => a - b))
        for (const m of [...mins].sort((a, b) => a - b)) {
          const want = d.getTime() + (h * 60 + m) * 6e4;
          let at = want - (wall(of, want) - want);
          at -= wall(of, at) - want;
          // An hour that the change to summer time skips doesn't come.
          if (at > now && wall(of, at) === want) return new Date(at).toISOString();
        }
    }
  } catch {
    // A zone this computer doesn't know.
  }
  return null;
}

const offset = (zone: string, at: Date) => new Intl.DateTimeFormat('en', { timeZone: zone, timeZoneName: 'longOffset' }).formatToParts(at).find((p) => p.type === 'timeZoneName')?.value;

/** Said after the time where the schedule's clock isn't the user's: "Moscow time". */
export function zoneNote(zone: string | null | undefined): string {
  const of = zone || 'UTC';
  try {
    // In winter and in summer: today's match may end with the next change of the clocks.
    const year = new Date().getFullYear();
    if ([0, 6].every((month) => offset(of, new Date(year, month, 15)) === offset(localZone(), new Date(year, month, 15)))) return '';
  } catch {
    // A zone this computer doesn't know: its name says it.
  }
  return /^(Etc\/)?(UTC|GMT)$/.test(of) ? ' UTC' : ` ${of.split('/').pop()!.replace(/_/g, ' ')} time`;
}

/** "Mon 29 Dec, 17:00", the user's own time. */
export function whenLocal(at: string): string {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return '';
  const day = d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }).replace(',', '');
  return `${day}, ${clock(d.getHours(), d.getMinutes())}`;
}
