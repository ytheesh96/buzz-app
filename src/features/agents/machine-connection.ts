import {
  type MachineRouteType,
  resolveMachineWebSocketCandidates,
} from "./iroh-tunnel";
import type { RemoteMachine } from "./remote-machines";

/**
 * The one client for a machine's buzz-host: JSON requests over a WebSocket,
 * on the machine's best route that answers (Iroh, then `wss`). Each machine
 * has one connection, shared by its status check, Files and the Self-hosted
 * Agents plugin. It carries only that machine's own token.
 */

const CONNECT_TIMEOUT_MS = 20_000;
const AUTH_TIMEOUT_MS = 15_000;
const CALL_TIMEOUT_MS = 120_000;
const QUIET_MS = 15_000;
const QUIET_ANSWER_MS = 5_000;
const CLOSED = "Connection to buzz-host closed";
/** A refused or unanswered connection: nothing to sign in to. */
export const NOT_ANSWERING_MESSAGE =
  "Nothing answered at this address. Is buzz-host running there?";

export const NO_ROUTE_MESSAGE =
  "No reachable WebSocket route configured for this machine yet.";

export type MachineTarget = Pick<
  RemoteMachine,
  "id" | "url" | "routes" | "token"
>;

/** Who this connection is on the machine, from `auth` and then `hello`. */
export type MachineSession = Readonly<
  { role: string } & Record<string, unknown>
>;

export type MachineConnectionState = Readonly<{
  status: "idle" | "connecting" | "connected" | "error";
  url: string;
  routeType: MachineRouteType | null;
  error: string;
  session: MachineSession | null;
}>;

export type MachineCallOptions = Readonly<{
  signal?: AbortSignal | undefined;
  timeoutMs?: number | undefined;
}>;

export type MachineConnection = Readonly<{
  call(
    method: string,
    params?: Record<string, unknown>,
    options?: MachineCallOptions,
  ): Promise<unknown>;
  open(): Promise<unknown>;
  /** Connects, or moves an open connection back to the machine's best route
   * if that one is reachable again. */
  openBestRoute(): Promise<void>;
  snapshot(): MachineConnectionState;
  close(): void;
}>;

/** An error buzz-host itself answered with; the connection works. */
export class MachineRpcError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MachineRpcError";
  }
}

function asError(reason: unknown): Error {
  return reason instanceof Error ? reason : new Error(String(reason));
}

function abortError(): Error {
  return new DOMException("Aborted", "AbortError");
}

function abortable<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError());
    if (signal.aborted) onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", onAbort);
    });
  });
}

type MachineSocket = {
  closed: boolean;
  /** When the machine last sent something. */
  heardAt: number;
  /** What `auth` answered, for a machine with a token. */
  auth: Record<string, unknown> | undefined;
  onClosed: (() => void) | undefined;
  call(
    method: string,
    params: Record<string, unknown>,
    options: MachineCallOptions,
  ): Promise<unknown>;
  close(): void;
  closeWhenIdle(): void;
};

/** Connects and signs in. */
function dial(
  url: string,
  token: string,
  signal: AbortSignal,
  connectTimeoutMs = CONNECT_TIMEOUT_MS,
): Promise<MachineSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const pending = new Map<
      number,
      { resolve(value: unknown): void; reject(error: Error): void }
    >();
    let nextId = 1;
    let opened = false;
    let ready = false;
    let draining = false;

    const shut = (error: Error) => {
      if (socket.closed) return;
      socket.closed = true;
      clearTimeout(connectTimer);
      signal.removeEventListener("abort", onAbort);
      for (const entry of [...pending.values()]) entry.reject(error);
      if (!ready) reject(error);
      try {
        ws.close();
      } catch {
        // Already unusable.
      }
      socket.onClosed?.();
    };

    const socket: MachineSocket = {
      closed: false,
      heardAt: Date.now(),
      auth: undefined,
      onClosed: undefined,
      call(method, params, { signal: caller, timeoutMs = CALL_TIMEOUT_MS }) {
        if (caller?.aborted) return Promise.reject(abortError());
        if (socket.closed) return Promise.reject(new Error(CLOSED));
        return new Promise((resolveCall, rejectCall) => {
          const id = nextId++;
          const done = () => {
            clearTimeout(timer);
            caller?.removeEventListener("abort", onCallerAbort);
            pending.delete(id);
            if (draining && !pending.size) socket.close();
          };
          const fail = (error: Error) => {
            rejectCall(error);
            done();
          };
          const onCallerAbort = () => fail(abortError());
          const timer = setTimeout(
            () => fail(new Error(`buzz-host did not answer ${method} in time`)),
            timeoutMs,
          );
          caller?.addEventListener("abort", onCallerAbort, { once: true });
          pending.set(id, {
            resolve: (value) => {
              resolveCall(value);
              done();
            },
            reject: fail,
          });
          try {
            ws.send(JSON.stringify({ id, method, params }));
          } catch (error) {
            fail(asError(error));
          }
        });
      },
      close: () => shut(new Error(CLOSED)),
      closeWhenIdle() {
        draining = true;
        if (!pending.size) socket.close();
      },
    };

    const onAbort = () => shut(new Error(CLOSED));
    signal.addEventListener("abort", onAbort, { once: true });
    const connectTimer = setTimeout(
      () => shut(new Error(NOT_ANSWERING_MESSAGE)),
      connectTimeoutMs,
    );

    ws.onmessage = (event) => {
      socket.heardAt = Date.now();
      let message: { id?: unknown; result?: unknown; error?: unknown };
      try {
        message = JSON.parse(String(event.data));
      } catch {
        return;
      }
      const entry =
        typeof message?.id === "number" ? pending.get(message.id) : undefined;
      if (!entry) return;
      if (message.error) entry.reject(new MachineRpcError(`${message.error}`));
      else entry.resolve(message.result);
    };
    // A refused connection may report only an error, so either ends it.
    ws.onerror = ws.onclose = () =>
      shut(new Error(opened ? CLOSED : NOT_ANSWERING_MESSAGE));
    ws.onopen = async () => {
      opened = true;
      clearTimeout(connectTimer);
      try {
        if (token)
          socket.auth = (await socket.call(
            "auth",
            { token },
            { timeoutMs: AUTH_TIMEOUT_MS },
          )) as Record<string, unknown>;
        if (socket.closed) return;
        ready = true;
        resolve(socket);
      } catch (error) {
        shut(asError(error));
      }
    };
  });
}

const IDLE: MachineConnectionState = Object.freeze({
  status: "idle",
  url: "",
  routeType: null,
  error: "",
  session: null,
});

export type ConnectMachineOptions = Readonly<{
  /** How long to wait for the socket to open, per route. */
  connectTimeoutMs?: number | undefined;
}>;

/**
 * A connection to a machine that isn't shared, for signing in to one that
 * isn't saved yet. The caller closes it.
 */
export function connectMachine(
  machine: MachineTarget,
  onState?: () => void,
  { connectTimeoutMs }: ConnectMachineOptions = {},
): MachineConnection {
  const token = machine.token.trim();
  const ended = new AbortController();
  let state = IDLE;
  let socket: MachineSocket | undefined;
  let opening: Promise<MachineSocket> | undefined;

  const set = (patch: Partial<MachineConnectionState>) => {
    if (ended.signal.aborted) return;
    state = Object.freeze({ ...state, ...patch });
    onState?.();
  };

  const live = () => (socket?.closed === false ? socket : undefined);

  const adopt = (
    next: MachineSocket,
    route: { url: string; routeType: MachineRouteType },
  ) => {
    const previous = live();
    socket = next;
    next.onClosed = () => {
      if (socket !== next) return;
      socket = undefined;
      set({ status: "idle" });
    };
    const { auth } = next;
    set({
      status: "connected",
      url: route.url,
      routeType: route.routeType,
      error: "",
      ...(auth
        ? {
            session: {
              role: String(auth.role || "guest"),
              label: auth.label ?? null,
              ownerPubkey: auth.ownerPubkey ?? null,
              limits: auth.limits ?? null,
            },
          }
        : {}),
    });
    // Requests already on the old route finish there.
    previous?.closeWhenIdle();
    return next;
  };

  const connect = async () => {
    const routes = await resolveMachineWebSocketCandidates(machine);
    let failure = new Error(NO_ROUTE_MESSAGE);
    for (const route of routes) {
      if (ended.signal.aborted) break;
      set({ ...route, status: "connecting", error: "" });
      try {
        return adopt(
          await dial(route.url, token, ended.signal, connectTimeoutMs),
          route,
        );
      } catch (error) {
        failure = asError(error);
      }
    }
    if (ended.signal.aborted) throw new Error(CLOSED);
    set({ status: "error", error: failure.message, session: null });
    throw failure;
  };

  // A connection can die without closing (the laptop slept, the network
  // changed). One that has been quiet has to answer before it is used again,
  // or a new one takes over. Requests still waiting on it keep waiting.
  const reuse = async (quiet: MachineSocket) => {
    const answered = await quiet
      .call("hello", {}, { timeoutMs: QUIET_ANSWER_MS })
      .then(
        () => true,
        (error) => error instanceof MachineRpcError,
      );
    if (answered) return quiet;
    if (socket === quiet) socket = undefined;
    quiet.closeWhenIdle();
    return connect();
  };

  const open = (): Promise<MachineSocket> => {
    const current = live();
    if (current && Date.now() - current.heardAt < QUIET_MS)
      return Promise.resolve(current);
    if (ended.signal.aborted) return Promise.reject(new Error(CLOSED));
    opening ??= (current ? reuse(current) : connect()).finally(() => {
      opening = undefined;
    });
    return opening;
  };

  return {
    open,
    async call(method, params = {}, options = {}) {
      const { signal } = options;
      if (signal?.aborted) throw abortError();
      const on = await abortable(open(), signal);
      const result = await on.call(method, params, options);
      if (method === "hello" && result && typeof result === "object") {
        const hello = result as Record<string, unknown>;
        set({
          session: {
            role: String(hello.role || "admin"),
            label: hello.label ?? null,
            ownerPubkey: hello.ownerPubkey ?? null,
            limits: hello.limits ?? null,
            platform: hello.platform ?? null,
            capabilities: hello.capabilities ?? null,
            publicGuestUrl: hello.publicGuestUrl ?? null,
          },
        });
      }
      return result;
    },
    async openBestRoute() {
      const before = live();
      if ((await open()) !== before) return;
      const [best] = await resolveMachineWebSocketCandidates(machine);
      if (!best || best.routeType === state.routeType) return;
      try {
        const better = await dial(
          best.url,
          token,
          ended.signal,
          connectTimeoutMs,
        );
        if (ended.signal.aborted) better.close();
        else adopt(better, best);
      } catch {
        // Not reachable yet; the route in use still works.
      }
    },
    snapshot: () => state,
    close() {
      ended.abort();
      socket?.close();
      socket = undefined;
    },
  };
}

// ----- One shared connection per machine -----

const shared = new Map<
  string,
  { key: string; connection: MachineConnection }
>();
const listeners = new Set<(machineId: string) => void>();

/** Changes when the machine has to be reached differently. */
function connectionKey(machine: MachineTarget): string {
  let wss = "";
  let iroh = "";
  for (const route of machine.routes) {
    if (route.type === "wss") wss ||= route.url;
    else iroh ||= route.endpointAddr ?? "";
  }
  return [wss || machine.url, iroh, machine.token.trim()].join("\0");
}

/** The machine's shared connection; it connects with the first request. */
export function machineConnection(machine: MachineTarget): MachineConnection {
  const { id } = machine;
  const key = connectionKey(machine);
  const existing = shared.get(id);
  if (existing?.key === key) return existing.connection;
  existing?.connection.close();
  const connection = connectMachine(machine, () => {
    for (const listener of [...listeners]) listener(id);
  });
  shared.set(id, { key, connection });
  return connection;
}

export function machineConnectionState(
  machineId: string,
): MachineConnectionState | undefined {
  return shared.get(machineId)?.connection.snapshot();
}

export function subscribeMachineConnections(
  listener: (machineId: string) => void,
): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Closes one machine's connection, or every one. */
export function closeMachineConnections(machineId?: string): void {
  for (const [id, { connection }] of [...shared]) {
    if (machineId !== undefined && id !== machineId) continue;
    shared.delete(id);
    connection.close();
  }
}

/** Closes connections to machines no longer saved, or now reached differently. */
export function pruneMachineConnections(
  machines: readonly MachineTarget[],
): void {
  for (const [id, { key }] of [...shared]) {
    const machine = machines.find((saved) => saved.id === id);
    if (!machine || connectionKey(machine) !== key) closeMachineConnections(id);
  }
}
