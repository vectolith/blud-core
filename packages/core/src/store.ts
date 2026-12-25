import { mkdir, open, readdir, readFile, rename, writeFile, unlink } from "node:fs/promises";
import { join } from "node:path";

export interface Entity {
  id: string;
}

/**
 * Durable key-value store, one logical table per agent concept.
 *
 * Two implementations ship: FileStore (append-only JSONL on the local disk) and
 * PostgresStore (jsonb rows). Everything above this interface is storage
 * agnostic, so swapping backends never touches agent, channel or server code.
 */
export interface Store {
  init(): Promise<void>;
  put<T extends Entity>(table: string, value: T): Promise<T>;
  get<T extends Entity>(table: string, id: string): Promise<T | undefined>;
  list<T extends Entity>(table: string): Promise<T[]>;
  remove(table: string, id: string): Promise<boolean>;
  compact(table: string): Promise<number>;
  drop(table: string): Promise<void>;
  /**
   * Atomically try to take a lease. Returns true when this caller now holds it
   * (either because it was free, expired, or already ours), false when another
   * owner holds an unexpired lease. This is what makes one scheduler tick run on
   * exactly one replica when several share the same store.
   */
  claimLease(key: string, owner: string, leasedUntil: Date): Promise<boolean>;
  /** Give a lease back early (only if we still own it). */
  releaseLease(key: string, owner: string): Promise<void>;
  close(): Promise<void>;
}

interface LogRecord {
  op?: string;
  id?: string;
  value?: Entity;
}

/**
 * Append-only JSONL store, one log per table, indexed in memory.
 *
 * Every write is a single O_APPEND line followed by fsync, so a crash can only
 * tear the final line; torn lines are skipped on load. Compaction rewrites the
 * live set into a temp file and atomically renames it over the log.
 */
interface LeaseRecord {
  owner: string;
  leasedUntil: number;
}

export class FileStore implements Store {
  private readonly root: string;
  private readonly tables = new Map<string, Map<string, Entity>>();
  private readonly leases = new Map<string, LeaseRecord>();

  constructor(root: string) {
    this.root = root;
  }

  async init(): Promise<void> {
    await mkdir(this.root, { recursive: true });
    const entries = await readdir(this.root).catch(() => [] as string[]);
    for (const name of entries) {
      if (name.startsWith("_")) continue;
      await this.loadTable(name);
    }
    await this.loadLeases();
  }

  private leasePath(): string {
    return join(this.root, "_scheduler_leases.json");
  }

  private async loadLeases(): Promise<void> {
    const text = await readFile(this.leasePath(), "utf8").catch(() => "");
    if (!text.trim()) return;
    try {
      const parsed = JSON.parse(text) as Record<string, LeaseRecord>;
      for (const [key, record] of Object.entries(parsed)) {
        if (record && typeof record.owner === "string" && typeof record.leasedUntil === "number") {
          this.leases.set(key, record);
        }
      }
    } catch {
      return;
    }
  }

  private async saveLeases(): Promise<void> {
    const target = this.leasePath();
    const temp = target + ".tmp";
    await mkdir(this.root, { recursive: true });
    await writeFile(temp, JSON.stringify(Object.fromEntries(this.leases)), "utf8");
    await rename(temp, target);
  }

  /** In-process atomic (the check and set happen before any await) and persisted to disk. */
  async claimLease(key: string, owner: string, leasedUntil: Date): Promise<boolean> {
    const existing = this.leases.get(key);
    const now = Date.now();
    if (existing && existing.leasedUntil > now && existing.owner !== owner) return false;
    this.leases.set(key, { owner, leasedUntil: leasedUntil.getTime() });
    await this.saveLeases();
    return true;
  }

  async releaseLease(key: string, owner: string): Promise<void> {
    const existing = this.leases.get(key);
    if (existing && existing.owner === owner) {
      this.leases.delete(key);
      await this.saveLeases();
    }
  }

  private tableDir(table: string): string {
    return join(this.root, table);
  }

  private logPath(table: string): string {
    return join(this.tableDir(table), "log.jsonl");
  }

  private async loadTable(table: string): Promise<Map<string, Entity>> {
    const existing = this.tables.get(table);
    if (existing) return existing;

    const map = new Map<string, Entity>();
    this.tables.set(table, map);

    const text = await readFile(this.logPath(table), "utf8").catch(() => "");
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let record: LogRecord;
      try {
        record = JSON.parse(line) as LogRecord;
      } catch {
        continue;
      }
      if (!record.id) continue;
      if (record.op === "del") map.delete(record.id);
      else if (record.value) map.set(record.value.id, record.value);
    }
    return map;
  }

  private async append(table: string, record: LogRecord): Promise<void> {
    await mkdir(this.tableDir(table), { recursive: true });
    const handle = await open(this.logPath(table), "a");
    try {
      await handle.write(JSON.stringify(record) + "\n");
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  async put<T extends Entity>(table: string, value: T): Promise<T> {
    const map = await this.loadTable(table);
    await this.append(table, { op: "put", id: value.id, value });
    map.set(value.id, value);
    return value;
  }

  async remove(table: string, id: string): Promise<boolean> {
    const map = await this.loadTable(table);
    await this.append(table, { op: "del", id });
    return map.delete(id);
  }

  async get<T extends Entity>(table: string, id: string): Promise<T | undefined> {
    const map = await this.loadTable(table);
    return map.get(id) as T | undefined;
  }

  async list<T extends Entity>(table: string): Promise<T[]> {
    const map = await this.loadTable(table);
    return [...map.values()] as T[];
  }

  /** Rewrite the log as a snapshot of the live set. Returns rows kept. */
  async compact(table: string): Promise<number> {
    const map = await this.loadTable(table);
    await mkdir(this.tableDir(table), { recursive: true });
    const target = this.logPath(table);
    const temp = target + ".tmp";
    const lines = [...map.values()].map((value) => JSON.stringify({ op: "put", id: value.id, value }));
    await writeFile(temp, lines.join("\n") + (lines.length ? "\n" : ""), "utf8");
    await rename(temp, target);
    return map.size;
  }

  /** Drop a whole table from disk and memory. */
  async drop(table: string): Promise<void> {
    this.tables.delete(table);
    await unlink(this.logPath(table)).catch(() => undefined);
  }

  /** Nothing to release for a file store; present to share the Store contract. */
  async close(): Promise<void> {
    this.tables.clear();
  }
}
