import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

import pg from "pg";

import { PostgresStore } from "../src/core/store_pg.js";
import { storeContractTests } from "./store-contract.js";

const { Client } = pg;

const url = process.env.BLUD_TEST_DATABASE_URL ?? "";

function namespace(): string {
  return "blud_t_" + randomBytes(4).toString("hex");
}

if (url) {
  storeContractTests("postgres", async () => {
  const ns = namespace();
  const store = new PostgresStore({ connectionString: url, namespace: ns, poolMax: 3 });
  await store.init();
  return {
    store,
    reopen: async () => {
      const again = new PostgresStore({ connectionString: url, namespace: ns, poolMax: 2 });
      await again.init();
      return again;
    },
    cleanup: async () => {
      await store.close();
      const client = new Client({ connectionString: url });
      await client.connect();
      try {
        await client.query("drop table if exists " + ns + "_entities");
        await client.query("drop table if exists " + ns + "_migrations");
      } finally {
        await client.end();
      }
    }
  };
  });
} else {
  const { describe, it } = await import("node:test");
  describe("store contract: postgres", () => {
    it("needs BLUD_TEST_DATABASE_URL", { skip: "set BLUD_TEST_DATABASE_URL to run the Postgres contract suite" }, () => undefined);
  });
}

{
  const { describe, it } = await import("node:test");
  describe("postgres store specifics", () => {
    it("applies migrations once and is idempotent on a second boot", async () => {
      if (!url) return;
      const ns = namespace();
      const first = new PostgresStore({ connectionString: url, namespace: ns });
      await first.init();
      await first.close();
      const second = new PostgresStore({ connectionString: url, namespace: ns });
      try {
        await second.init();
        const client = new Client({ connectionString: url });
        await client.connect();
        try {
          const result = await client.query<{ count: string }>(
            "select count(*)::text as count from " + ns + "_migrations"
          );
          assert.equal(result.rows[0]?.count, "2");
        } finally {
          await client.end();
        }
      } finally {
        await second.close();
        const client = new Client({ connectionString: url });
        await client.connect();
        await client.query("drop table if exists " + ns + "_entities");
        await client.query("drop table if exists " + ns + "_migrations");
        await client.end();
      }
    });

    it("refuses to construct without a connection string", () => {
      assert.throws(() => new PostgresStore({ connectionString: "" }), /connection string/);
    });
  });
}
