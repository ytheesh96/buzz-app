// CodexRuntime methods: sessions. A layer of the class in runtime.ts.
import { COMMUNITY_SESSION } from "../../features/agent-harness/session-scope";
import type { AgentExecution } from "../../features/agents/execution";
import type { ProcessProtection } from "../../features/host/service";
import { routeFor } from "../../features/agents/model-routes";
import type { AgentKey } from "../../features/agents/membership";
import type { Agent, Models } from "../../features/agents/service";
import { readFile } from "../../buzz-mcp/app-client";
import type {
  SessionPlace,
  SessionControlAction,
  SessionState,
} from "../../features/agents/service";
import {
  resolveModel,
  resolveEffort,
  absoluteWorkspace,
  effortName,
  validWorkspace,
} from "./config";
import { listModels } from "./rpc";
import { controlTurn } from "../../features/agents/gateway/forwarding";
import { unattributedNotice } from "../../features/agents/gateway/route";
import { controlRoute, unattributed } from "./gateway";
import type { Request } from "./runtime-types";
import {
  scopedKey,
  resumable,
  continueSession,
  message,
} from "./runtime-helpers";
import { releaseThread } from "./runtime-mcp";
import { CodexRuntimeDelivery } from "./runtime-delivery";

export abstract class CodexRuntimeSessions extends CodexRuntimeDelivery {
  private controlKey(agent: Agent, place: SessionPlace) {
    return scopedKey(
      place.isolated ? "thread" : this.resolveConfig(agent.config).scope,
      place.channelId,
      place.root,
    );
  }
  sessionState(agent: Agent, place: SessionPlace): SessionState {
    const scope = this.reads(agent.key)?.scope;
    const remoteKey =
      scope &&
      this.executionKey(agent.key, scope, this.controlKey(agent, place));
    const remote = remoteKey ? this.remote.get(remoteKey) : undefined;
    const key = this.controlKey(agent, place);
    if (this.controls.compacting(`${agent.key}/${key}`)) return "compacting";
    if (remote?.runtime.sessionState(agent, place) === "compacting")
      return "compacting";
    if (this.controls.active(`${agent.key}/${key}`)) return "active";
    if (remote) return remote.runtime.sessionState(agent, place);
    if (remoteKey && this.opening.has(remoteKey)) return "active";
    return this.controls.active(`${agent.key}/${key}`) ||
      this.entries.get(agent.key)?.lanes.has(key)
      ? "active"
      : "idle";
  }
  session(
    agent: Agent,
    place: SessionPlace,
    action: SessionControlAction,
    reset?: (change: () => Promise<void>) => Promise<void>,
  ) {
    const abort = new AbortController();
    const pending = {
      abort,
      done: this.changeSession(agent, place, action, abort.signal, reset),
    };
    const actions = this.actions.get(agent.key) ?? new Set();
    this.actions.set(agent.key, actions);
    actions.add(pending);
    return pending.done.finally(() => {
      actions.delete(pending);
      if (!actions.size) this.actions.delete(agent.key);
    });
  }
  private async changeSession(
    agent: Agent,
    place: SessionPlace,
    action: SessionControlAction,
    lifetime: AbortSignal,
    reset?: (change: () => Promise<void>) => Promise<void>,
  ): Promise<void> {
    const reads = this.reads(agent.key);
    const remote = await this.inspect?.(agent.key);
    lifetime.throwIfAborted();
    if (reads && remote) {
      const conversation = this.controlKey(agent, place);
      const key = this.executionKey(agent.key, reads.scope, conversation);
      if (action === "interrupt") {
        if (this.controls.interrupt(`${agent.key}/${conversation}`)) return;
        const pending = this.opening.get(key);
        if (pending) {
          pending.abort.abort();
          return;
        }
        const held = this.remote.get(key);
        if (held && !held.execution.signal.aborted)
          await held.runtime.session(agent, place, action);
        return;
      }
      if (this.sessionState(agent, place) !== "idle")
        throw new Error("Wait for the active turn to finish first.");
      if (action === "new")
        return this.controls.run(
          `${agent.key}/${conversation}`,
          action,
          async () => {
            const change = async () => {
              await this.storage.set(
                key,
                JSON.stringify({ key: crypto.randomUUID(), intent: "new" }),
              );
              this.inventoryReads.delete(agent.key);
              this.inventories.set(
                agent.key,
                (this.inventories.get(agent.key) ?? []).filter(
                  (row) => row.key !== conversation,
                ),
              );
              this.inventoryVersions.set(
                agent.key,
                this.conversationVersion(agent.key) + 1,
              );
              const prior = this.remote.get(key);
              this.remote.delete(key);
              prior?.runtime.dispose();
              if (prior)
                await this.disposeExecution(agent.key, prior.execution);
              this.views.set(
                agent.key,
                [...this.remote.values()]
                  .filter((entry) => entry.agent === agent.key)
                  .flatMap((entry) => entry.runtime.sessions(agent.key)),
              );
              for (const listener of this.listeners) listener();
            };
            await (reset ? reset(change) : change());
          },
        );
      if ((await this.storage.read(key)) === null) {
        throw new Error("There is no session here to compact yet.");
      }
      const runtime = await this.connection(
        agent.key,
        reads.scope,
        conversation,
        lifetime,
      );
      return runtime.session(agent, place, action);
    }
    if (!reads) throw new Error("Connect to the agent's community first.");
    const key = this.controlKey(agent, place);
    const control = `${agent.key}/${key}`;
    const entry = this.entry(agent.key, reads.scope);
    if (action === "interrupt") {
      if (this.controls.interrupt(control)) return;
      if (key === scopedKey("community", ""))
        for (const request of entry.waiting)
          if (request.settings.scope === "community") {
            request.current = () => false;
            request.answered(true);
          }
      const active = entry.lanes.get(key)?.active;
      if (active) await this.interrupt(entry, key, active.reply);
      return;
    }
    if (this.sessionState(agent, place) !== "idle")
      throw new Error("Wait for the active turn to finish first.");
    return this.controls.run(control, action, async (cancel) => {
      const signal = AbortSignal.any([entry.abort.signal, cancel, lifetime]);
      signal.throwIfAborted();
      const saved = entry.saved[key];
      if (action === "new") {
        const change = async () => {
          if (!saved) return;
          delete entry.saved[key];
          try {
            await this.storage.set(
              entry.storageKey,
              JSON.stringify(entry.saved),
            );
          } catch (error) {
            entry.saved[key] = saved;
            throw error;
          }
          this.forget(agent.key, key);
          return;
        };
        await (reset ? reset(change) : change());
        return;
      }
      if (agent.protection && !this.handle(agent.key)?.protection)
        throw new Error("The protected agent has no live policy binding");
      const thread = resumable(saved, this.handle(agent.key)?.protection);
      if (!thread) throw new Error("There is no session here to compact yet.");
      // Codex uses its configured provider. The route only gates attribution.
      const control = controlRoute(this.routes, agent.key);
      let notice =
        control?.kind === "blocked"
          ? unattributedNotice(control.route.reason)
          : undefined;
      const routing = this.route(this.handle(agent.key));
      if (routing) await routing;
      const server = this.open(this.handle(agent.key));
      const rpc = await server.opening;
      const configured = this.resolveConfig(agent.config);
      const settings = place.isolated
        ? { ...configured, scope: "thread" as const }
        : configured;
      const conversation = {
        channelId: place.channelId,
        ...(settings.scope === "channel" || !place.root
          ? {}
          : { root: place.root }),
      };
      const { cwd: workspace, home } = await this.conversationPlace(
        reads.scope,
        agent.key,
        conversation,
        settings,
      );
      if (workspace !== thread.workspace)
        throw new Error(
          "The workspace changed. Send a message to start its session first.",
        );
      await rpc.confirmThreadReleased(thread.threadId);
      signal.throwIfAborted();
      const prepared = await this.prepare(
        rpc,
        agent,
        settings,
        workspace,
        {},
        undefined,
        home,
        conversation,
      );
      const { bridge } = prepared;
      let { params } = prepared;
      // Through the gateway where the agent's turns go, under the control's
      // own context and the thread's Buzz session.
      const gateway =
        control?.kind === "eligible" ? control.gateway : undefined;
      const headed = this.gatewayParams(prepared, gateway);
      if (gateway && !headed) notice = this.unheaded();
      try {
        if (gateway && headed) {
          const bound = continueSession(gateway.route, thread.gateway);
          if (bound.persist) {
            // Keep the in-memory binding for this session and let the next
            // turn retry the write if the local store is temporarily unavailable.
            entry.saved[key] = { ...thread, gateway: bound.binding };
            try {
              await this.storage.set(
                entry.storageKey,
                JSON.stringify(entry.saved),
              );
            } catch {
              notice = "Codex's Buzz session could not be saved.";
            }
          }
          const routed = headed(
            bound.binding,
            controlTurn(place, settings.scope),
          );
          // Without its context, compaction still runs.
          if (routed.ok) params = routed.value;
          else notice = unattributed(routed.message);
        }
        signal.throwIfAborted();
        bridge?.bind(thread.threadId);
        await rpc.request("thread/resume", {
          ...params,
          threadId: thread.threadId,
          excludeTurns: true,
        });
        signal.throwIfAborted();
        await this.compact(rpc, signal, thread.threadId, agent.key, key);
        this.status(agent.key, key, "Idle", notice);
      } catch (error) {
        this.status(
          agent.key,
          key,
          signal.aborted ? "Interrupted" : "Needs attention",
          message(error),
        );
        throw error;
      } finally {
        await bridge?.close();
        await releaseThread(rpc, thread.threadId).catch(() => undefined);
      }
    });
  }
  preview(agent: Agent): Promise<Models> {
    const handle = this.handle(agent.key);
    if (handle?.protection) this.assertRetired(agent.key, true);
    if (agent.protection && !handle?.protection)
      throw new Error("The protected agent has no live policy binding");
    handle?.protection?.assertAvailable();
    const settings = this.resolveConfig(agent.config);
    // A saved route is current only while a router offers it.
    const routed = routeFor("codex", settings.model) !== undefined;
    const key = JSON.stringify([
      settings.model,
      settings.effort,
      handle?.protection?.key,
      routed,
    ]);
    const existing = this.previews.get(agent.key);
    if (existing?.key === key) return existing.ready;
    const ready = Promise.resolve().then(async () => {
      const binding = await this.inspect?.(agent.key);
      if (this.disposed) throw new Error("Codex runtime is disposed");
      if (this.previews.get(agent.key) !== entry)
        throw new Error("Codex model preview is retired");
      if (binding) {
        const remote = this.resolveConfig(agent.config, true);
        return {
          current: remote.model,
          sendDefaults: true,
          models: remote.model
            ? [{ id: remote.model, label: remote.model, efforts: [] }]
            : [],
        };
      }
      const routing = this.route(handle);
      if (routing) {
        await routing;
        if (this.previews.get(agent.key) !== entry)
          throw new Error("Codex model preview is retired");
      }
      const server = this.open(handle);
      const rpc = server.rpc;
      await server.opening;
      const models = await listModels(rpc);
      const model = resolveModel(settings.model, models);
      const offered = models.map((row) => {
        const efforts = row.supportedReasoningEfforts.map(
          ({ reasoningEffort: id }) => ({ id, label: effortName(id) }),
        );
        // As a run picks it: the configured effort if the model has it.
        const effort = resolveEffort(row, settings.effort);
        return {
          id: row.model,
          label: row.displayName || row.model,
          efforts,
          ...(effort ? { effort } : {}),
        };
      });
      // A configured model this Codex does not list still leaves the
      // listed ones to pick, so the picker stays.
      // A saved route is the current choice; the agents service lists it.
      // One no router offers runs on Codex's default, which is current.
      if (routed)
        return { current: settings.model, models: offered, sendDefaults: true };
      return !model || models.some((row) => row.model === model)
        ? { current: model ?? "", models: offered, sendDefaults: true }
        : {
            current: model,
            sendDefaults: true,
            models: [{ id: model, label: model, efforts: [] }, ...offered],
          };
    });
    const entry = { key, ready };
    this.previews.set(agent.key, entry);
    void ready.catch(() => {
      if (this.previews.get(agent.key) === entry)
        this.previews.delete(agent.key);
    });
    return ready;
  }

  /** A file as the agent's turns read one here: in its saved workspace. On
   * an execution target only a conversation's session can read it. */
  async workspaceFile(agent: Agent, path: string, signal: AbortSignal) {
    if (this.target || (await this.inspect?.(agent.key)))
      throw new Error(
        `This agent reads files only in a conversation on its execution target, not ${path}`,
      );
    const saved = this.resolveConfig(agent.config).workspace;
    if (!validWorkspace(saved))
      throw new Error(
        "Choose an absolute workspace path or ~/.buzz in Codex settings first.",
      );
    const workspace = await this.workspace(saved);
    return this.readAt(workspace, path, signal);
  }
  /** A file under `cwd`; a protected agent's through its protected read. */
  protected async readAt(
    cwd: string,
    path: string,
    signal: AbortSignal,
    protection?: ProcessProtection,
  ) {
    if (protection) return readFile(this.spawn, cwd, path, signal, protection);
    signal.throwIfAborted();
    const bytes = await this.home.readFile(path, cwd);
    signal.throwIfAborted();
    return bytes;
  }
  protected async workspace(path: string) {
    if (this.target) return this.target.resolveDirectory(this.target.workspace);
    if (absoluteWorkspace(path)) return path;
    const workspace = await this.home.resolveWorkspace(path).catch(() => "");
    if (!absoluteWorkspace(workspace))
      throw new Error(`Could not resolve the Codex workspace ${path}.`);
    return workspace;
  }
  /** Copies `threadId` from the user's Codex home, if it is there. */
  protected async adopt(threadId: string) {
    if (this.target || !this.launcher) return;
    await this.launcher.adopt(threadId).catch(() => undefined);
  }
  protected status(agent: AgentKey, key: string, status: string, detail = "") {
    // A stopped agent's draining turns don't bring its sessions back.
    if (!this.entries.has(agent)) return;
    const views = this.sessions(agent);
    const view = { key, status, detail: detail.slice(0, 4000) };
    const last = views.at(-1);
    // An identical view can still expose a saved binding or new source.
    if (
      views.length <= 32 &&
      this.listingIsCurrent() &&
      last?.key === key &&
      last.status === view.status &&
      last.detail === view.detail &&
      !this.viewsWithNewSources.has(last)
    )
      return;
    const others = views.filter((other) => other.key !== key);
    this.views.set(agent, [...others.slice(-31), view]);
    // The session list uses the order of saved conversations. An existing
    // view with the same status affects it only if another view is evicted.
    this.announce(
      views.length <= 32 &&
        views.find((other) => other.key === key)?.status === status,
    );
  }
  protected announce(detailOnly = false) {
    this.announcedListing = this.listing;
    const prior = this.detailOnly;
    this.detailOnly = detailOnly;
    try {
      for (const listener of this.listeners) listener();
    } finally {
      this.detailOnly = prior;
    }
  }
  protected source(agent: AgentKey, key: string, request: Request) {
    // A standalone wake has no channel to authorize.
    if (request.conversation.channelId === COMMUNITY_SESSION) return;
    const id = `${agent}\n${key}`;
    const sources = this.sources.get(id) ?? new Set<string>();
    if (!sources.has(request.conversation.channelId)) {
      const view = this.sessions(agent).find((view) => view.key === key);
      if (view) this.viewsWithNewSources.add(view);
    }
    sources.add(request.conversation.channelId);
    this.sources.set(id, sources);
  }
  /** Stops listing `key`'s session. */
  protected forget(agent: AgentKey, key: string) {
    this.sources.delete(`${agent}\n${key}`);
    const views = this.sessions(agent);
    if (!views.some((view) => view.key === key)) return;
    this.views.set(
      agent,
      views.filter((view) => view.key !== key),
    );
    for (const listener of this.listeners) listener();
  }
  protected disposeExecution(
    agent: AgentKey,
    execution: AgentExecution,
    retry = false,
  ) {
    const disposals = this.disposals.get(agent) ?? new Map();
    const prior = disposals.get(execution);
    if (prior && (!retry || !prior.failed)) return prior.done;
    const disposal = { done: Promise.resolve(), failed: false };
    this.disposals.set(agent, disposals);
    disposals.set(execution, disposal);
    disposal.done = Promise.resolve()
      .then(() => execution.dispose())
      .then(
        () => {
          disposals.delete(execution);
          if (!disposals.size) this.disposals.delete(agent);
        },
        (error) => {
          disposal.failed = true;
          throw error;
        },
      );
    return disposal.done;
  }
}
