// CodexRuntime methods: servers. A layer of the class in runtime.ts.
import { ProjectSource } from "../../features/agent-harness/project";
import {
  COMMUNITY_SESSION,
  abortable,
} from "../../features/agent-harness/session-scope";
import { callbackHookArgs } from "./hook-bridge";
import { nativeProtectionBridge } from "../../features/agent-protection/native-bridge";
import { pubkeyOf, type AgentKey } from "../../features/agents/membership";
import { hasOwnEnv } from "../agents/agent-env";
import type { Agent, AgentHandle } from "../../features/agents/service";
import { config, defaults } from "./config";
import { buzzHome } from "./setup";
import { AppServer, type Spawn } from "./rpc";
import type { McpInherited } from "../../features/agents/mcp-servers";
import type { Entry, Server, Saved } from "./runtime-types";
import { scopedKey, message } from "./runtime-helpers";
import { startups, watchMcpStartup } from "./runtime-mcp";
import { CodexRuntimeInterrupts } from "./runtime-interrupts";

export abstract class CodexRuntimeServers extends CodexRuntimeInterrupts {
  retire(agent: AgentKey): Promise<void> {
    this.controls.interrupt(
      `${agent}/${scopedKey("community", COMMUNITY_SESSION)}`,
      true,
    );
    const prior = this.stopping.get(agent);
    const disposals = [...(this.disposals.get(agent)?.keys() ?? [])].map(
      (execution) => this.disposeExecution(agent, execution, true),
    );
    const entry = this.entries.get(agent) ?? this.stopped.get(agent);
    const protectedServer =
      this.ownServers.get(agent) ?? this.unretired.get(agent);
    const sharedServer = this.server;
    const closingSharedServer = this.closingSharedServer;
    // Its next start chooses its server again.
    sharedServer?.routed?.delete(agent);
    this.ownEnv.delete(agent);
    this.envReads.delete(agent);
    const actions = [...(this.actions.get(agent) ?? [])];
    for (const action of actions) action.abort.abort();
    entry?.abort.abort();
    if (entry) this.stopped.set(agent, entry);
    this.entries.delete(agent);
    this.views.delete(agent);
    this.previews.delete(agent);
    this.inventories.delete(agent);
    this.inventoryReads.delete(agent);
    this.inventoryVersions.delete(agent);
    const pending = [...this.opening.values()].filter(
      (opening) => opening.agent === agent,
    );
    for (const opening of pending) opening.abort.abort();
    const remotes = [...this.remote].filter(
      ([, remote]) => remote.agent === agent,
    );
    const stopped = Promise.allSettled([
      prior,
      ...disposals,
      ...actions.map((action) => action.done.catch(() => undefined)),
      ...(entry
        ? [
            (async () => {
              if (protectedServer) await this.shutdown(agent, protectedServer);
              await this.stop(protectedServer ?? sharedServer, agent, entry);
              if (!protectedServer)
                await this.waitForSharedExit(
                  closingSharedServer ?? this.closingSharedServer,
                );
              if (this.stopped.get(agent) === entry) this.stopped.delete(agent);
            })(),
          ]
        : []),
      ...(!entry && protectedServer
        ? [this.shutdown(agent, protectedServer)]
        : []),
      ...pending.map((opening) => opening.ready.catch(() => undefined)),
      ...remotes.map(async ([key, remote]) => {
        try {
          await remote.runtime.retire(agent);
        } finally {
          remote.runtime.dispose();
          await this.disposeExecution(agent, remote.execution);
        }
        if (this.remote.get(key) === remote) {
          this.remote.delete(key);
          this.listing++;
        }
      }),
    ]).then(async (results) => {
      const disposed = await Promise.allSettled(
        [...(this.disposals.get(agent)?.values() ?? [])].map(
          (disposal) => disposal.done,
        ),
      );
      const failure = [...results, ...disposed].find(
        (result) => result.status === "rejected",
      );
      if (failure?.status === "rejected") throw failure.reason;
    });
    this.stopping.set(agent, stopped);
    const clear = () => {
      if (this.stopping.get(agent) === stopped) this.stopping.delete(agent);
    };
    void stopped.then(clear, clear);
    for (const listener of this.listeners) listener();
    return stopped;
  }
  protected assertRetired(agent: AgentKey, protectedStart = false) {
    if (
      this.unretired.has(agent) ||
      (protectedStart && this.stopping.has(agent))
    )
      throw new Error("This agent’s previous native sessions have not retired");
  }
  /** Closes a protected server; starts for its agent stay refused until the
   * process has exited. */
  private async shutdown(agent: AgentKey, server: Server) {
    this.unretired.set(agent, server);
    await server.rpc.close();
    // A pending start fails and closes its late process; the second close
    // repeats that close if it failed.
    await server.opening.catch(() => undefined);
    await server.rpc.close();
    if (this.unretired.get(agent) === server) this.unretired.delete(agent);
    if (this.ownServers.get(agent) === server) this.ownServers.delete(agent);
  }
  sync(agents: readonly Agent[]) {
    const present = new Set(agents.map((agent) => agent.key));
    const held = new Set([
      ...this.entries.keys(),
      ...this.ownServers.keys(),
      ...this.unretired.keys(),
      ...this.stopped.keys(),
      ...this.disposals.keys(),
      ...this.actions.keys(),
      ...this.views.keys(),
      ...this.previews.keys(),
      ...this.inventories.keys(),
      ...this.inventoryReads.keys(),
      ...[...this.opening.values()].map((opening) => opening.agent),
      ...[...this.remote.values()].map((remote) => remote.agent),
    ]);
    for (const agent of held)
      if (!present.has(agent))
        void this.retire(agent).catch((error) =>
          console.error("Codex could not retire an agent", agent, error),
        );
    if (!present.size) {
      void this.server?.rpc.close();
      this.server = undefined;
    }
    for (const listener of this.listeners) listener();
  }
  /** Other agents share the server, so a stopped agent's turns interrupt
   * themselves. Then the shells its finished turns left are ended, which its
   * own process used to do by exiting. Until then, the same agent starting
   * again waits rather than resuming a thread that is still letting go. */
  private stop(server: Server | undefined, agent: AgentKey, entry: Entry) {
    const stopped = (async () => {
      await Promise.all([
        ...[...entry.lanes.values()].map((lane) =>
          lane.tail.catch(() => undefined),
        ),
        ...[...entry.onces].map((once) => once.released),
      ]);
      if (!server) return;
      for (const [threadId, owner] of server.threads)
        if (owner === agent) {
          if (this.server !== server && this.ownServers.get(agent) !== server)
            return;
          await server.rpc
            .request("thread/backgroundTerminals/clean", { threadId })
            .catch((error) => {
              // Codex closes a thread left idle, which ends its shells.
              if (message(error) !== `thread not found: ${threadId}`)
                throw error;
            });
          server.threads.delete(threadId);
          startups.get(server.rpc)?.delete(threadId);
        }
    })();
    return stopped;
  }
  dispose() {
    this.controls.dispose();
    this.disposed = true;
    for (const actions of this.actions.values())
      for (const action of actions) action.abort.abort();
    for (const opening of this.opening.values()) opening.abort.abort();
    for (const remote of this.remote.values()) {
      remote.runtime.dispose();
      void remote.execution.dispose();
    }
    this.remote.clear();
    this.envReads.clear();
    this.previews.clear();
    this.inventories.clear();
    this.inventoryReads.clear();
    this.inventoryVersions.clear();
    this.shown.clear();
    for (const entry of this.entries.values()) entry.abort.abort();
    this.entries.clear();
    this.views.clear();
    this.stopping.clear();
    this.close();
  }
  /** Starts the shared server ahead of the first mention. */
  warm() {
    this.open();
  }
  private close() {
    for (const server of this.ownServers.values()) void server.rpc.close();
    this.ownServers.clear();
    for (const server of this.unretired.values()) void server.rpc.close();
    this.unretired.clear();
    void this.server?.rpc.close();
    this.server = undefined;
  }
  private async waitForSharedExit(server: Server | undefined) {
    if (!server) return;
    await server.opening.catch(() => {});
    await server.rpc.close();
    if (this.closingSharedServer === server)
      this.closingSharedServer = undefined;
  }
  protected open(agent?: Pick<AgentHandle, "key" | "pubkey" | "protection">) {
    if (agent?.protection) {
      const protection = agent.protection;
      this.assertRetired(agent.key, true);
      protection.assertAvailable();
      // A prior worker with another key belongs to a replaced provider, which
      // is already stopping it; the replacement starts once it has exited.
      const prior = this.ownServers.get(agent.key);
      if (prior?.protection?.key === protection.key) return prior;
      const host = this.protectionHost;
      if (!host?.serveMcp)
        throw new Error("Protected Codex requires the desktop security host");
      const serveMcp = host.serveMcp.bind(host);
      const rpc = new AppServer((call, tokens) => this.tool(call, tokens));
      const server: Server = {
        rpc,
        protection,
        threads: new Map(),
        opening: Promise.resolve(rpc),
      };
      server.opening = (async () => {
        await prior?.rpc.close();
        const bridge = await nativeProtectionBridge(serveMcp, protection);
        server.explainer = bridge.explainer;
        rpc.onMessage((wire) => {
          if (wire.method !== "connection/closed") return;
          void bridge.close();
          if (this.ownServers.get(agent.key) !== server) return;
          this.ownServers.delete(agent.key);
          // A failed connection can leave its process running; unless a
          // retirement already owns its close, it is tracked until it exits.
          if (!rpc.exited && !this.unretired.has(agent.key))
            void this.shutdown(agent.key, server).catch(() => undefined);
        });
        try {
          // Buzz's home, as the launcher sets it, so the engine's state and
          // sign-in are not the user's `~/.codex`; no home, no engine.
          const home = await buzzHome(this.home);
          return await rpc.open(
            (_id, options) =>
              protection.spawn({
                ...options,
                args: [
                  ...(options?.args ?? []),
                  "-c",
                  `sqlite_home=${home}`,
                  // Tool shells do not inherit the protection bridge's address and token.
                  "-c",
                  'shell_environment_policy.set.BUZZ_SECURITY_URL=""',
                  "-c",
                  'shell_environment_policy.set.BUZZ_SECURITY_TOKEN=""',
                ],
                env: {
                  ...bridge.env,
                  CODEX_HOME: home,
                  // Remote control would follow enrollments in worker-writable state.
                  CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED: "1",
                  BASH_ENV: null,
                  ENV: null,
                  DYLD_INSERT_LIBRARIES: null,
                  DYLD_LIBRARY_PATH: null,
                  DYLD_FRAMEWORK_PATH: null,
                  LD_PRELOAD: null,
                  LD_LIBRARY_PATH: null,
                },
              }),
            defaults.workspace,
            true,
          );
        } catch (error) {
          await bridge.close();
          await rpc.close();
          throw error;
        }
      })();
      this.ownServers.set(agent.key, server);
      void server.opening.catch(() => {
        if (this.ownServers.get(agent.key) === server)
          this.ownServers.delete(agent.key);
      });
      return server;
    }
    const own = agent && this.ownServers.get(agent.key);
    if (own) return own;
    if (agent && !this.server?.routed?.has(agent.key)) {
      const hasOwn = this.ownEnv.get(agent.key);
      this.ownEnv.delete(agent.key);
      if (hasOwn) return this.openOwn(agent.key);
    }
    const shared = this.shared();
    if (agent) shared.routed?.add(agent.key);
    return shared;
  }
  /** Reads, before `open` chooses its server, whether an unprotected agent
   * has its own environment variables. Unreadable is none, read again at its
   * next start. */
  protected route(
    agent: Pick<AgentHandle, "key" | "pubkey" | "protection"> | undefined,
  ): Promise<void> | undefined {
    if (
      !agent ||
      agent.protection ||
      this.target ||
      this.ownServers.has(agent.key) ||
      this.server?.routed?.has(agent.key)
    )
      return undefined;
    const key = agent.key;
    const pending = this.envReads.get(key);
    if (pending) return pending;
    const read: Promise<void> = hasOwnEnv(key).then((own) => {
      // An answer that outlived its agent's retirement or the runtime is
      // dropped, and so is the start that waited for it.
      if (this.disposed || this.envReads.get(key) !== read)
        throw new Error("Codex was stopped");
      this.envReads.delete(key);
      this.ownEnv.set(key, own === true);
    });
    this.envReads.set(key, read);
    return read;
  }
  /** Waits for `route` unless `signal` fires first, so a cancelled start
   * ends while its read is still out; callers check `signal` after it.
   * Synchronous when there is nothing to read, so a start keeps its order. */
  protected routed(
    agent: Pick<AgentHandle, "key" | "pubkey" | "protection">,
    signal: AbortSignal,
  ): Promise<void> | undefined {
    const routing = this.route(agent);
    return (
      routing &&
      abortable(routing, signal).catch((error) => {
        if (!signal.aborted) throw error;
      })
    );
  }
  /** The servers in the owner's Codex config, which its agents run too:
   * read in the agent's workspace, as a launch reads it, less the ones the
   * config turns off, whose names stay `taken` from the agent's servers. */
  async inheritedMcp(
    agent: Readonly<{ protection?: unknown; config?: unknown }>,
  ): Promise<{ servers: readonly McpInherited[]; taken: readonly string[] }> {
    if (agent.protection || this.target) return { servers: [], taken: [] };
    const server = this.shared();
    await server.opening;
    const cwd = await this.workspace(config(agent.config).workspace);
    const read = await server.rpc.request<{
      config: { mcp_servers?: Record<string, { enabled?: unknown }> };
    }>("config/read", { cwd });
    const own = read.config.mcp_servers ?? {};
    return {
      servers: Object.entries(own)
        .filter(([, server]) => server?.enabled !== false)
        .map(([name]) => ({ name, source: "From your Codex config" })),
      taken: Object.keys(own),
    };
  }
  /** Whether `rpc` is an unprotected server's, shared or an agent's own. */
  protected ordinary(rpc: AppServer) {
    if (this.server?.rpc === rpc) return true;
    for (const server of this.ownServers.values())
      if (server.rpc === rpc) return !server.protection;
    return false;
  }
  private spawnOrdinary(envAgent?: AgentKey): Spawn {
    return (id, options) =>
      this.spawn(id, {
        ...options,
        secrets: [...(options?.secrets ?? []), "agent-env"],
        ...(envAgent && { envAgent: pubkeyOf(envAgent) }),
        args: [
          ...(options?.args ?? []),
          ...(this.hooks && !this.target ? callbackHookArgs : []),
        ],
      });
  }
  /** An agent's own unprotected server, closed and tracked like a protected
   * one: its exit, not a disconnect alone, lets the agent start again. */
  private openOwn(agent: AgentKey) {
    this.assertRetired(agent, true);
    const rpc = new AppServer((call) => this.tool(call));
    watchMcpStartup(rpc);
    const open = () => rpc.open(this.spawnOrdinary(agent), defaults.workspace);
    // Like a shared replacement, it starts once a disconnected shared
    // process, which may still run this agent's work, has exited.
    const previous = this.closingSharedServer;
    const server: Server = {
      rpc,
      threads: new Map(),
      opening: previous ? this.waitForSharedExit(previous).then(open) : open(),
    };
    rpc.onMessage((wire) => {
      if (wire.method !== "connection/closed") return;
      if (this.ownServers.get(agent) !== server) return;
      this.ownServers.delete(agent);
      if (!rpc.exited && !this.unretired.has(agent))
        void this.shutdown(agent, server).catch(() => undefined);
    });
    this.ownServers.set(agent, server);
    // A failed start can leave its process running; unless a retirement or
    // its disconnect already owns its close, it is tracked until it exits.
    void server.opening.catch(() => {
      if (this.ownServers.get(agent) !== server) return;
      this.ownServers.delete(agent);
      if (!this.unretired.has(agent))
        void this.shutdown(agent, server).catch(() => undefined);
    });
    return server;
  }
  private shared() {
    if (this.server) return this.server;
    const rpc = new AppServer((call, tokens) => this.tool(call, tokens));
    watchMcpStartup(rpc);
    // Threads set their own cwd; the process just needs a directory that exists.
    const open = () => rpc.open(this.spawnOrdinary(), defaults.workspace);
    const previous = this.closingSharedServer;
    const server: Server = {
      rpc,
      opening: previous ? this.waitForSharedExit(previous).then(open) : open(),
      threads: new Map(),
      routed: new Set(),
    };
    rpc.onMessage((wire) => {
      if (wire.method !== "connection/closed" || this.server !== server) return;
      this.server = undefined;
      if (rpc.exited) return;
      // Disconnecting rejects native followers before the process itself exits.
      this.closingSharedServer = server;
      void this.waitForSharedExit(server).catch(() => {});
    });
    void server.opening.catch(() => {
      if (this.server === server) this.server = undefined;
      void rpc.close();
    });
    this.server = server;
    return server;
  }
  protected entry(
    agent: AgentKey,
    scope: string,
    initial?: Record<string, Saved>,
  ) {
    this.assertRetired(agent);
    const prior = this.entries.get(agent);
    if (prior) return prior;
    const saved = initial ?? this.load(this.storageKey(scope, agent));
    const entry: Entry = {
      project: new ProjectSource(),
      storageKey: this.storageKey(scope, agent),
      abort: new AbortController(),
      after:
        this.stopping.get(agent) ??
        (this.stopped.has(agent) ? this.retire(agent) : Promise.resolve()),
      saved,
      lanes: new Map(),
      onces: new Set(),
      waiting: new Set(),
    };
    this.entries.set(agent, entry);
    return entry;
  }
  protected load(
    storageKey: string,
    text = this.storage.get(storageKey),
    strict = !!this.target,
  ) {
    try {
      const stored: unknown = JSON.parse(text ?? "{}");
      if (
        strict &&
        (!stored ||
          typeof stored !== "object" ||
          Array.isArray(stored) ||
          Object.values(stored).some(
            (value) =>
              !value ||
              typeof value.threadId !== "string" ||
              typeof value.workspace !== "string",
          ))
      )
        throw new Error("Invalid saved Codex session");
      if (stored && typeof stored === "object" && !Array.isArray(stored))
        return Object.fromEntries(
          Object.entries(stored).filter(
            ([, value]) =>
              value &&
              typeof value.threadId === "string" &&
              typeof value.workspace === "string",
          ),
        ) as Record<string, Saved>;
    } catch (error) {
      if (strict) throw error;
      /* Start fresh after malformed local data. */
    }
    return {};
  }
}
