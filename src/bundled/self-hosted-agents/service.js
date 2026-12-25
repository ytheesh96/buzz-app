// Shared buzz-host client service.
//
// Self-hosted Agents (`local.buzz-host`) is the only plugin that constructs a
// client. It provides a facade of that client as the Cordis service
// `buzzHostClient` and alone closes it when its own scope is disposed.
// Companion plugins (Orchestrator, Viewport) read the
// service through a deferred `ctx.inject(["buzzHostClient"], …)` so they stay
// loadable while Self-hosted Agents is disabled, and their contributions are
// removed when the service goes away.

import { agentListFromClient } from "./agent-list.js";
import { createPanelRows } from "./panel-rows.js";

export const CLIENT_SERVICE = "buzzHostClient";

/**
 * Members consumers may use. `close` is deliberately absent. `agents` is the
 * shared list of every machine's agents (agent-list.js); `panelRows` takes the
 * rows consumers add to an agent's tabs (panel-rows.js).
 */
export const CLIENT_FACADE_METHODS = Object.freeze([
  "agents",
  "panelRows",
  "call",
  "snapshot",
  "sessionFor",
  "machineFor",
  "urlForAgent",
  "resolveUrlsForAgent",
  "listMachines",
  "subscribe",
  "tryMachine",
  "reconnect",
  "watch",
  "pushes",
]);

function disabledError() {
  return new Error("Self-hosted Agents is disabled.");
}

/**
 * Wrap a client so consumers can use it but never close it. Returns the frozen
 * `service` facade and a private `close()` for the owning plugin only. After
 * close, calls and reconnects reject instead of reopening sockets.
 */
export function createClientService(client) {
  let closed = false;
  const call = (method, params, options) => {
    if (closed) return Promise.reject(disabledError());
    return client.call(method, params, options);
  };
  /** Server push watches still running, stopped with the service. */
  const watches = new Set();
  const watch = (options) => {
    if (closed || typeof client.watch !== "function") return () => {};
    const stop = client.watch(options);
    const end = () => {
      if (!watches.delete(end)) return;
      stop();
    };
    watches.add(end);
    return end;
  };
  const pushes = (options) =>
    !closed && typeof client.pushes === "function" && client.pushes(options);
  const list = agentListFromClient({
    call,
    ...(typeof client.watch === "function" ? { watch, pushes } : {}),
  });
  const service = Object.freeze({
    agents: Object.freeze({
      read: (options) => list.read(options),
      snapshot: () => list.snapshot(),
      loadedAt: () => list.loadedAt(),
      subscribe: (listener, options) => list.subscribe(listener, options),
    }),
    panelRows: createPanelRows(),
    call,
    snapshot: () => client.snapshot(),
    sessionFor: (machineId) => client.sessionFor(machineId),
    machineFor: (pubkeyOrId) => client.machineFor(pubkeyOrId),
    urlForAgent: (pubkey) => client.urlForAgent(pubkey),
    resolveUrlsForAgent(pubkey, wsPath) {
      if (closed) return Promise.reject(disabledError());
      return client.resolveUrlsForAgent(pubkey, wsPath);
    },
    listMachines: () => client.listMachines(),
    subscribe: (listener) => client.subscribe(listener),
    tryMachine(machine) {
      if (closed) return Promise.reject(disabledError());
      return client.tryMachine(machine);
    },
    reconnect(machineId) {
      if (closed) return Promise.reject(disabledError());
      return client.reconnect(machineId);
    },
    watch,
    pushes,
  });
  return {
    service,
    get closed() {
      return closed;
    },
    close() {
      if (closed) return;
      closed = true;
      for (const end of [...watches]) end();
      list.close();
      client.close();
    },
  };
}

/**
 * Run `callback(scope, client)` once the shared client service is available.
 * Register every contribution on `scope` (not the plugin's own ctx) so it is
 * removed when Self-hosted Agents is disabled. Never constructs a client.
 */
export function withBuzzHostClient(ctx, callback) {
  if (typeof ctx?.inject !== "function") return;
  ctx.inject([CLIENT_SERVICE], (scope) => {
    const client = scope?.[CLIENT_SERVICE];
    if (!client) return;
    callback(scope, client);
  });
}
