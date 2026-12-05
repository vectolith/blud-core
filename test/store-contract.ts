import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Entity, Store } from "../src/core/store.js";

interface Thing extends Entity {
  id: string;
  label: string;
  n: number;
}

export interface StoreFixture {
  store: Store;
  /** Fresh handle on the same durable data, to prove writes survive a restart. */
  reopen: () => Promise<Store>;
  cleanup: () => Promise<void>;
}

/**
 * The storage contract every backend must satisfy. File and Postgres stores run
 * this same suite, so a backend cannot quietly drift from the other one.
 */
export function storeContractTests(name: string, makeFixture: () => Promise<StoreFixture>): void {
  describe("store contract: " + name, () => {
    it("round trips a value", async () => {
      const f = await makeFixture();
      try {
        const thing: Thing = { id: "a", label: "alpha", n: 1 };
        assert.deepEqual(await f.store.put("things", thing), thing);
        assert.deepEqual(await f.store.get<Thing>("things", "a"), thing);
      } finally {
        await f.cleanup();
      }
    });

    it("returns undefined for a missing row", async () => {
      const f = await makeFixture();
      try {
        assert.equal(await f.store.get<Thing>("things", "nope"), undefined);
      } finally {
        await f.cleanup();
      }
    });

    it("upserts without duplicating rows", async () => {
      const f = await makeFixture();
      try {
        await f.store.put("things", { id: "a", label: "one", n: 1 });
        await f.store.put("things", { id: "a", label: "two", n: 2 });
        const rows = await f.store.list<Thing>("things");
        assert.equal(rows.length, 1);
        assert.equal(rows[0]?.label, "two");
      } finally {
        await f.cleanup();
      }
    });

    it("lists in insertion order and keeps the original position on update", async () => {
      const f = await makeFixture();
      try {
        await f.store.put("things", { id: "a", label: "a", n: 1 });
        await f.store.put("things", { id: "b", label: "b", n: 2 });
        await f.store.put("things", { id: "c", label: "c", n: 3 });
        await f.store.put("things", { id: "a", label: "a2", n: 4 });
        const ids = (await f.store.list<Thing>("things")).map((row) => row.id);
        assert.deepEqual(ids, ["a", "b", "c"]);
      } finally {
        await f.cleanup();
      }
    });

    it("removes rows and reports whether anything was deleted", async () => {
      const f = await makeFixture();
      try {
        await f.store.put("things", { id: "a", label: "a", n: 1 });
        assert.equal(await f.store.remove("things", "a"), true);
        assert.equal(await f.store.remove("things", "a"), false);
        assert.equal(await f.store.get<Thing>("things", "a"), undefined);
      } finally {
        await f.cleanup();
      }
    });

    it("compacts to the live row count", async () => {
      const f = await makeFixture();
      try {
        await f.store.put("things", { id: "a", label: "a", n: 1 });
        await f.store.put("things", { id: "a", label: "a2", n: 2 });
        await f.store.put("things", { id: "b", label: "b", n: 3 });
        assert.equal(await f.store.compact("things"), 2);
        assert.equal((await f.store.list<Thing>("things")).length, 2);
      } finally {
        await f.cleanup();
      }
    });

    it("drops one table without touching the others", async () => {
      const f = await makeFixture();
      try {
        await f.store.put("things", { id: "a", label: "a", n: 1 });
        await f.store.put("others", { id: "x", label: "x", n: 9 });
        await f.store.drop("things");
        assert.equal((await f.store.list<Thing>("things")).length, 0);
        assert.equal((await f.store.list<Thing>("others")).length, 1);
      } finally {
        await f.cleanup();
      }
    });

    it("persists across a reopen", async () => {
      const f = await makeFixture();
      try {
        await f.store.put("things", { id: "a", label: "durable", n: 7 });
        const again = await f.reopen();
        try {
          const row = await again.get<Thing>("things", "a");
          assert.equal(row?.label, "durable");
        } finally {
          await again.close();
        }
      } finally {
        await f.cleanup();
      }
    });
  });
}
