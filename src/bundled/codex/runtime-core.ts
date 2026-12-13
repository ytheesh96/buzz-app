// The Codex runtime's state: every field, the constructor and the methods
// the layers share. runtime.ts lists the layers; each adds a group of methods.
import type { AgentExecution } from "../../features/agents/execution";
import type { Host } from "../../features/host/service";
import type { CodexHome } from "./launcher";
import type { AgentKey } from "../../features/agents/membership";
import type { AgentReads } from "../../features/agents/reads";
import {
  localStore,
  storeMemo,
  type AgentStore,
} from "../../features/agents/store";
import {
  conversationFolder,
  conversationKey,
  existingFolder,
  startingFolder,
} from "../../features/agents/conversation-folders";
import type {
  AgentHandle,
  Agents,
  Models,
} from "../../features/agents/service";
import { MemoryReads } from "../../features/agent-harness/core-memory";
import { SessionControls } from "../../features/agent-harness/session-control";
import type { AddedTool } from "../../buzz-mcp/session-tools";
import { config, type Config } from "./config";
import type { Spawn } from "./rpc";
import {
  inferenceBundle,
  type Checked,
  type GatewayBinding,
  type TurnContext,
} from "../../features/agents/gateway/contract";
import {
  gatewayProvider,
  threadConfig,
  type CodexRoute,
  type CodexRoutes,
  type ProviderConfig,
} from "./gateway";
import type {
  Entry,
  Server,
  SessionView,
  SavedConversation,
  Saved,
} from "./runtime-types";
import { EMPTY } from "./runtime-helpers";
import type { CodexRuntimeServers } from "./runtime-servers";
import type { CodexRuntimeSessions } from "./runtime-sessions";
import type { CodexRuntimeConversations } from "./runtime-conversations";
import type { CodexRuntimeThreads } from "./runtime-threads";
import type { CodexRuntimeExecute } from "./runtime-execute";
import type { CodexRuntime } from "./runtime";

export abstract class CodexRuntimeCore {
  protected remote = new Map<
    string,
    {
      agent: AgentKey;
      runtime: CodexRuntime;
      execution: AgentExecution;
    }
  >();
  protected disposed = false;
  protected opening = new Map<
    string,
    {
      agent: AgentKey;
      abort: AbortController;
      ready: Promise<CodexRuntime>;
    }
  >();
  protected entries = new Map<AgentKey, Entry>();
  protected actions = new Map<
    AgentKey,
    Set<{ abort: AbortController; done: Promise<void> }>
  >();
  protected server: Server | undefined;
  protected closingSharedServer: Server | undefined;
  /** An agent's own server: a protected one, or an unprotected one for an
   * agent with environment variables of its own, which the shared one can't
   * carry for one agent alone. */
  protected ownServers = new Map<AgentKey, Server>();
  /** Whether an unprotected agent had its own environment variables when last
   * read, until the next start decides its server with it. */
  protected ownEnv = new Map<AgentKey, boolean>();
  /** Each agent's presence read in flight; retiring or disposing drops it. */
  protected envReads = new Map<AgentKey, Promise<void>>();
  protected stopping = new Map<AgentKey, Promise<void>>();
  protected stopped = new Map<AgentKey, Entry>();
  protected disposals = new Map<
    AgentKey,
    Map<AgentExecution, { done: Promise<void>; failed: boolean }>
  >();
  protected views = new Map<AgentKey, readonly SessionView[]>();
  /** The channels each live session has taken requests from, by
   * `agent\nkey`: a community session's details show only while its owner
   * can read every one. */
  protected sources = new Map<string, Set<string>>();
  protected inventories = new Map<AgentKey, SavedConversation[] | null>();
  protected inventoryReads = new Map<AgentKey, object>();
  protected inventoryVersions = new Map<AgentKey, number>();
  protected listeners = new Set<() => void>();
  /** Read-only model discovery, kept until effective model settings change. */
  protected previews = new Map<
    AgentKey,
    { key: string; ready: Promise<Models> }
  >();
  protected memoryReads = new MemoryReads();
  /** A failed turn's notice as the thread reads it, such as where to sign
   * Codex in again. */
  explain: (notice: string) => string = (notice) => notice;
  constructor(
    protected readonly spawn: Spawn,
    /** What each agent's turns read of its community, while it can be read. */
    protected readonly reads: (key: AgentKey) => AgentReads | undefined,
    /** The agent's `core` memory as the host keeps it (`Agents.core`). */
    protected readonly core: Agents["core"],
    protected readonly storage: AgentStore = localStore(),
    protected readonly resolveConfig: (
      raw: unknown,
      remote?: boolean,
    ) => Config = config,
    /** The tools plugins add to every thread now. */
    protected readonly added: () => readonly AddedTool[] = () => [],
    /** Desktop-local repository instructions; standalone hosts keep their own layout. */
    protected readonly repositories: (
      scope: string | undefined,
    ) => string = () => "",
    protected readonly hooks?: {
      serve: NonNullable<Host["serveMcp"]>;
      run(
        agent: string,
        session: string,
        event: string,
        input: unknown,
      ): Promise<Record<string, unknown>>;
    },
    protected readonly execution?: Agents["execution"],
    protected readonly target?: AgentExecution,
    protected readonly inspect?: Agents["inspectExecution"],
    protected readonly targetKey?: string,
    protected readonly protectionHost?: Pick<Host, "spawn" | "serveMcp">,
    protected readonly handle: (
      pubkey: string,
    ) => AgentHandle | undefined = () => undefined,
    private readonly resolveDirectory?: Host["resolveDirectory"],
    /** The agent's reads once its community is ready, for a workflow's
     * mention that arrived while it reconnects; rejects when `signal` aborts. */
    protected readonly readyReads?: (
      agent: AgentHandle,
      signal: AbortSignal,
      channelId: string | undefined,
    ) => Promise<AgentReads | undefined>,
    /** The gateway's routes while Codex's gateway mode is on; without
     * them no turn or compaction consults the gateway. */
    protected readonly routes?: CodexRoutes,
    /** Buzz's Codex home and files there, which only the desktop app has. */
    protected readonly launcher?: CodexHome,
  ) {
    // Saved bindings and execution pointers are what `sessions` lists. An
    // `add` can keep another program's value once it settles.
    const store = this.storage;
    const written = <T>(write: () => Promise<T>) => {
      this.listing++;
      return write().finally(() => this.listing++);
    };
    this.storage = Object.freeze({
      keys: () => store.keys(),
      get: (key: string) => store.get(key),
      read: (key: string) => store.read(key),
      scan: (prefix: string) => store.scan(prefix),
      set: (key: string, value: string | null) =>
        written(() => store.set(key, value)),
      add: (key: string, value: string) => written(() => store.add(key, value)),
      ...(store.revision && { revision: store.revision.bind(store) }),
    });
    this.executionBindings = storeMemo(this.storage);
  }
  /** The folder a plugin gave the conversation, if any. Only the local
   * runtime keeps them; an execution target's conversations refuse one. */
  protected folder(
    scope: string,
    agent: AgentKey,
    channelId: string,
    root?: string,
  ) {
    if (this.target) return undefined;
    return conversationFolder(
      this.storage,
      scope,
      agent,
      conversationKey(channelId, root),
    );
  }
  /** `folder`, for a conversation's thread starting, which records that one
   * without a folder starts in the workspace. */
  private startFolder(
    scope: string,
    agent: AgentKey,
    channelId: string,
    root?: string,
  ) {
    if (this.target) return undefined;
    return startingFolder(
      this.storage,
      scope,
      agent,
      conversationKey(channelId, root),
    );
  }
  /** Where a conversation's thread runs: the folder it was given, which must
   * still exist, with the agent's workspace as `home`; or else that
   * workspace. Both absolute. */
  protected async conversationPlace(
    scope: string,
    agent: AgentKey,
    conversation: Readonly<{ channelId: string; root?: string }>,
    settings: Config,
  ): Promise<{ cwd: string; home?: string }> {
    const assigned =
      settings.scope === "community"
        ? undefined
        : await this.startFolder(
            scope,
            agent,
            conversation.channelId,
            conversation.root,
          );
    const workspace = await this.workspace(settings.workspace);
    if (!assigned) return { cwd: workspace };
    return {
      cwd: await existingFolder(this.resolveDirectory, assigned),
      home: workspace,
    };
  }
  protected executionKey(agent: AgentKey, scope: string, conversation: string) {
    return `buzz.codex.sessions.execution.v1:${scope}:${agent}:${conversation}`;
  }
  protected sessionRecord(text: string): {
    key: string;
    intent: "new" | "existing";
  } {
    const value = JSON.parse(text);
    if (
      !value ||
      typeof value.key !== "string" ||
      !value.key ||
      (value.intent !== "new" && value.intent !== "existing")
    )
      throw new Error("Invalid saved execution session");
    return value;
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  sessions = (agent: AgentKey): readonly SessionView[] =>
    this.views.get(agent) ?? EMPTY;
  protected readonly controls = new SessionControls(() => {
    for (const listener of this.listeners) listener();
  });
  protected get home(): CodexHome {
    if (!this.launcher)
      throw new Error("Codex agents run only in the desktop app");
    return this.launcher;
  }
  /** Whether the notification under way changes only a session's detail. */
  protected detailOnly = false;
  /** What `sessions` lists may have changed since this count, on a write to
   * saved bindings or a change of held runtimes or inventory reads. */
  protected listing = 0;
  protected announcedListing = 0;
  protected listingIsCurrent = () => this.announcedListing === this.listing;
  protected readonly viewsWithNewSources = new WeakSet<SessionView>();
  /** `subscribe` for readers of `sessions`' statuses and saved
   * conversations, not their details: each listing reads every saved
   * conversation, so a change of detail alone does not call `listener`. */
  subscribeSessions = (listener: () => void) => {
    let heard = this.listing;
    return this.subscribe(() => {
      if (this.detailOnly && heard === this.listing) return;
      heard = this.listing;
      listener();
    });
  };
  /** The owner's current channel list determines which sessions are visible. */
  notifySessions = () => this.announce();
  /** Protected servers whose retirement has not confirmed the process exited. */
  protected readonly unretired = new Map<AgentKey, Server>();
  /** Each agent's saved execution bindings, read again only once agent
   * storage changes: `sessions` lists every agent's on each change. */
  protected readonly executionBindings: ReturnType<
    typeof storeMemo<Record<string, Saved>[]>
  >;
  conversationVersion = (agent: AgentKey) =>
    this.inventoryVersions.get(agent) ?? 0;
  /** What each Codex thread was given of each Buzz conversation, by
   * `shownKey`. In memory only: after an app restart a thread gets one full
   * history again. A fresh Codex thread has a new ID, so it starts empty. */
  protected readonly shown = new Map<string, Set<string>>();
  /** The thread params for a local gateway turn under `binding`: `params`
   * with the active provider's header table replaced; undefined when there
   * is no such turn or provider, and the turn runs as configured. */
  protected gatewayParams<Params extends { config: Record<string, unknown> }>(
    prepared: Readonly<{ params: Params; providers: ProviderConfig }>,
    gateway: CodexRoute | undefined,
  ) {
    // Only a local agent: Codex elsewhere has its own configuration.
    const provider =
      gateway &&
      this.routes &&
      !this.target &&
      gatewayProvider(prepared.providers, gateway.route.gatewayOrigin);
    if (!gateway || !provider) return undefined;
    return (binding: GatewayBinding, turn: TurnContext): Checked<Params> => {
      const bundle = inferenceBundle(gateway.route.profile, binding, turn);
      if (!bundle.ok) return bundle;
      return {
        ok: true,
        value: {
          ...prepared.params,
          config: {
            ...prepared.params.config,
            ...threadConfig(gateway, provider, bundle.value),
          },
        },
      };
    };
  }

  // Defined in later layers.
  protected abstract connection(
    ...args: Parameters<CodexRuntime["connection"]>
  ): ReturnType<CodexRuntime["connection"]>;
  protected abstract readAt(
    ...args: Parameters<CodexRuntimeSessions["readAt"]>
  ): ReturnType<CodexRuntimeSessions["readAt"]>;
  protected abstract workspace(
    ...args: Parameters<CodexRuntimeSessions["workspace"]>
  ): ReturnType<CodexRuntimeSessions["workspace"]>;
  protected abstract status(
    ...args: Parameters<CodexRuntimeSessions["status"]>
  ): ReturnType<CodexRuntimeSessions["status"]>;
  protected abstract announce(
    ...args: Parameters<CodexRuntimeSessions["announce"]>
  ): ReturnType<CodexRuntimeSessions["announce"]>;
  protected abstract source(
    ...args: Parameters<CodexRuntimeSessions["source"]>
  ): ReturnType<CodexRuntimeSessions["source"]>;
  protected abstract disposeExecution(
    ...args: Parameters<CodexRuntimeSessions["disposeExecution"]>
  ): ReturnType<CodexRuntimeSessions["disposeExecution"]>;
  protected abstract ordinary(
    ...args: Parameters<CodexRuntimeServers["ordinary"]>
  ): ReturnType<CodexRuntimeServers["ordinary"]>;
  protected abstract storageKey(
    ...args: Parameters<CodexRuntimeConversations["storageKey"]>
  ): ReturnType<CodexRuntimeConversations["storageKey"]>;
  protected abstract touch(
    ...args: Parameters<CodexRuntimeConversations["touch"]>
  ): ReturnType<CodexRuntimeConversations["touch"]>;
  protected abstract prepare(
    ...args: Parameters<CodexRuntimeThreads["prepare"]>
  ): ReturnType<CodexRuntimeThreads["prepare"]>;
  protected abstract unheaded(
    ...args: Parameters<CodexRuntimeThreads["unheaded"]>
  ): ReturnType<CodexRuntimeThreads["unheaded"]>;
  protected abstract keepsSections(
    ...args: Parameters<CodexRuntimeThreads["keepsSections"]>
  ): ReturnType<CodexRuntimeThreads["keepsSections"]>;
  protected abstract execute(
    ...args: Parameters<CodexRuntimeExecute["execute"]>
  ): ReturnType<CodexRuntimeExecute["execute"]>;
}
