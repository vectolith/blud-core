import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execCommand } from "../src/computer/exec.js";
import { resolveWithin, readTextFile, writeTextFile } from "../src/computer/fs.js";

async function withWorkspace(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "blud-exec-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("exec runs in the workspace and captures output", async () => {
  await withWorkspace(async (dir) => {
    const result = await execCommand("pwd && echo hello", { cwd: dir, timeoutMs: 5000, maxBytes: 4096 });
    assert.equal(result.code, 0);
    assert.match(result.stdout, /hello/);
    assert.ok(result.stdout.includes(dir));
  });
});

test("exec kills a hung process group on timeout", async () => {
  await withWorkspace(async (dir) => {
    const started = Date.now();
    const result = await execCommand("sleep 30", { cwd: dir, timeoutMs: 600, maxBytes: 4096 });
    const elapsed = Date.now() - started;
    assert.equal(result.timedOut, true);
    assert.ok(elapsed < 5000, "should stop near the timeout, took " + elapsed + "ms");
  });
});

test("exec caps output instead of buffering forever", async () => {
  await withWorkspace(async (dir) => {
    const result = await execCommand("head -c 200000 /dev/zero | tr '\\0' 'a'", {
      cwd: dir,
      timeoutMs: 10000,
      maxBytes: 1000
    });
    assert.equal(result.truncated, true);
    assert.ok(result.stdout.length <= 1000);
  });
});

test("fs tools refuse to escape the workspace", async () => {
  await withWorkspace(async (dir) => {
    assert.throws(() => resolveWithin(dir, "../etc/passwd"));
    assert.throws(() => resolveWithin(dir, "/etc/passwd"));

    await writeTextFile(dir, "notes/a.txt", "inside");
    const read = await readTextFile(dir, "notes/a.txt", 1024);
    assert.equal(read.content, "inside");

    await writeFile(join(dir, "outside.txt"), "secret");
    assert.throws(() => resolveWithin(dir, "sub/../../outside.txt"));
  });
});
