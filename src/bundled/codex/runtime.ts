import type { AgentExecutionSession } from "../../features/agents/execution";
import type { AgentKey } from "../../features/agents/membership";
import { CodexExecution } from "./execution";
import { CodexRuntimeVoice } from "./runtime-voice";

export { HANDOVER_MS, shouldResetCodexThread } from "./runtime-helpers";
export { codexStep, programs } from "./runtime-steps";
export type { SavedConversation, SessionView } from "./runtime-types";

/** Local agents share one app-server. Each remote session owns its server.
 * Each conversation carries its agent's workspace, instructions and tools.
 * Tool calls find their agent by thread and turn.
 *
 * The class is split by area into a chain of abstract classes, each extending
 * the one before it:
 * - `runtime-core.ts`
 * - `runtime-tools.ts`
 * - `runtime-interrupts.ts`
 * - `runtime-servers.ts`
 * - `runtime-delivery.ts`
 * - `runtime-sessions.ts`
 * - `runtime-conversations.ts`
 * - `runtime-threads.ts`
 * - `runtime-standalone.ts`
 * - `runtime-execute.ts`
 * - `runtime-voice.ts`
 *
 * `runtime-core.ts` holds every field and the constructor. Each later file
 * adds one group of methods. Core declares the methods it calls from later
 * files as `abstract`. `connection` stays here because it constructs a
 * `CodexRuntime`. */
export class CodexRuntime extends CodexRuntimeVoice {
  protected async connection(
    agent: AgentKey,
    scope: string,
    conversation: string,
    signal?: AbortSignal,
  ): Promise<CodexRuntime> {
    if (this.disposed) throw new Error("Codex runtime is disposed");
    if (!this.execution || !(await this.inspect?.(agent))) return this;
    const key = this.executionKey(agent, scope, conversation);
    const held = this.remote.get(key);
    if (held && !held.execution.signal.aborted) return held.runtime;
    const pending = this.opening.get(key);
    if (pending) return pending.ready;
    const abort = new AbortController();
    const cancel = () => abort.abort(signal?.reason);
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    const lifetime = abort.signal;
    const ready = (async () => {
      const stored = this.sessionRecord(
        (await this.storage.read(key)) ??
          (await this.storage.add(
            key,
            JSON.stringify({ key: crypto.randomUUID(), intent: "new" }),
          )),
      );
      const sessionKey = stored.key;
      lifetime.throwIfAborted();
      const savedKey = this.storageKey(scope, agent, sessionKey);
      const saved = this.load(
        savedKey,
        await this.storage.read(savedKey),
        true,
      );
      const session: AgentExecutionSession = {
        key: sessionKey,
        intent: stored.intent,
        signal: lifetime,
      };
      const execution = await this.execution?.(agent, session);
      if (this.disposed || lifetime.aborted) {
        if (execution) await this.disposeExecution(agent, execution);
        throw new Error("Codex runtime is retired");
      }
      if (!execution) return this;
      try {
        if (stored.intent === "new")
          await this.storage.set(
            key,
            JSON.stringify({ key: sessionKey, intent: "existing" }),
          );
        lifetime.throwIfAborted();
        execution.signal.throwIfAborted();
      } catch (error) {
        await this.disposeExecution(agent, execution);
        throw error;
      }
      const transport = new CodexExecution(execution);
      const runtime = new CodexRuntime(
        transport.spawn,
        (key) => (key === agent ? this.reads(key) : undefined),
        this.core,
        this.storage,
        (raw) => ({
          ...this.resolveConfig(raw, true),
          workspace: execution.workspace,
        }),
        this.added,
        () => "",
        this.hooks && { serve: transport.serve, run: this.hooks.run },
        undefined,
        execution,
        undefined,
        sessionKey,
        undefined,
        undefined,
        undefined,
        this.readyReads,
      );
      const update = () => {
        this.views.set(
          agent,
          [...this.remote.values()]
            .filter((entry) => entry.agent === agent)
            .flatMap((entry) => entry.runtime.sessions(agent)),
        );
        this.announce(runtime.detailOnly);
      };
      runtime.entry(agent, scope, saved);
      runtime.listingIsCurrent = this.listingIsCurrent;
      runtime.subscribe(update);
      this.remote.set(key, { agent, runtime, execution });
      this.listing++;
      execution.signal.addEventListener(
        "abort",
        () => {
          runtime.dispose();
          update();
        },
        { once: true },
      );
      return runtime;
    })();
    this.opening.set(key, { agent, abort, ready });
    for (const listener of this.listeners) listener();
    try {
      return await ready;
    } finally {
      signal?.removeEventListener("abort", cancel);
      if (this.opening.get(key)?.ready === ready) this.opening.delete(key);
      for (const listener of this.listeners) listener();
    }
  }
}
