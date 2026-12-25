import pg from "pg";
import type { Entity, Store } from "./store.js";

const { Pool } = pg;

export interface PostgresStoreOptions {
  connectionString: string;
  poolMax?: number;
  /** Prefix applied to internal table names, so several apps can share one database. */
  namespace?: string;
}

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

/**
 * Migrations for the Postgres store. Append only: never edit an applied entry.
 *
 * v1 puts every logical table in one physical table with a jsonb payload, so a
 * new agent table never needs a migration and never needs DDL rights at runtime.
 */
export function migrations(namespace: string): Migration[] {
  const entities = namespace + "_entities";
  const applied = namespace + "_migrations";
  return [
    {
      version: 1,
      name: "entities-and-migrations",
      sql: [
        "create table if not exists " + applied + " (version integer primary key, name text not null, applied_at timestamptz not null default now());",
        "create table if not exists " + entities + " (",
        "  seq bigserial primary key,",
        "  table_name text not null,",
        "  id text not null,",
        "  value jsonb not null,",
        "  updated_at timestamptz not null default now(),",
        "  constraint " + entities + "_uniq unique (table_name, id)",
        ");",
        "create index if not exists " + entities + "_table_seq on " + entities + " (table_name, seq);"
      ].join("\n")
    },
    {
      version: 2,
      name: "scheduler-leases",
      sql: [
        "create table if not exists " + namespace + "_scheduler_leases (",
        "  lease_key text primary key,",
        "  owner text not null,",
        "  leased_until timestamptz not null",
        ");",
        "create index if not exists " + namespace + "_scheduler_leases_until on " + namespace + "_scheduler_leases (leased_until);"
      ].join("\n")
    }
  ];
}

/**
 * Postgres-backed durable store.
 *
 * Same contract as FileStore: put is an upsert, list is insertion ordered, and
 * drop removes only one logical table. Migrations run inside an advisory lock
 * so several replicas can boot at once against the same database.
 */
export class PostgresStore implements Store {
  private readonly pool: pg.Pool;
  private readonly entities: string;
  private readonly applied: string;
  private readonly migrations: Migration[];
  private readonly leases: string;
  private schemaReady = false;

  constructor(options: PostgresStoreOptions) {
    if (!options.connectionString) throw new Error("PostgresStore needs a connection string (BLUD_DATABASE_URL)");
    const namespace = (options.namespace ?? "blud").replace(/[^a-z0-9_]/gi, "_");
    this.pool = new Pool({
      connectionString: options.connectionString,
      max: options.poolMax ?? 10,
      application_name: "blud"
    });
    this.entities = namespace + "_entities";
    this.applied = namespace + "_migrations";
    this.leases = namespace + "_scheduler_leases";
    this.migrations = migrations(namespace);
  }

  /** Connect, then apply any missing migrations. Safe to call repeatedly. */
  async init(): Promise<void> {
    if (this.schemaReady) return;
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      await client.query("select pg_advisory_xact_lock(hashtext($1))", ["blud:migrate"]);
      await client.query(
        "create table if not exists " + this.applied + " (version integer primary key, name text not null, applied_at timestamptz not null default now())"
      );
      const done = await client.query<{ version: number }>("select version from " + this.applied);
      const appliedVersions = new Set(done.rows.map((row) => row.version));
      for (const migration of this.migrations) {
        if (appliedVersions.has(migration.version)) continue;
        await client.query(migration.sql);
        await client.query("insert into " + this.applied + " (version, name) values ($1, $2)", [
          migration.version,
          migration.name
        ]);
      }
      await client.query("commit");
    } catch (error) {
      await client.query("rollback").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    this.schemaReady = true;
  }

  async put<T extends Entity>(table: string, value: T): Promise<T> {
    await this.init();
    await this.pool.query(
      "insert into " + this.entities + " (table_name, id, value) values ($1, $2, $3::jsonb) " +
        "on conflict (table_name, id) do update set value = excluded.value, updated_at = now()",
      [table, value.id, JSON.stringify(value)]
    );
    return value;
  }

  async get<T extends Entity>(table: string, id: string): Promise<T | undefined> {
    await this.init();
    const result = await this.pool.query<{ value: T }>(
      "select value from " + this.entities + " where table_name = $1 and id = $2",
      [table, id]
    );
    return result.rows[0]?.value;
  }

  async list<T extends Entity>(table: string): Promise<T[]> {
    await this.init();
    const result = await this.pool.query<{ value: T }>(
      "select value from " + this.entities + " where table_name = $1 order by seq",
      [table]
    );
    return result.rows.map((row) => row.value);
  }

  async remove(table: string, id: string): Promise<boolean> {
    await this.init();
    const result = await this.pool.query(
      "delete from " + this.entities + " where table_name = $1 and id = $2",
      [table, id]
    );
    return (result.rowCount ?? 0) > 0;
  }

  /**
   * Postgres has no append log to compact, so this reports the live row count.
   * It still exists so callers can treat both stores the same way.
   */
  async compact(table: string): Promise<number> {
    await this.init();
    const result = await this.pool.query<{ count: string }>(
      "select count(*)::text as count from " + this.entities + " where table_name = $1",
      [table]
    );
    return Number(result.rows[0]?.count ?? "0");
  }

  async drop(table: string): Promise<void> {
    await this.init();
    await this.pool.query("delete from " + this.entities + " where table_name = $1", [table]);
  }

  async claimLease(key: string, owner: string, leasedUntil: Date): Promise<boolean> {
    await this.init();
    const result = await this.pool.query(
      "insert into " + this.leases + " (lease_key, owner, leased_until) values ($1, $2, $3) " +
        "on conflict (lease_key) do update set owner = excluded.owner, leased_until = excluded.leased_until " +
        "where " + this.leases + ".leased_until < now() " +
        "returning owner",
      [key, owner, leasedUntil.toISOString()]
    );
    return (result.rowCount ?? 0) > 0;
  }

  async releaseLease(key: string, owner: string): Promise<void> {
    await this.init();
    await this.pool.query("delete from " + this.leases + " where lease_key = $1 and owner = $2", [key, owner]);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
