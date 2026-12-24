/** How browser-assisted downloads run: speed, hours, subtitles. Kept in this browser. */
export const ASSIST_KEY = 'prism.assist';

export interface AssistSettings {
  /** KB per second; 0 = no limit. */
  limit: number;
  /** New downloads wait for these hours. */
  scheduled: boolean;
  /** Minutes after midnight, local time. */
  from: number;
  to: number;
  subtitles: boolean;
}

const DEFAULTS: AssistSettings = { limit: 0, scheduled: false, from: 60, to: 420, subtitles: true };

const whole = (v: unknown, max: number, fallback: number) => {
  const n = typeof v === 'number' ? Math.floor(v) : NaN;
  return n >= 0 && n <= max ? n : fallback;
};

export function normalizeAssist(raw: unknown): AssistSettings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    limit: whole(r.limit, 10_000_000, DEFAULTS.limit),
    scheduled: r.scheduled === true,
    from: whole(r.from, 1439, DEFAULTS.from),
    to: whole(r.to, 1439, DEFAULTS.to),
    subtitles: r.subtitles !== false,
  };
}

/** Whether scheduled downloads may start now. The hours can pass midnight; equal ones mean all day. */
export function inHours(s: AssistSettings, now = new Date()): boolean {
  if (!s.scheduled || s.from === s.to) return true;
  const m = now.getHours() * 60 + now.getMinutes();
  return s.from < s.to ? m >= s.from && m < s.to : m >= s.from || m < s.to;
}

export const clock = (minutes: number): string =>
  `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

/** `HH:MM`, as `<input type=time>` gives it. */
export function minutesOf(text: string): number | undefined {
  const m = /^(\d{2}):(\d{2})$/.exec(text);
  return m && Number(m[1]) < 24 && Number(m[2]) < 60 ? Number(m[1]) * 60 + Number(m[2]) : undefined;
}
