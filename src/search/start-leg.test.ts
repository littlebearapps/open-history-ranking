import { describe, it, expect } from "vitest";
import { startLeg } from "./start-leg.js";

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe("startLeg (#340)", () => {
  it("starts the leg immediately, so it overlaps work the caller awaits first", async () => {
    const order: string[] = [];
    const fts = deferred<string>();
    const vector = deferred<string>();

    const leg = startLeg(() => { order.push("fts-start"); return fts.promise; });
    order.push("vector-start");
    // FTS finishes while the caller is still awaiting the vector leg.
    fts.resolve("fts");
    setTimeout(() => vector.resolve("vec"), 20);
    await vector.promise;
    order.push("vector-done");
    const { value } = await leg;

    expect(order).toEqual(["fts-start", "vector-start", "vector-done"]);
    expect(value).toBe("fts");
  });

  it("measures ms from the leg's own start", async () => {
    const leg = startLeg(() => new Promise<number>((r) => setTimeout(() => r(1), 30)));
    await new Promise((r) => setTimeout(r, 60)); // caller busy elsewhere for longer
    const { ms } = await leg;
    expect(ms).toBeGreaterThanOrEqual(25);
    expect(ms).toBeLessThan(55);
  });

  it("a rejection while the caller awaits something else is not unhandled, and still rethrows", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    try {
      const leg = startLeg(() => Promise.reject(new Error("fts down")));
      await new Promise((r) => setTimeout(r, 20));
      await expect(leg).rejects.toThrow("fts down");
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
