/**
 * Start a retrieval leg now and await it later (#340).
 *
 * `executeSearch()` awaited the vector leg (embed + Qdrant × reformulations) before it started the
 * FTS leg. FTS runs on a worker thread since #333, so hybrid latency was the SUM of the two legs
 * when it could be the max (football: 9.6 s + 11.0 s → 21.1 s). The leg starts as soon as its
 * inputs exist; `ms` is measured from its own start, so `ftsSearchMs` keeps its meaning.
 *
 * The returned promise is pre-handled: if the leg rejects while the caller is still awaiting the
 * other leg, that must not surface as a process-level `unhandledRejection`. Awaiting it still
 * rethrows.
 */
export function startLeg<T>(run: () => Promise<T>): Promise<{ value: T; ms: number }> {
  const t0 = Date.now();
  const leg = run().then((value) => ({ value, ms: Date.now() - t0 }));
  leg.catch(() => undefined);
  return leg;
}
