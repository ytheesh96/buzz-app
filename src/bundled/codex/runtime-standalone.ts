// CodexRuntime methods: standalone. A layer of the class in runtime.ts.
import {
  COMMUNITY_SESSION,
  abortable,
} from "../../features/agent-harness/session-scope";
import type { openHookBridge } from "./hook-bridge";
import type { StandaloneTurn, TurnResult } from "../../features/agents/service";
import type { EventData } from "../../features/relay/events";
import { validWorkspace } from "./config";
import { turnContext } from "./prompt";
import { bindSession } from "../../features/agents/gateway/contract";
import { unattributed } from "./gateway";
import type { TextRequest, Once } from "./runtime-types";
import {
  scopedKey,
  message,
  laneFor,
  input,
  follow,
  dynamicTools,
} from "./runtime-helpers";
import { startups, bindStartup, mcpContext } from "./runtime-mcp";
import { CodexRuntimeThreads } from "./runtime-threads";
import type { CodexRuntime } from "./runtime";

export abstract class CodexRuntimeStandalone extends CodexRuntimeThreads {
  /** Runs an unaddressed wake without a default posting destination. Community
   * scope retains it in the shared session; other scopes use an ephemeral
   * thread. Asks for its prompt when admitted and logs failures without posting. */
  async runOnce(
    turn: StandaloneTurn,
    published?: () => void,
  ): Promise<TurnResult> {
    let answered = false;
    try {
      const result = await this.standalone(turn, false, () => {
        answered = true;
        published?.();
      });
      return answered ? { ok: true } : result;
    } catch (error) {
      if (answered) return { ok: true };
      throw error;
    }
  }
  private async standalone(
    { delivery, key, signal: turnSignal, prompt }: StandaloneTurn,
    reserved = false,
    published = () => {},
  ): Promise<TurnResult> {
    if (this.disposed) throw new Error("Codex runtime is disposed");
    if (this.resolveConfig(delivery.config).scope === "community" && !reserved)
      return this.controls.wake(
        `${delivery.agent.key}/${scopedKey("community", COMMUNITY_SESSION)}`,
        turnSignal,
        (signal) =>
          this.standalone({ delivery, key, signal, prompt }, true, published),
      );
    const { agent } = delivery;
    const reads = this.reads(agent.key);
    if (!reads)
      return { ok: false, error: "Connect to the agent's community first" };
    const { scope } = reads;
    const settings = this.resolveConfig(delivery.config);
    if (settings.scope === "community") {
      const key = scopedKey(settings.scope, COMMUNITY_SESSION);
      if (this.execution && (await this.inspect?.(agent.key))) {
        const runtime = await this.connection(
          agent.key,
          scope,
          key,
          turnSignal,
        );
        return runtime.runOnce(
          { delivery, key, signal: turnSignal, prompt },
          published,
        );
      }
      if (this.disposed) throw new Error("Codex runtime is disposed");
      const entry = this.entry(agent.key, scope);
      const lane = laneFor(entry, key, true);
      let outcome: TurnResult = { ok: true };
      const request: TextRequest = {
        scope,
        agent,
        settings,
        team: delivery.team ?? "",
        current: () => !turnSignal.aborted && delivery.current(),
        unaddressed: { prompt, signal: turnSignal },
        activityScope: COMMUNITY_SESSION,
        conversation: {
          channelId: COMMUNITY_SESSION,
          name: "Community",
          community: true,
        },
        event: {
          id: crypto.randomUUID(),
          pubkey: agent.pubkey,
          kind: 9,
          content: "",
          created_at: Date.now() / 1000,
          tags: [],
        } as EventData,
        ...(delivery.synced ? { synced: delivery.synced } : {}),
        ...(delivery.gateway ? { gateway: delivery.gateway } : {}),
        ...(delivery.gatewayFallback
          ? { gatewayFallback: delivery.gatewayFallback }
          : {}),
        answered(stopped) {
          if (request.finalDelivery === true) published();
          else if (stopped) outcome = { ok: false, error: "Codex was stopped" };
        },
        failActivity(error) {
          if (error !== "Codex ended without a final reply")
            outcome = { ok: false, error };
        },
      };
      entry.waiting.add(request);
      this.source(agent.key, key, request);
      try {
        const handoff = this.controls.deliver(
          `${agent.key}/${key}`,
          async () => {},
        );
        const job = this.start(
          request,
          key,
          lane,
          entry,
          handoff.done.then(() => true),
        );
        await abortable(Promise.all([handoff.done, job]), turnSignal);
      } catch (error) {
        return { ok: false, error: message(error) };
      } finally {
        entry.waiting.delete(request);
      }
      return outcome;
    }
    if (this.execution && (await this.inspect?.(agent.key))) {
      const conversation = `once:${crypto.randomUUID()}`;
      const storageKey = this.executionKey(agent.key, scope, conversation);
      let runtime: CodexRuntime | undefined;
      try {
        runtime = await this.connection(
          agent.key,
          scope,
          conversation,
          turnSignal,
        );
        return await runtime.runOnce({
          delivery,
          key,
          signal: turnSignal,
          prompt,
        });
      } finally {
        this.remote.delete(storageKey);
        runtime?.dispose();
        if (runtime?.target)
          await this.disposeExecution(agent.key, runtime.target);
        await this.storage.set(storageKey, null);
      }
    }
    if (this.disposed) throw new Error("Codex runtime is disposed");
    if (turnSignal.aborted)
      return { ok: false, error: message(turnSignal.reason) };
    const entry = this.entry(agent.key, scope);

    const team = delivery.team ?? "";
    if (entry.abort.signal.aborted)
      return { ok: false, error: "Codex was stopped" };
    if (!validWorkspace(settings.workspace))
      return {
        ok: false,
        error:
          "Choose an absolute workspace path or ~/.buzz in Codex settings first.",
      };
    await entry.after;
    if (entry.abort.signal.aborted)
      return { ok: false, error: "Codex was stopped" };
    const signal = AbortSignal.any([entry.abort.signal, turnSignal]);
    const routing = this.routed(agent, signal);
    if (routing) await routing;
    if (entry.abort.signal.aborted)
      return { ok: false, error: "Codex was stopped" };
    if (turnSignal.aborted)
      return { ok: false, error: message(turnSignal.reason) };
    const server = this.open(agent);
    /** Why this turn ran without the Buzz context, for its Activity status. */
    let notice = delivery.gatewayFallback?.notice;
    let release!: () => void;
    const once: Once = {
      finished: false,
      signal,
      workspace: settings.workspace,
      agent,
      scope,
      released: new Promise((resolve) => {
        release = resolve;
      }),
    };
    const followed = follow(server.rpc, signal, once);
    entry.onces.add(once);
    let hookBridge: Awaited<ReturnType<typeof openHookBridge>> | undefined;
    try {
      const rpc = await server.opening;
      signal.throwIfAborted();
      const workspace = await this.workspace(settings.workspace);
      signal.throwIfAborted();
      once.workspace = workspace;
      const prepared = await this.prepare(
        rpc,
        agent,
        settings,
        workspace,
        {},
        delivery.synced,
      );
      const { model, effort, summary, bridge } = prepared;
      let { params } = prepared;
      hookBridge = bridge;
      // Through the gateway when Codex's configuration goes there, in a
      // Buzz session of its own: the thread is never resumed or saved.
      const headed = this.gatewayParams(prepared, delivery.gateway);
      if (!headed && delivery.gateway) notice = this.unheaded();
      if (headed && delivery.gateway) {
        const bound = bindSession(
          delivery.gateway.route,
          undefined,
          "standalone",
        );
        if (!bound.ok) throw new Error(bound.message);
        const routed = headed(bound.binding, delivery.gateway.turn);
        if (routed.ok) params = routed.value;
        else notice = unattributed(routed.message);
      }
      const text = await prompt();
      if (text === undefined) return { ok: true };
      const memory = await this.core(agent.key, signal);
      signal.throwIfAborted();
      const started = await rpc.request<{ thread: { id: string } }>(
        "thread/start",
        {
          ...params,
          ephemeral: true,
          dynamicTools: dynamicTools(this.added()),
        },
      );
      once.threadId = started.thread.id;
      bridge?.bind(once.threadId);
      server.threads.set(once.threadId, agent.key);
      bindStartup(rpc, once.threadId, agent.pubkey, prepared.mcp);
      const mcp = await mcpContext(rpc, once.threadId, signal);
      signal.throwIfAborted();
      if (!delivery.current()) return { ok: true };
      const turnStarted = await rpc.request<{ turn: { id: string } }>(
        "turn/start",
        {
          threadId: once.threadId,
          input: input(text),
          model,
          effort,
          ...summary,
          additionalContext: {
            ...turnContext(
              agent,
              settings,
              team,
              memory,
              this.repositories(scope),
            ),
            ...mcp,
          },
        },
      );
      once.turnId ??= turnStarted.turn.id;
      this.status(agent.key, key, "Working", notice);
      const status = await followed.completed;
      if (status === "interrupted") {
        this.status(agent.key, key, "Interrupted", notice);
        return { ok: false, error: "Codex’s turn was interrupted" };
      }
      // A finished wake leaves nothing to show; a failed one stays listed,
      // as does one that ran without the gateway it routes through.
      if (notice) this.status(agent.key, key, "Idle", notice);
      else this.forget(agent.key, key);
      return { ok: true };
    } catch (error) {
      if (!once.finished && once.threadId && once.turnId)
        await server.rpc
          .request("turn/interrupt", {
            threadId: once.threadId,
            turnId: once.turnId,
          })
          .catch(() => server.rpc.close("turn interrupt"));
      this.status(agent.key, key, "Needs attention", message(error));
      return { ok: false, error: message(error) };
    } finally {
      await hookBridge?.close();
      once.finished = true;
      followed.stop();
      const { threadId } = once;
      // Nothing resumes the thread, so the shells it left are ended now.
      if (threadId && server.threads.get(threadId) === agent.key) {
        await this.terminals(server.rpc, threadId).catch(() => undefined);
        server.threads.delete(threadId);
        startups.get(server.rpc)?.delete(threadId);
        await server.rpc
          .request("thread/unsubscribe", { threadId })
          .catch(() => undefined)
          .finally(() => startups.get(server.rpc)?.delete(threadId));
      }
      entry.onces.delete(once);
      release();
    }
  }
}
