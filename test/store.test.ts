import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileStore } from "../src/core/store.js";

test("file store persists, deletes and survives reopen", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-store-"));
  try {
    const store = new FileStore(dir);
    await store.init();

    await store.put("notes", { id: "a", text: "first" });
    await store.put("notes", { id: "b", text: "second" });
    assert.equal((await store.list("notes")).length, 2);

    await store.put("notes", { id: "a", text: "updated" });
    const updated = await store.get<{ id: string; text: string }>("notes", "a");
    assert.equal(updated?.text, "updated");
    assert.equal((await store.list("notes")).length, 2);

    await store.remove("notes", "b");
    assert.equal((await store.list("notes")).length, 1);

    const reopened = new FileStore(dir);
    await reopened.init();
    const survivors = await reopened.list<{ id: string; text: string }>("notes");
    assert.equal(survivors.length, 1);
    assert.equal(survivors[0]?.text, "updated");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("compaction rewrites the log and keeps the live set", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blud-compact-"));
  try {
    const store = new FileStore(dir);
    await store.init();
    for (let index = 0; index < 20; index += 1) {
      await store.put("items", { id: "x", value: index });
    }
    const kept = await store.compact("items");
    assert.equal(kept, 1);

    const reopened = new FileStore(dir);
    await reopened.init();
    const items = await reopened.list<{ id: string; value: number }>("items");
    assert.equal(items.length, 1);
    assert.equal(items[0]?.value, 19);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
