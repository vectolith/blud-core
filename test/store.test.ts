import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FileStore } from "../src/core/store.js";
import { storeContractTests } from "./store-contract.js";

storeContractTests("file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-store-"));
  const store = new FileStore(dir);
  await store.init();
  return {
    store,
    reopen: async () => {
      const again = new FileStore(dir);
      await again.init();
      return again;
    },
    cleanup: async () => {
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  };
});

// File specific behaviour that the shared contract cannot express.
{
  const { describe, it } = await import("node:test");
  describe("file store specifics", () => {
    it("skips a torn final line instead of failing to load", async () => {
      const dir = await mkdtemp(join(tmpdir(), "blud-torn-"));
      try {
        const store = new FileStore(dir);
        await store.init();
        await store.put("things", { id: "ok", label: "ok", n: 1 });
        const logPath = join(dir, "things", "log.jsonl");
        const { appendFile } = await import("node:fs/promises");
        await appendFile(logPath, '{"op":"put","id":"torn","value":{"id":"to');
        const reopened = new FileStore(dir);
        await reopened.init();
        const rows = await reopened.list<{ id: string }>("things");
        assert.deepEqual(
          rows.map((row) => row.id),
          ["ok"]
        );
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });
}
