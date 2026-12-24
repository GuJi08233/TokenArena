import { describe, expect, it } from "vitest";

import { IngestConcurrencyGate } from "./ingest-concurrency";

describe("IngestConcurrencyGate", () => {
  it("serializes same-user ingests while letting other users proceed up to the global cap", async () => {
    const gate = new IngestConcurrencyGate({
      maxConcurrentGlobal: 2,
      maxConcurrentPerUser: 1,
      maxQueuedGlobal: 10,
    });

    const userA1 = await gate.acquire("user-a");
    expect(userA1.acquired).toBe(true);

    // Second request for user-a must wait even though a global slot is free.
    let userA2Acquired = false;
    const userA2Promise = gate.acquire("user-a").then((res) => {
      userA2Acquired = res.acquired;
      return res;
    });
    await Promise.resolve();
    expect(userA2Acquired).toBe(false);
    expect(gate.getStats()).toEqual({
      activeGlobal: 1,
      activeUsers: 1,
      queued: 1,
    });

    // Another user takes the free global slot without head-of-line blocking.
    const userB1 = await gate.acquire("user-b");
    expect(userB1.acquired).toBe(true);
    expect(gate.getStats()).toEqual({
      activeGlobal: 2,
      activeUsers: 2,
      queued: 1,
    });

    // User-c queues behind the global cap; when user-b finishes, user-c wakes
    // up even though user-a's second request was queued earlier (user-a is still active).
    const order: string[] = [];
    const userC1Promise = gate.acquire("user-c").then((res) => {
      order.push("user-c");
      return res;
    });
    await Promise.resolve();

    if (userB1.acquired) userB1.release();
    const userC1 = await userC1Promise;
    expect(userC1.acquired).toBe(true);
    expect(userA2Acquired).toBe(false);

    // Releasing user-a's first slot wakes user-a's queued second request.
    if (userA1.acquired) userA1.release();
    const userA2 = await userA2Promise;
    expect(userA2.acquired).toBe(true);
    expect(order).toEqual(["user-c"]);

    if (userA2.acquired) userA2.release();
    if (userC1.acquired) userC1.release();
    expect(gate.getStats()).toEqual({
      activeGlobal: 0,
      activeUsers: 0,
      queued: 0,
    });
  });

  it("sheds load with overloaded when the queue is full", async () => {
    const gate = new IngestConcurrencyGate({
      maxConcurrentGlobal: 1,
      maxConcurrentPerUser: 1,
      maxQueuedGlobal: 1,
    });

    const first = await gate.acquire("user-a");
    expect(first.acquired).toBe(true);

    const queuedPromise = gate.acquire("user-b");
    const overflow = await gate.acquire("user-c");
    expect(overflow).toEqual({ acquired: false, reason: "overloaded" });

    if (first.acquired) first.release();
    const queued = await queuedPromise;
    expect(queued.acquired).toBe(true);
    if (queued.acquired) queued.release();
  });

  it("removes aborted waiters from the queue without leaking slots", async () => {
    const gate = new IngestConcurrencyGate({
      maxConcurrentGlobal: 1,
      maxConcurrentPerUser: 1,
      maxQueuedGlobal: 2,
    });

    const first = await gate.acquire("user-a");
    expect(first.acquired).toBe(true);

    const controller = new AbortController();
    const abortedPromise = gate.acquire("user-b", controller.signal);
    expect(gate.getStats().queued).toBe(1);

    controller.abort();
    expect(await abortedPromise).toEqual({
      acquired: false,
      reason: "aborted",
    });
    expect(gate.getStats().queued).toBe(0);

    if (first.acquired) first.release();
    expect(gate.getStats()).toEqual({
      activeGlobal: 0,
      activeUsers: 0,
      queued: 0,
    });
  });
});
