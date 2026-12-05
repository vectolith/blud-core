export interface CronEntry {
  id: string;
  expression: string;
  onFire: () => Promise<void>;
  lastFiredKey?: string;
  running?: boolean;
}

function parseField(field: string, min: number, max: number): Set<number> {
  const values = new Set<number>();
  for (const part of field.split(",")) {
    const token = part.trim();
    if (token === "") throw new Error("empty cron field part");

    const [rangePart, stepPart] = token.split("/");
    const step = stepPart === undefined ? 1 : Number(stepPart);
    if (!Number.isInteger(step) || step <= 0) throw new Error("invalid cron step: " + token);

    let start = min;
    let end = max;
    if (rangePart !== "*") {
      const bounds = rangePart.split("-");
      const first = Number(bounds[0]);
      if (!Number.isInteger(first)) throw new Error("invalid cron value: " + token);
      start = first;
      end = bounds.length > 1 ? Number(bounds[1]) : first;
      if (!Number.isInteger(end)) throw new Error("invalid cron range: " + token);
    }

    for (let value = start; value <= end; value += step) {
      if (value < min || value > max) throw new Error("cron value out of range: " + token);
      values.add(value);
    }
  }
  return values;
}

export function cronMatches(expression: string, date: Date): boolean {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error("cron expression needs 5 fields: " + expression);

  const minutes = parseField(fields[0] ?? "", 0, 59);
  const hours = parseField(fields[1] ?? "", 0, 23);
  const daysOfMonth = parseField(fields[2] ?? "", 1, 31);
  const months = parseField(fields[3] ?? "", 1, 12);
  const rawDaysOfWeek = fields[4] ?? "";
  const daysOfWeek = parseField(rawDaysOfWeek.replace(/7/g, "0"), 0, 6);

  if (!minutes.has(date.getMinutes())) return false;
  if (!hours.has(date.getHours())) return false;
  if (!months.has(date.getMonth() + 1)) return false;

  const domRestricted = (fields[2] ?? "") !== "*";
  const dowRestricted = rawDaysOfWeek !== "*";
  const domHit = daysOfMonth.has(date.getDate());
  const dowHit = daysOfWeek.has(date.getDay());

  if (domRestricted && dowRestricted) return domHit || dowHit;
  if (domRestricted) return domHit;
  if (dowRestricted) return dowHit;
  return true;
}

export function minuteKey(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return (
    date.getFullYear() +
    "-" +
    pad(date.getMonth() + 1) +
    "-" +
    pad(date.getDate()) +
    "T" +
    pad(date.getHours()) +
    ":" +
    pad(date.getMinutes())
  );
}

/** Fires cron entries at most once per matching wall-clock minute. */
export class Scheduler {
  private readonly entries = new Map<string, CronEntry>();
  private readonly tickMs: number;
  private readonly onError: (id: string, error: unknown) => void;
  private timer?: NodeJS.Timeout;

  constructor(options: { tickMs?: number; onError?: (id: string, error: unknown) => void } = {}) {
    this.tickMs = options.tickMs ?? 15000;
    this.onError = options.onError ?? (() => undefined);
  }

  schedule(id: string, expression: string, onFire: () => Promise<void>): void {
    // Validate eagerly so a bad expression fails at creation, not at 3am.
    parseField(expression.trim().split(/\s+/)[0] ?? "", 0, 59);
    this.entries.set(id, { id, expression, onFire });
  }

  unschedule(id: string): boolean {
    return this.entries.delete(id);
  }

  list(): { id: string; expression: string }[] {
    return [...this.entries.values()].map((entry) => ({ id: entry.id, expression: entry.expression }));
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), this.tickMs);
    this.timer.unref?.();
    this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  tick(now: Date = new Date()): void {
    const key = minuteKey(now);
    for (const entry of this.entries.values()) {
      if (entry.running) continue;
      if (entry.lastFiredKey === key) continue;
      let match = false;
      try {
        match = cronMatches(entry.expression, now);
      } catch (error) {
        this.onError(entry.id, error);
        continue;
      }
      if (!match) continue;

      entry.lastFiredKey = key;
      entry.running = true;
      void entry
        .onFire()
        .catch((error) => this.onError(entry.id, error))
        .finally(() => {
          entry.running = false;
        });
    }
  }
}
