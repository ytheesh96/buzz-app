// CodexRuntime methods: conversations. A layer of the class in runtime.ts.
import {
  COMMUNITY_SESSION,
  sessionSource,
} from "../../features/agent-harness/session-scope";
import type { AgentKey } from "../../features/agents/membership";
import { ownerLabel, ownerTurns } from "../../features/agents/owner-view";
import type { TranscriptTurn } from "../../features/agents/activity-transcript";
import { sessionPrompts } from "../../features/agents/session-prompts";
import type { SessionUsage } from "../../features/agents/service";
import { withLauncherSessionIds } from "../../features/agents/session-usage";
import { findConversation } from "./transcript";
import { parseBinding } from "../../features/agents/gateway/contract";
import type { Entry, SavedConversation, Request, Saved } from "./runtime-types";
import { scopedKey, message } from "./runtime-helpers";
import { CodexRuntimeSessions } from "./runtime-sessions";

export abstract class CodexRuntimeConversations extends CodexRuntimeSessions {
  async listConversations(agent: AgentKey): Promise<SavedConversation[]> {
    const request = {};
    this.inventoryReads.set(agent, request);
    let rows: SavedConversation[] | null = null;
    if (await this.inspect?.(agent)) {
      const reads = this.reads(agent);
      if (!reads) throw new Error("The agent's community is unavailable.");
      rows = [];
      const prefix = `buzz.codex.sessions.execution.v1:${reads.scope}:${agent}:`;
      const pointers = await this.storage.scan(prefix);
      for (const text of Object.values(pointers)) {
        const key = this.storageKey(
          reads.scope,
          agent,
          this.sessionRecord(text).key,
        );
        rows.push(
          ...this.savedRows(
            agent,
            this.load(key, await this.storage.read(key), true),
          ),
        );
      }
      rows.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
    }
    if (!this.disposed && this.inventoryReads.get(agent) === request) {
      const prior = this.inventories.get(agent) ?? null;
      this.inventories.set(agent, rows);
      if (JSON.stringify(rows) !== JSON.stringify(prior)) this.announce();
    }
    return rows
      ? this.withHeldConversations(agent, rows)
      : this.localConversations(agent);
  }
  /** The last observed bindings, most recently used first. */
  conversations(
    agent: AgentKey,
    observed?: Map<string, boolean>,
  ): SavedConversation[] {
    if (this.inventories.has(agent)) {
      const rows = this.inventories.get(agent);
      return rows
        ? this.withHeldConversations(agent, rows, observed)
        : this.localConversations(agent, observed);
    }
    if (this.execution) {
      const scope = this.reads(agent)?.scope;
      if (scope) {
        const prefix = `buzz.codex.sessions.execution.v1:${scope}:${agent}:`;
        const remote = this.executionBindings(prefix, () =>
          this.storage
            .keys()
            .filter((key) => key.startsWith(prefix))
            .flatMap((key) => {
              const stored = this.storage.get(key);
              if (!stored) return [];
              return [
                this.load(
                  this.storageKey(scope, agent, this.sessionRecord(stored).key),
                ),
              ];
            }),
        )
          .flatMap((saved) => this.savedRows(agent, saved))
          .sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
        const conversations = this.withHeldConversations(
          agent,
          remote,
          observed,
        );
        if (conversations.length) return conversations;
      }
    }
    return this.localConversations(agent, observed);
  }
  private withHeldConversations(
    agent: AgentKey,
    saved: readonly SavedConversation[],
    observed?: Map<string, boolean>,
  ) {
    const held = [...this.remote.values()]
      .filter((entry) => entry.agent === agent)
      .flatMap((entry) => entry.runtime.conversations(agent, observed));
    const rows = [
      ...new Map([...saved, ...held].map((row) => [row.key, row])).values(),
    ].sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
    return this.visibleRows(agent, rows, observed);
  }
  mayRestartForBaseInstructions(agent: AgentKey, scope: string) {
    return Object.values(this.localBindings(agent, scope)).some(
      ({ sections }) =>
        !this.keepsSections(sections, { custom: true, plugin: false }),
    );
  }
  private localBindings(agent: AgentKey, scope = this.reads(agent)?.scope) {
    return (
      this.entries.get(agent)?.saved ??
      (scope === undefined ? {} : this.load(this.storageKey(scope, agent)))
    );
  }
  private localConversations(agent: AgentKey, observed?: Map<string, boolean>) {
    return this.visibleRows(
      agent,
      this.savedRows(agent, this.localBindings(agent)),
      observed,
    );
  }
  private visibleRows(
    agent: AgentKey,
    rows: readonly SavedConversation[],
    observed?: Map<string, boolean>,
  ) {
    const reads = this.reads(agent);
    return rows.flatMap((row) => {
      const readable =
        observed?.get(row.channelId) ??
        reads?.ownerReadable(row.channelId) === true;
      if (!row.community) observed?.set(row.channelId, readable);
      if (!readable && !row.community) return [];
      return [{ ...row, ...(readable && reads?.channelLabel(row.channelId)) }];
    });
  }
  private savedRows(agent: AgentKey, saved: Record<string, Saved>) {
    return Object.entries(saved)
      .reverse()
      .flatMap(([key, { threadId, at }]) => {
        try {
          let [channelId, root] = JSON.parse(key) as unknown[];
          const community = channelId === COMMUNITY_SESSION;
          if (community)
            channelId = sessionSource(
              this.storage,
              agent,
              COMMUNITY_SESSION,
            ).channelId;
          if (typeof channelId !== "string" || typeof root !== "string")
            return [];
          return [
            {
              key,
              channelId,
              ...(community ? { community: true as const } : {}),
              ...(root === "channel" ? {} : { root }),
              threadId,
              ...(at === undefined ? {} : { at }),
            },
          ];
        } catch {
          return [];
        }
      })
      .sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  }
  /** A display name for a pubkey in the agent's community, if known. */
  name(agent: AgentKey, pubkey: string) {
    return this.reads(agent)?.name(pubkey);
  }
  /** The agent's latest thread for a conversation that another build of the
   * app started, found by the name the agent gave it. */
  async find(
    agent: Readonly<{ key: AgentKey; name: string }>,
    place: Readonly<{ channelId: string; root?: string }>,
    signal: AbortSignal,
    community = false,
  ): Promise<SavedConversation | undefined> {
    if (this.target || (await this.inspect?.(agent.key))) return;
    const label = this.reads(agent.key)?.channelLabel(place.channelId);
    const found = await findConversation(
      this.spawn,
      {
        agent,
        ...place,
        ...(community ? { community: true } : {}),
        ...(label ? { name: label.name } : {}),
      },
      signal,
    );
    return (
      found && {
        key: scopedKey(
          community ? "community" : "thread",
          place.channelId,
          place.root,
        ),
        ...place,
        ...(community ? { community: true as const } : {}),
        ...found,
      }
    );
  }
  /** The community's current name and kind for a channel, if it lists it;
   * `useOpenedSession` gives them to a thread `find` returned. */
  channelLabel(agent: AgentKey, channelId: string) {
    return ownerLabel(this.reads(agent), channelId);
  }
  /** Whether the live session `key` is of a conversation its owner can read. */
  readableSession(agent: AgentKey, key: string) {
    // A standalone watch or timer run, keyed `type/id`, is the owner's own.
    if (!key.startsWith("[")) return true;
    try {
      const [channelId] = JSON.parse(key) as unknown[];
      return (
        channelId === COMMUNITY_SESSION ||
        (typeof channelId === "string" &&
          this.reads(agent)?.ownerReadable(channelId) === true)
      );
    } catch {
      return false;
    }
  }
  /** Whether the live session `key`'s details came only from requests in
   * channels its owner can read. */
  readableDetail(agent: AgentKey, key: string): boolean {
    // An execution target's sessions are its own runtime's to authorize.
    const remote = [...this.remote.values()].find(
      (entry) =>
        entry.agent === agent &&
        entry.runtime.sessions(agent).some((view) => view.key === key),
    );
    if (remote) return remote.runtime.readableDetail(agent, key);
    const reads = this.reads(agent);
    return [...(this.sources.get(`${agent}\n${key}`) ?? [])].every(
      (channelId) => reads?.ownerReadable(channelId) === true,
    );
  }
  /** The turns of `conversation` its owner can read. */
  readable(
    agent: AgentKey,
    conversation: Readonly<{ channelId: string; community?: true }>,
    turns: readonly TranscriptTurn[],
  ) {
    return ownerTurns(turns, this.reads(agent), conversation);
  }
  /** What each of the agent's threads started with. */
  prompts(agent: AgentKey) {
    return sessionPrompts(this.storage, "codex", agent);
  }
  /** `sessions` with each one's saved gateway launcher session id, when
   * present. */
  withLauncherSessionIds(agent: AgentKey, sessions: readonly SessionUsage[]) {
    const ids = new Map<string, string>();
    for (const saved of Object.values(this.localBindings(agent))) {
      const binding = parseBinding(saved.gateway);
      if (binding) ids.set(saved.threadId, binding.client_session_id);
    }
    return withLauncherSessionIds(sessions, ids);
  }
  protected storageKey(
    scope: string,
    agent: AgentKey,
    sessionKey = this.targetKey,
  ) {
    // Resume restores the persisted tool schema, so a binding from before a
    // tool change starts fresh. v5 added channel and member management; v6
    // added the shared session tools; v7 added shared notes; v8 added agent
    // creation and changes; v9 added Attention delivery; v10 added plugin sources;
    // v11 added literal message keywords; v12 added self-handoff; v13 added
    // memory versions and search; v14 splits canvas into canvas_get and
    // canvas_set; v15 removes message keywords; v16 splits channel and
    // channels into the channel_* tools; v17 split members into the
    // member_* tools; v18 adds search and removes read's q; v19 replaces
    // solo_workspace_list with workspace_list and adds channel_move; v20
    // adds canvas versions; v21 adds workspace lookups; v22 adds
    // workspace_create, workspace_rename, workspace_remove and workspace_order.
    return `buzz.codex.sessions.v22:${scope}:${agent}${sessionKey ? `:session:${sessionKey}` : ""}`;
  }
  protected save(request: Request, entry: Entry, key: string, saved: Saved) {
    // Reinserted so the bounded set keeps the most recently used bindings.
    delete entry.saved[key];
    entry.saved[key] = saved;
    // Retain a bounded set of bindings; this never deletes Codex's own history.
    entry.saved = Object.fromEntries(Object.entries(entry.saved).slice(-200));
    const savedWrite = this.storage.set(
      entry.storageKey,
      JSON.stringify(entry.saved),
    );
    if (this.target) return savedWrite;
    void savedWrite.catch((error: unknown) =>
      this.status(
        request.agent.key,
        key,
        "Session could not be saved",
        message(error),
      ),
    );
  }
  /** Dates the binding now, when it takes in a message or ends a turn. */
  protected touch(request: Request, entry: Entry, key: string) {
    const saved = entry.saved[key];
    if (!saved) return;
    void Promise.resolve(
      this.save(request, entry, key, { ...saved, at: Date.now() }),
    ).catch((error) =>
      this.status(
        request.agent.key,
        key,
        "Session could not be saved",
        message(error),
      ),
    );

    for (const listener of this.listeners) listener();
  }
}
