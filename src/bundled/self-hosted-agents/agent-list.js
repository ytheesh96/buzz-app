// One list of every agent on every saved machine, shared by the plugins that
// read it (Orchestrator's delegation lines, Viewport's desktop previews and
// this plugin's agent-record sync), so they don't each call `list` on every
// machine. While someone subscribes with `everyMs` it reads again whenever
// buzz-host pushes an agent change, and polls (only while the window is
// visible; at most once a minute with server push) a machine that doesn't.

import { onVisibility, pageVisible, whileVisible } from "./visible.js";

const EMPTY = Object.freeze({ agents: Object.freeze([]), errors: [] });
/** How long a list counts as fresh for a subscriber that doesn't poll. */
const DEFAULT_MAX_AGE_MS = 60_000;
/** How soon a failed load is tried again while someone subscribes. */
const RETRY_MS = 10_000;
const LIST_TIMEOUT_MS = 30_000;

/**
 * `load()` resolves `{ agents, errors }` for every saved machine (the client's
 * `list` with `allMachines`). It may call `onPart({ agents, errors, pending })`
 * with what has answered so far (`pending`: the ids of the machines still
 * out), and `onLate()` when a machine it gave up on answers after all.
 */
export function createAgentList({
  load,
  timers = globalThis,
  clock = () => Date.now(),
  retryMs = RETRY_MS,
  // Server push (the client's `watch`): `watch({topics, refresh, fallbackMs})` → stop.
  watch,
}) {
  let result = null;
  let loadedAt = -Infinity;
  let loading = null; // { promise, since }
  let closed = false;
  const watchers = new Map(); // listener -> everyMs
  let stopPolling = null;
  let pollingEvery = Infinity;
  let retry = null;
  let stopWaiting = null; // set while a retry waits for the window to show

  const quiet = (promise) => void promise.catch(() => {});

  const publish = (next) => {
    result = next;
    for (const listener of [...watchers.keys()]) listener(result);
  };

  /** Shows what has answered; a machine still out keeps what it had. */
  function showPart({ agents, errors, pending }) {
    const out = new Set(pending);
    const shown = new Set(agents.map((a) => a.pubkey));
    publish({
      agents: [
        ...agents,
        ...(result?.agents ?? []).filter(
          (a) => out.has(a.machineId) && !shown.has(a.pubkey),
        ),
      ],
      errors: [
        ...errors,
        ...(result?.errors ?? []).filter((e) => out.has(e.machineId)),
      ],
    });
  }

  function start() {
    const since = clock();
    const promise = Promise.resolve()
      .then(() =>
        load({
          onPart: (part) => {
            if (!closed && loading?.promise === promise) showPart(part);
          },
          onLate: retryNow,
        }),
      )
      .then((next) => {
        if (closed) return next ?? EMPTY;
        loadedAt = since;
        publish(next ?? EMPTY);
        return result;
      })
      .catch((error) => {
        if (!closed && watchers.size) retryIn(retryMs);
        throw error;
      })
      .finally(() => {
        if (loading?.promise === promise) loading = null;
      });
    loading = { promise, since };
    return promise;
  }

  function retryIn(ms) {
    if (retry !== null || stopWaiting) return;
    retry = timers.setTimeout(() => {
      retry = null;
      // A hidden window waits to be shown before trying again.
      if (pageVisible()) return void retryNow();
      stopWaiting = onVisibility(() => {
        if (!pageVisible()) return;
        cancelRetry();
        retryNow();
      });
    }, ms);
  }

  function retryNow() {
    if (watchers.size && !closed) quiet(read({ maxAgeMs: 0 }));
  }

  function cancelRetry() {
    if (retry !== null) timers.clearTimeout(retry);
    retry = null;
    stopWaiting?.();
    stopWaiting = null;
  }

  /**
   * The list, loaded no earlier than `maxAgeMs` ago. Reads share a load in
   * flight when it started recently enough; `maxAgeMs: 0` waits for a load
   * that starts after the call.
   */
  function read({ maxAgeMs = 0 } = {}) {
    if (closed) return Promise.reject(new Error("The agent list is closed."));
    const oldest = clock() - maxAgeMs;
    if (result && maxAgeMs > 0 && loadedAt >= oldest)
      return Promise.resolve(result);
    if (!loading) return start();
    if (maxAgeMs > 0 && loading.since >= oldest) return loading.promise;
    // Started too early for this reader: load again once it settles.
    const previous = loading.promise;
    const again = () =>
      loading && loading.promise !== previous ? loading.promise : start();
    return previous.then(again, again);
  }

  function repoll() {
    const every = Math.min(Infinity, ...watchers.values());
    if (every === pollingEvery) return;
    stopPolling?.();
    stopPolling = null;
    pollingEvery = every;
    if (!Number.isFinite(every)) return;
    if (watch) {
      // Pushed: a change (or a resync after reconnecting) reads at once.
      stopPolling = watch({
        topics: ["agents"],
        refresh: () => quiet(read({ maxAgeMs: 0 })),
        fallbackMs: every,
      });
      return;
    }
    // A tick skips the load only when another reader loaded in its
    // second half, so a poll never lands on a list exactly `every` old.
    stopPolling = whileVisible(
      () => quiet(read({ maxAgeMs: every / 2 })),
      every,
      timers,
    );
  }

  return {
    read,
    /** The last list loaded, or null before the first. */
    snapshot: () => result,
    /** When that list was asked for. */
    loadedAt: () => loadedAt,
    /**
     * Calls `listener(list)` with the list it has (if any) and after each
     * load while subscribed, and loads now if the list is older than
     * `maxAgeMs`. With `everyMs`, reloads at least that often while the
     * window is visible; the list polls at the shortest `everyMs` of its
     * subscribers. Returns an unsubscribe function.
     */
    subscribe(
      listener,
      {
        everyMs = Infinity,
        maxAgeMs = Number.isFinite(everyMs) ? everyMs : DEFAULT_MAX_AGE_MS,
      } = {},
    ) {
      if (closed) return () => {};
      watchers.set(listener, everyMs);
      repoll();
      if (result) {
        const known = result;
        queueMicrotask(() => {
          if (watchers.has(listener) && result === known) listener(known);
        });
      }
      quiet(read({ maxAgeMs }));
      return () => {
        if (!watchers.delete(listener)) return;
        repoll();
        if (!watchers.size) cancelRetry();
      };
    },
    close() {
      closed = true;
      watchers.clear();
      repoll();
      cancelRetry();
    },
  };
}

/** A list that loads through `client.call("list", …, { allMachines })`. */
export function agentListFromClient(client, options = {}) {
  return createAgentList({
    ...(typeof client.watch === "function" ? { watch: client.watch } : {}),
    ...options,
    load: (parts) =>
      client.call(
        "list",
        {},
        { allMachines: true, timeoutMs: LIST_TIMEOUT_MS, ...parts },
      ),
  });
}

const fallbacks = new WeakMap();

/**
 * The shared list of a buzz-host client service (`client.agents`). A client
 * without one (as in tests) gets its own list, made once per client with
 * `options` (e.g. `timers`).
 */
export function agentListOf(client, options) {
  if (client?.agents) return client.agents;
  let list = fallbacks.get(client);
  if (!list) {
    list = agentListFromClient(client, options);
    fallbacks.set(client, list);
  }
  return list;
}
