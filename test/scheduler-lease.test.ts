import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Scheduler } from "../src/core/scheduler.js";
import { FileStore } from "../src/core/store.js";

async function tempStore(): Promise<{ store: FileStore; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), "blud-lease-"));
  const store = new FileStore(dir);
  await store.init();
  return { store, dir };
}

// Start the clock 5s into the current minute so the later ticks (+15s/+20s)
// never cross a minute boundary (e.g. 09:00:50 -> 09:01:05) and make the same
// cron job fire a second time, independently of the lease logic under test.
// Leases are compared against the real clock, so the base must stay near now.
function insideThisMinute(offsetMs: number): Date {
  const minuteStart = Math.floor(Date.now() / 60_000) * 60_000;
  const candidate = new Date(minuteStart + offsetMs);
  return candidate.getTime() < Date.now() ? new Date(candidate.getTime() + 60_000) : candidate;
}
const at = insideThisMinute(5_000);

test("a job claimed by one instance is not claimable by a second in the same window", async () => {
  const { store, dir } = await tempStore();
  try {
    let fired = 0;
    const onFire = async () => {
      fired += 1;
    };
    const make = (owner: string) => {
      const scheduler = new Scheduler({
        owner,
        lease: {
          claim: (key, own, until) => store.claimLease(key, own, until),
          release: (key, own) => store.releaseLease(key, own)
        }
      });
      scheduler.schedule("job-1", "* * * * *", onFire);
      return scheduler;
    };
    const a = make("replica-a");
    const b = make("replica-b");

    // Fire both replicas for the same wall-clock minute, concurrently.
    await Promise.all([a.tick(at), b.tick(at)]);
    assert.equal(fired, 1, "exactly one replica should run the job");

    // A later tick in the same minute stays a no-op for both.
    await Promise.all([a.tick(new Date(at.getTime() + 15000)), b.tick(new Date(at.getTime() + 20000))]);
    assert.equal(fired, 1);
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("an expired lease is reclaimable by another instance", async () => {
  const { store, dir } = await tempStore();
  try {
    const key = "job-2@2026-05-01T09:00";
    const past = new Date(Date.now() - 60_000);
    const future = new Date(Date.now() + 60_000);

    // A holds a live lease.
    assert.equal(await store.claimLease(key, "replica-a", future), true);
    // A still-unexpired lease blocks the second owner.
    assert.equal(await store.claimLease(key, "replica-b", future), false);

    // Now mark A's lease expired (owner may renew it to a past instant)...
    assert.equal(await store.claimLease(key, "replica-a", past), true);
    // ...and the second owner can reclaim the expired lease.
    assert.equal(await store.claimLease(key, "replica-b", future), true);
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});