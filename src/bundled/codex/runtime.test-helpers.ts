// Shared fixtures for the Codex runtime test files. Importing this
// module also installs the afterEach hook every runtime test file
// relies on.
import { huddleDescription } from "../../features/huddle/lifecycle";
import type { AgentExecution } from "../../features/agents/execution";
import { apply } from "./index";
import { afterEach, expect, vi } from "vitest";
import { pubkeyOf } from "../../features/agents/membership";
import { ownerReads } from "../../features/agents/reads";
import { localStore, type AgentStore } from "../../features/agents/state";
import type {
  Agent,
  AgentHandle,
  AgentSessions,
  AgentVoiceSeat,
  Delivery,
} from "../../features/agents/service";
import type { AgentProtection } from "../../features/agent-protection/service";
import type { RelayData } from "../../features/relay/service";
import type { EventData } from "../../features/relay/events";
import type { Profile } from "../../features/relay/contracts";
import type { eventDto } from "../../features/relay/events";
import { keypair } from "../../features/relay/testing";
import type {
  McpHandler,
  HostProcessOptions,
} from "../../features/host/service";
import { CodexRuntime } from "./runtime";
import { config } from "./config";
import type { AddedTool } from "../../buzz-mcp/session-tools";
import { wake } from "../../features/agent-harness/wakes";
import type { Wire } from "./rpc";
import type { ProviderConfig } from "./gateway";
import { env } from "./runtime.test-mocks";

export const ownerKey = keypair();
export const owner = ownerKey.pubkey;
export const pubkey = "b".repeat(64);
/** A 1x1 two-colour GIF without metadata, so attaching it uploads it unchanged. */
export const GIF =
  "GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;";
export const root = "c".repeat(64);
export const scope = `https://relay.test:${owner}`;
export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
export const runtimes: CodexRuntime[] = [];
/** More servers `config/read` lists beside `company.tools`. */
export const ownServers: Record<string, unknown> = {};
afterEach(() => {
  for (const name of Object.keys(ownServers)) delete ownServers[name];
  env.own.clear();
  env.unknown.clear();
  for (const runtime of runtimes) runtime.dispose();
  runtimes.length = 0;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** External app-server protocol fixture: turns complete only when released by
 * the test. The runtime owns routing, steering, cleanup and publication. */
export function fixture(
  remainingTerminals: unknown[] = [],
  termination?: Promise<void>,
  plugin = false,
  configured: {
    model?: string;
    model_reasoning_effort?: string;
    model_reasoning_summary?: string;
    features?: { hooks?: boolean; codex_hooks?: boolean };
  } & ProviderConfig = {},
  repositories?: (scope: string | undefined) => string,
  hooks?: ConstructorParameters<typeof CodexRuntime>[7],
  execution?: ConstructorParameters<typeof CodexRuntime>[8],
  persisted?: AgentStore,
  inspect?: ConstructorParameters<typeof CodexRuntime>[10],
  security?: {
    host: ConstructorParameters<typeof CodexRuntime>[12];
    handle: ConstructorParameters<typeof CodexRuntime>[13];
  },
  resolveDirectory?: ConstructorParameters<typeof CodexRuntime>[14],
  routes?: ConstructorParameters<typeof CodexRuntime>[16],
) {
  let terminals = remainingTerminals;
  /** What `thread/unsubscribe` reports. */
  const release = { status: "unsubscribed" };
  let options: HostProcessOptions | undefined;
  let thread = 0;
  const sent: Wire[] = [];
  const modelIds: [string, string] = ["test-model", "deep-model"];
  const voiceCatalog = { v3: ["cove", "maple"] as string[] | undefined };
  /** Methods the server answers with a JSON-RPC error instead of a result. */
  const failing = new Set<string>();
  const failures = new Map<string, string>();
  /** Why each of a thread's MCP servers fails to start; the rest start. */
  const mcpStartup = new Map<string, string>();
  /** Interrupted turns whose completion the test sends separately. */
  const delayedInterruptCompletions = new Set<string>();
  /** Methods the server answers only once their promise settles. */
  const held = new Map<string, Promise<void>>();
  const toolCalls = new Map<
    number | string,
    { threadId: string | undefined; turnId: string; callId: string }
  >();
  const exits = deferred<number | null>();
  const storage = new Map<string, string>();
  const process = {
    write: async (data: string) => {
      const request: Wire = JSON.parse(data);
      sent.push(request);
      if (request.id != null && !request.method) {
        const call = toolCalls.get(request.id);
        if (call)
          emit({
            method: "item/completed",
            params: {
              threadId: call.threadId,
              turnId: call.turnId,
              item: {
                type: "dynamicToolCall",
                id: call.callId,
                success: (request.result as { success?: boolean })?.success,
              },
            },
          });
        return;
      }
      if (request.id == null) return;
      await held.get(request.method ?? "");
      if (
        request.method &&
        (failing.has(request.method) || failures.has(request.method))
      ) {
        emit({
          id: request.id,
          error: {
            message: failures.get(request.method) ?? `${request.method} failed`,
          },
        });
        return;
      }
      const params = request.params as Record<string, unknown>;
      let result: unknown = {};
      if (request.method === "initialize")
        result = { userAgent: "fixture buzz-protection-v2" };
      if (request.method === "thread/realtime/listVoices")
        result = { voices: voiceCatalog };
      if (request.method === "model/list")
        result = {
          data: [
            {
              model: modelIds[0],
              displayName: "Test Model",
              isDefault: true,
              defaultReasoningEffort: "medium",
              supportedReasoningEfforts: ["low", "medium", "high"].map(
                (reasoningEffort) => ({ reasoningEffort, description: "" }),
              ),
            },
            {
              model: modelIds[1],
              displayName: "",
              isDefault: false,
              defaultReasoningEffort: "high",
              supportedReasoningEfforts: ["high", "xhigh"].map(
                (reasoningEffort) => ({ reasoningEffort, description: "" }),
              ),
            },
          ],
          nextCursor: null,
        };
      if (request.method === "hooks/list")
        result = {
          data: [
            {
              hooks: [
                {
                  key: "dispatcher",
                  currentHash: "fixed",
                  source: "sessionFlags",
                },
              ],
            },
          ],
        };
      if (request.method === "config/read")
        result = {
          config: {
            ...configured,
            mcp_servers: {
              "company.tools": {
                command: "secret-tool",
                enabled: true,
                url: null,
              },
              ...ownServers,
            },
          },
        };
      if (request.method === "thread/start")
        result = { thread: { id: `thread-${++thread}`, cwd: params.cwd } };
      if (request.method === "thread/resume")
        result = { thread: { id: params.threadId, cwd: params.cwd } };
      // Ids follow `complete`'s index, so a refused start still takes one.
      if (request.method === "turn/start")
        result = { turn: { id: `turn-${starts().indexOf(request) + 1}` } };
      if (request.method === "thread/unsubscribe") result = { ...release };
      if (
        request.method === "turn/interrupt" &&
        !delayedInterruptCompletions.has(String(params.turnId))
      )
        emit({
          method: "turn/completed",
          params: {
            threadId: params.threadId,
            turn: { id: params.turnId, status: "interrupted" },
          },
        });
      if (request.method === "thread/backgroundTerminals/list")
        result = { data: terminals, nextCursor: null };
      if (
        request.method === "thread/backgroundTerminals/terminate" &&
        termination
      ) {
        await termination;
        terminals = [];
      }
      emit({ id: request.id, result });
      // As Codex does, once a thread is up: how each of its servers started.
      if (
        request.method === "thread/start" ||
        request.method === "thread/resume"
      ) {
        const { thread: started } = result as { thread: { id: string } };
        const config = params.config as
          | { mcp_servers?: Record<string, unknown> }
          | undefined;
        // In the background, after the answer.
        await new Promise((resolve) => setTimeout(resolve, 20));
        for (const name of Object.keys(config?.mcp_servers ?? {}))
          emit({
            method: "mcpServer/startupStatus/updated",
            params: {
              threadId: started.id,
              name,
              status: mcpStartup.has(name) ? "failed" : "ready",
              error: mcpStartup.get(name) ?? null,
            },
          });
      }
    },
    end: vi.fn(async () => {
      closed = true;
      exits.resolve(0);
    }),
    kill: vi.fn(async () => {
      exits.resolve(null);
    }),
    exited: exits.promise,
  };
  let closed = false;
  let appServerSpawns = 0;
  const fileReads: { cwd?: string; path: string }[] = [];
  const adopted: string[] = [];
  /** Buzz's Codex home, as its launcher answers. */
  const launcher = {
    home: vi.fn(async () => {
      if (home.failing) throw new Error("No home");
      return "/home/test/Buzz/codex-home";
    }),
    adopt: vi.fn(async (threadId: string) => {
      adopted.push(threadId);
    }),
    resolveWorkspace: vi.fn(async () => "/home/test/.buzz"),
    readFile: vi.fn(async (path: string, cwd?: string) => {
      fileReads.push({ ...(cwd ? { cwd } : {}), path });
      const text = path === "attachment.gif" ? GIF : "FILE CONTENT";
      return Uint8Array.from(text, (char) => char.charCodeAt(0));
    }),
  };
  /** Whether Buzz's Codex home can be found. */
  const home = { failing: false };
  const spawn = vi.fn(async (_id: string, value?: HostProcessOptions) => {
    const appServer = _id === "app-server";
    if (plugin && appServer && appServerSpawns++ === 0) {
      const catalogExit = deferred<number | null>();
      return {
        write: async (data: string) => {
          const request: Wire = JSON.parse(data);
          if (request.id == null) return;
          const result =
            request.method === "account/read"
              ? { account: { type: "chatgpt" } }
              : request.method === "model/list"
                ? { data: [], nextCursor: null }
                : {};
          value?.onStdout?.(`${JSON.stringify({ id: request.id, result })}\n`);
        },
        end: async () => catalogExit.resolve(0),
        kill: async () => catalogExit.resolve(null),
        exited: catalogExit.promise,
      };
    }
    if (_id === "read-protected") {
      fileReads.push({
        ...(value?.cwd ? { cwd: value.cwd } : {}),
        path: value?.args?.[0] ?? "",
      });
      value?.onStdout?.(
        btoa(value?.args?.[0] === "attachment.gif" ? GIF : "FILE CONTENT"),
      );
      return { ...process, exited: Promise.resolve(0) };
    }
    // The plugin's setup checks find Buzz's copy installed and signed in.
    const step = value?.args?.join(" ");
    if (step === "--version" || step === "login status") {
      value?.onStdout?.("codex-cli 0.162.1\n");
      return { ...process, exited: Promise.resolve(0) };
    }
    options = value;
    return process;
  });
  const emit = (value: Wire) =>
    options?.onStdout?.(`${JSON.stringify(value)}\n`);
  const emitBatch = (values: Wire[]) =>
    options?.onStdout?.(
      values.map((value) => `${JSON.stringify(value)}\n`).join(""),
    );
  const publish = vi.fn(async (event: unknown) => ({
    ...(event as object),
    id: "d".repeat(64),
  }));
  const read = vi.fn(async () => [] as EventData[]);
  const memories: { slug: string; body: string; createdAt: number }[] = [];
  const memoryRead = vi.fn(async () => ({ entries: memories, partial: false }));
  const memoryView = {
    refresh: vi.fn(async () => {}),
    snapshot: () => ({
      status: "ready",
      listing: { entries: memories, partial: false },
    }),
    dispose: vi.fn(),
  };
  const memoryOpen = vi.fn(() => memoryView);
  // The owner's view, with no channel an own Solo chat unless a test does so.
  const soloChannels = new Set<string>();
  const huddleChannels = new Set<string>();
  const hiddenChannels = new Set<string>();
  const relayListeners = new Set<() => void>();
  let lastActivityAt = 0;
  const channelView = () => {
    const listeners = new Set<() => void>();
    let discoveryRevision = 0;
    const summary = () => ({
      id: "channel",
      name: "test",
      ...(lastActivityAt > 0 && { lastActivityAt }),
      ...(huddleChannels.has("channel")
        ? {
            description: huddleDescription(
              "00000000-0000-0000-0000-000000000001",
            ),
          }
        : {}),
      channelType: soloChannels.has("channel") ? "solo" : "stream",
    });
    return {
      notify: (discoveryChanged = false) => {
        if (discoveryChanged) discoveryRevision++;
        for (const listener of listeners) listener();
      },
      queries: {
        discoveryRevision: () => discoveryRevision,
        subscribeList: (listener: () => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        list: () => ({
          status: "ready",
          channels: hiddenChannels.has("channel") ? [] : [summary()],
        }),
      },
    };
  };
  let channels = channelView();
  const snapshot = {
    status: "ready",
    scope: scope as string | undefined,
    viewer: owner,
    session: {
      workflowAuthority: undefined as string | undefined,
      names: { resolve: () => "Owner" },
      profiles: {
        ensure: vi.fn(async () => {}),
        snapshot: vi.fn(() => new Map<string, Profile>()),
        event: vi.fn(
          (_key: string): ReturnType<typeof eventDto> | undefined => undefined,
        ),
      },
      read,
      agentMemories: { open: memoryOpen, read: memoryRead },
      channels: channels.queries,
      channelWrites: { startingCanvas: () => undefined },
      canvas: {
        available: false,
        read: vi.fn(
          async (): Promise<{
            pubkey: string;
            kind: number;
            created_at: number;
            tags: string[][];
            content: string;
          } | null> => null,
        ),
      },
    },
  };
  const relay = {
    snapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      relayListeners.add(listener);
      return () => relayListeners.delete(listener);
    },
  } as unknown as RelayData;
  const local = {
    get length() {
      return storage.size;
    },
    key: (index: number) => [...storage.keys()][index] ?? null,
    removeItem: (key: string) => {
      storage.delete(key);
    },
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storage.set(key, value);
    },
  } as Storage;
  const store = localStore(local);
  // The host's copy of `core` memory, which needs no relay read.
  const core = vi.fn(
    async (
      _key: string,
      _signal?: AbortSignal,
    ): Promise<string | null | undefined> =>
      memories.find((memory) => memory.slug === "core")?.body ?? null,
  );
  /** The tools plugins add, as the runtime reads them at each use. */
  const added: AddedTool[] = [];
  const runtime = new CodexRuntime(
    spawn,
    (key) => ownerReads(relay, pubkeyOf(key)),
    core,
    persisted ?? store,
    config,
    () => added,
    repositories,
    hooks,
    execution,
    undefined,
    inspect ??
      (execution ? async () => ({ provider: "test/guest" }) : undefined),
    undefined,
    security?.host,
    security?.handle,
    resolveDirectory,
    undefined,
    routes,
    launcher,
  );
  runtimes.push(runtime);
  const events: EventData[] = [];
  const query = vi.fn(async (filters: readonly Record<string, unknown>[]) =>
    events.filter((event) =>
      filters.some((filter) =>
        Object.entries(filter).every(([key, value]) => {
          if (key === "ids") return (value as string[]).includes(event.id);
          if (key === "kinds") return (value as number[]).includes(event.kind);
          if (key.startsWith("#"))
            return event.tags.some(
              ([name, item]) =>
                name === key.slice(1) &&
                (value as string[]).includes(item ?? ""),
            );
          return true;
        }),
      ),
    ),
  );
  const remember = vi.fn(async (slug: string, body: string, after: number) => {
    const index = memories.findIndex((memory) => memory.slug === slug);
    if (index >= 0) memories.splice(index, 1);
    memories.push({ slug, body, createdAt: after + 1 });
  });
  const upload = vi.fn(async (_data: string, mime: string) => ({
    url: "https://files.test/file",
    sha256: "e".repeat(64),
    size: 12,
    type: mime,
  }));
  const workingUntil = vi.fn<Delivery["workingUntil"]>();
  const media = vi.fn(async () => ({
    path: "/cache/shot.png",
    type: "image/png",
    size: 6,
    data: btoa("\x89PNG\r\n"),
  }));
  /** The owner's attention switch, and the objects the host holds. */
  const attention = { on: false };
  const objects = new Map<string, Record<string, unknown>>();
  const attentionWrite = vi.fn(async (slug: string) => ({
    result: "found",
    object: objects.get(slug) ?? null,
    expected_state: "object-v1:written",
  }));
  const agent = {
    key: pubkey,
    pubkey,
    owner,
    name: "Codex",
    publish,
    query,
    upload,
    media,
    remember,
    attention: {
      enabled: () => attention.on,
      classifier: () => "unavailable" as const,
      show: vi.fn(async (slug: string) => {
        const object = objects.get(slug) ?? null;
        return {
          result: object ? "found" : "not-found",
          object,
          expected_state: "object-v1:test",
        };
      }),
      interests: vi.fn(() =>
        [...objects.keys()].filter((slug) => slug.startsWith("interest/")),
      ),
      watches: vi.fn(() => []),
      write: attentionWrite,
    },
  };
  runtime.sync([{ key: pubkey, pubkey } as Agent]);
  let id = 0;
  const delivery = (content: string, threadRoot = root): Delivery => {
    const result: Delivery = {
      trigger: {
        type: "mention",
        event: {
          id: (++id).toString(16).padStart(64, "0"),
          pubkey: owner,
          kind: 9,
          content,
          created_at: 10,
          tags: [
            ["h", "channel"],
            ["e", threadRoot, "", "reply"],
          ],
        } as Extract<Delivery["trigger"], { type: "mention" }>["event"],
      },
      channelId: "channel",
      agent: agent as unknown as Delivery["agent"],
      config: {
        workspace: "/tmp/codex-test",
        model: "test-model",
        effort: "low",
        instructions: "TEST_INSTRUCTIONS",
      },
      signal: new AbortController().signal,
      workingUntil,
      current: () => true,
    };
    if ("event" in result.trigger)
      events.push(result.trigger.event as EventData);
    return result;
  };
  /** Agents' running agents, whichever community is selected. */
  const running = [{ ...agent, type: "buzz.codex/codex" }];
  const listeners: (() => void)[] = [];
  let runPlugin: (delivery: Delivery) => Promise<void> = (delivery) =>
    runtime.run(delivery);
  let pluginDispose = () => {};
  let voicePlugin: ((seat: AgentVoiceSeat) => Promise<unknown>) | undefined;
  let pluginSessions: AgentSessions | undefined;
  if (plugin) {
    vi.stubGlobal("localStorage", local);
    vi.stubGlobal("navigator", { platform: "MacIntel" });
    apply({
      agentProtection: { registerModels: vi.fn() },
      host: { spawn },
      agents: {
        executionBinding: () => undefined,
        inspectExecution: async () => undefined,
        execution: async () => undefined,
        snapshot: () => ({ status: "ready", agents: [], running }),
        relay: () => relay,
        core,
        tools: () => added,
        subscribe: (listener: () => void) => {
          listeners.push(listener);
          return () => {};
        },
        register: (type: {
          run: typeof runPlugin;
          voice: typeof voicePlugin;
          sessions: AgentSessions;
        }) => {
          runPlugin = type.run;
          voicePlugin = type.voice;
          pluginSessions = type.sessions;
        },
      },
      effect: (effect: () => () => void) => {
        pluginDispose = effect();
      },
    } as unknown as Parameters<typeof apply>[0]);
  }
  const starts = () => sent.filter((wire) => wire.method === "turn/start");
  const interrupt = () => {
    const index = starts().length - 1;
    const params = starts()[index]?.params as { threadId: string };
    emit({
      method: "turn/completed",
      params: {
        threadId: params.threadId,
        turn: { id: `turn-${index + 1}`, status: "interrupted" },
      },
    });
  };
  let toolId = 0;
  const tool = async (
    name: string,
    args: unknown,
    index = starts().length - 1,
    overrides = {},
    answerAfter?: Promise<unknown>,
  ) => {
    const threadId = (
      starts()[index]?.params as { threadId: string } | undefined
    )?.threadId;
    const id = `tool-${++toolId}`;
    toolCalls.set(id, { threadId, turnId: `turn-${index + 1}`, callId: id });
    emit({
      id,
      method: "item/tool/call",
      params: {
        threadId,
        turnId: `turn-${index + 1}`,
        namespace: "buzz",
        callId: id,
        tool: name,
        arguments: args,
        ...overrides,
      },
    });
    if (answerAfter) await answerAfter;
    await vi.waitFor(
      () =>
        expect(sent.some((wire) => wire.id === id && !wire.method)).toBe(true),
      { interval: vi.isFakeTimers() ? 50 : 1 },
    );
    return sent.find((wire) => wire.id === id && !wire.method);
  };
  const complete = async (index = starts().length - 1, text = "DONE") => {
    if (!closed && text)
      await tool("send", { audience: "everyone", text, final: true }, index);
    const params = starts()[index]?.params as { threadId: string };
    emit({
      method: "item/completed",
      params: {
        threadId: params.threadId,
        item: { type: "agentMessage", text, phase: "final_answer" },
      },
    });
    emit({
      method: "turn/completed",
      params: {
        threadId: params.threadId,
        turn: { id: `turn-${index + 1}`, status: "completed" },
      },
    });
  };
  /** Hands over a watch or timer as the agent runner does: a standalone turn
   * in its Interest's lane, which the runner holds. */
  const wakeTurn = (delivery: Delivery) => {
    const { trigger } = delivery;
    if (
      trigger.type === "mention" ||
      trigger.type === "plugin" ||
      trigger.type === "attention"
    )
      throw new Error("Expected a wake");
    delivery.workingUntil(
      wake(
        delivery.agent,
        trigger,
        delivery.current,
        (key, prompt) =>
          runtime.runOnce({ delivery, key, signal: delivery.signal, prompt }),
        "Codex",
      ),
    );
  };
  return {
    runtime,
    added,
    wake: wakeTurn,
    tool,
    attention,
    objects,
    attentionWrite,
    events,
    query,
    fileReads,
    memoryOpen,
    memoryRead,
    core,
    memoryView,
    remember,
    upload,
    running,
    media,
    runPlugin: (delivery: Delivery) => runPlugin(delivery),
    notify: () =>
      listeners.forEach((listener) => {
        listener();
      }),
    pluginDispose: () => pluginDispose(),
    voicePlugin: (seat: AgentVoiceSeat) => {
      if (!voicePlugin) throw new Error("Voice hook was not registered");
      return voicePlugin(seat);
    },
    spawn,
    home,
    adopted,
    launcher,
    process,
    sent,
    modelIds,
    voiceCatalog,
    failing,
    failures,
    mcpStartup,
    delayedInterruptCompletions,
    held,
    emit,
    emitBatch,
    publish,
    read,
    storage,
    delivery,
    workingUntil,
    starts,
    complete,
    interrupt,
    snapshot,
    pluginSessions,
    hiddenChannels,
    notifyChannels: () => channels.notify(true),
    recordChannelActivity: () => {
      lastActivityAt++;
      channels.notify();
    },
    replaceChannelSession: () => {
      const previous = channels;
      channels = channelView();
      snapshot.session = { ...snapshot.session, channels: channels.queries };
      for (const listener of relayListeners) listener();
      return previous.notify;
    },
    soloChannels,
    huddleChannels,
    exits,
    store,
    release,
  };
}
/** A second agent on the same runtime, with its own identity and publisher. */
export function second(f: ReturnType<typeof fixture>) {
  const other = "9".repeat(64);
  const base = f.delivery("unused").agent;
  const agent = {
    ...base,
    key: other,
    pubkey: other,
    name: "Other",
    publish: vi.fn(async (event: unknown) => ({
      ...(event as object),
      id: "8".repeat(64),
    })),
  } as unknown as Delivery["agent"];
  f.runtime.sync([
    { key: pubkey, pubkey } as Agent,
    { key: other, pubkey: other } as Agent,
  ]);
  return {
    agent,
    delivery: (content: string) => ({
      ...f.delivery(content, "7".repeat(64)),
      agent,
    }),
  };
}
export const servers = (f: ReturnType<typeof fixture>) =>
  f.spawn.mock.calls.filter(([id]) => id === "app-server");

export function protectedPreview(
  resolveDirectory?: ConstructorParameters<typeof CodexRuntime>[14],
) {
  const engine = () => {
    const next = fixture();
    next.modelIds.splice(0, 2, "protected-model", "protected-deep");
    return next;
  };
  let worker = engine();
  let handle: AgentHandle | undefined;
  let security: McpHandler | undefined;
  const assertAvailable = vi.fn(() => {});
  const protection = (key: string): AgentProtection => ({
    key,
    stateKey: key,
    assertAvailable,
    check: async () => {},
    checkEvidence: async (_action, evidence) => {
      for await (const _part of evidence.read()) {
      }
    },
    processProtection: { readOnlyPaths: [], hiddenPaths: [] },
    spawn: (options) => worker.spawn("app-server", options),
  });
  const f = fixture(
    [],
    undefined,
    false,
    {},
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    {
      host: {
        serveMcp: async (handler: McpHandler) => {
          security = handler;
          const closed = deferred<void>();
          return {
            url: "http://127.0.0.1:1/mcp",
            headers: [{ name: "Authorization", value: "Bearer fixture" }],
            closed: closed.promise,
            close: async () => closed.resolve(),
          };
        },
      },
      handle: (key) => (key === pubkey ? handle : undefined),
    },
    resolveDirectory,
  );
  const original = {
    ...f.delivery("unused").agent,
    protection: protection("generation-1"),
  };
  handle = original;
  const agent = {
    key: pubkey,
    pubkey,
    config: { workspace: "/tmp/codex-test", model: "protected-model" },
    protection: { provider: "security", policy: {} },
  } as Agent;
  return {
    ...f,
    agent,
    assertAvailable,
    get worker() {
      return worker;
    },
    get handle() {
      return handle;
    },
    /** Asks as protected Codex does, from its native security bridge. */
    security(message: unknown) {
      if (!security) throw new Error("Missing native security bridge");
      return security(message);
    },
    bind(next: AgentHandle | undefined) {
      handle = next;
    },
    replace(key = "generation-2") {
      worker = engine();
      worker.modelIds.splice(0, 2, "replacement-model", "replacement-deep");
      handle = { ...original, protection: protection(key) };
    },
  };
}

/** The provider's refusal of every request on a thread holding a voice clip. */
export const AUDIO_REFUSED = `{
  "error": {
    "message": "Audio input is not available.",
    "type": "invalid_request_error",
    "param": "input",
    "code": null
  }
}`;
export const FRESH_SESSION = "Your next mention starts a fresh Codex session.";

/** Ends the latest turn as failed, with Codex's error class. */
export const failTurn = (
  f: ReturnType<typeof fixture>,
  message: string,
  codexErrorInfo: unknown,
) => {
  const index = f.starts().length - 1;
  const params = f.starts()[index]?.params as { threadId: string };
  f.emit({
    method: "turn/completed",
    params: {
      threadId: params.threadId,
      turn: {
        id: `turn-${index + 1}`,
        status: "failed",
        error: { message, codexErrorInfo, additionalDetails: null },
      },
    },
  });
};
/** A plugin's wake; its id is its own, which nothing may publish. */
export const WAKE_ID = "8".repeat(64);
export const pluginWake = (
  f: ReturnType<typeof fixture>,
  threadRoot?: string,
  ignored?: () => void,
): Delivery => ({
  ...f.delivery("unused"),
  trigger: {
    type: "plugin",
    plugin: "github",
    channel: "channel",
    ...(threadRoot ? { root: threadRoot } : {}),
    text: "CI failed: lint",
    id: WAKE_ID,
    at: 10_500,
  },
  ...(ignored ? { ignored } : {}),
});
/** The threads whose start prompt is saved, oldest first, and their parts. */
export const savedPrompts = (storage: Map<string, string>) => {
  const value = [...storage].find(([key]) =>
    key.startsWith("buzz.session-prompts.v1:codex:"),
  )?.[1];
  const { texts = [], sessions = [] } = JSON.parse(value ?? "{}") as {
    texts?: string[];
    sessions?: [string, [string, number][]][];
  };
  return sessions.map(([id, parts]) => [
    id,
    parts.map(([label, text]) => [label, texts[text]]),
  ]);
};

/** Labels the fixture's channel a Solo chat; deleting it converts the chat. */
export function asSoloChat(f: ReturnType<typeof fixture>) {
  f.soloChannels.add("channel");
  return f.soloChannels;
}
export const inputText = (wire: Wire | undefined) =>
  JSON.stringify((wire?.params as { input?: unknown } | undefined)?.input);
export const tagsOf = (f: ReturnType<typeof fixture>) =>
  f.publish.mock.calls.map(([event]) => (event as EventData).tags);

export const canvasHead = (content: string, author = owner) => ({
  pubkey: author,
  kind: 40100,
  created_at: 1,
  tags: [],
  content,
});

export function guestTarget(guest: ReturnType<typeof fixture>): AgentExecution {
  const lifetime = new AbortController();
  return {
    workspace: "/guest/project",
    signal: lifetime.signal,
    spawn: async (_program, options) => {
      options?.onStdout?.(
        `${JSON.stringify({ buzzCodexHook: "ready", url: "http://127.0.0.1:1234" })}\n`,
      );
      return guest.spawn("app-server", options);
    },
    readFile: async () => new Uint8Array(),
    resolveDirectory: async (path) => path,
    dispose: async () => {
      lifetime.abort();
    },
  };
}

export function scoped(
  d: Pick<Delivery, "config" | "agent">,
  scope: "channel" | "community" = "community",
) {
  const config = { ...(d.config as object), scope };
  return { config, agent: { ...d.agent, config } as unknown as Agent };
}
