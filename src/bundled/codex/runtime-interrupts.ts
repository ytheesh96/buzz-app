// CodexRuntime methods: interrupts. A layer of the class in runtime.ts.
import { withTimeout } from "../../plugins/timeout";
import type { AgentKey } from "../../features/agents/membership";
import type { Delivery } from "../../features/agents/service";
import type { AppServer } from "./rpc";
import type {
  Entry,
  Request,
  Active,
  TextRequest,
  Lane,
  Next,
} from "./runtime-types";
import {
  message,
  follow,
  INTERRUPTED_TURN_COMPLETION_MS,
  STOP_LINGER_MS,
} from "./runtime-helpers";
import { CodexRuntimeTools } from "./runtime-tools";

export abstract class CodexRuntimeInterrupts extends CodexRuntimeTools {
  /** Drops a queued community request or stops the turn that took it in.
   * Stops of one turn share its interrupt, so one that fails cannot undo another. */
  protected interrupt(
    entry: Entry,
    key: string,
    request: Request,
    canStopWaiting = request.settings.scope === "community",
  ): Promise<void> {
    if (entry.waiting.has(request)) {
      if (!canStopWaiting)
        return Promise.reject(
          new Error("Codex has not started on this message yet"),
        );
      // Codex is still deciding on its steer: stop the turn it joins, or drop it.
      if (request.steering)
        return request.steering.then(() =>
          this.interrupt(entry, key, request, canStopWaiting),
        );
      request.current = () => false;
      request.answered(true);
      return Promise.resolve();
    }
    const active = entry.lanes.get(key)?.active;
    if (!active?.requests.includes(request) || active.finished)
      return Promise.resolve();
    active.stopped = true;
    active.tools.abort(new Error("The owner stopped the turn"));
    active.stopping ??= (async () => {
      try {
        await active.ready;
        if (active.finished || !active.threadId || !active.turnId) return;
        await active.rpc.request("turn/interrupt", {
          threadId: active.threadId,
          turnId: active.turnId,
        });
      } catch (error) {
        // A turn that did not stop still reports how it ends, and can be
        // stopped again.
        delete active.stopping;
        if (!active.finished) {
          active.stopped = false;
          active.tools = new AbortController();
        }
        throw error;
      }
    })();
    return active.stopping;
  }

  protected async interruptForVoice(entry: Entry, key: string, active: Active) {
    await this.interrupt(entry, key, active.reply);
    if (active.finished || !active.nativeCompleted) return;
    try {
      await withTimeout(
        active.nativeCompleted.catch(() => {}),
        "Codex did not finish the turn while opening the Huddle",
        INTERRUPTED_TURN_COMPLETION_MS,
      );
    } catch (error) {
      active.voiceRetirement = active.rpc.close();
      await active.voiceRetirement;
      throw error;
    }
  }

  /** A positive harness response transfers presentation, not execution or
   * success. Watches have no bubble; mentions in other threads keep theirs,
   * and a top-level chat is one scope. */
  protected acknowledgeActivity(
    active: Active,
    request: Request,
    steering = false,
  ) {
    if (request.step) {
      const scope = request.activityScope;
      const prior = active.activity.get(scope);
      if (prior === request) return;
      prior?.superseded?.();
      active.activity.set(scope, request);
    }
    request.acknowledged?.(steering ? { steering: true } : undefined);
  }

  protected async drainRejectedSpeech(
    rpc: AppServer,
    threadId: string,
    turnId: string,
  ) {
    // This turn cannot use the seat's signal: closing media aborts it.
    const followed = follow(rpc, undefined, {
      threadId,
      turnId,
      finished: false,
    });
    try {
      await this.drainInterruptedTurn(rpc, threadId, {
        id: turnId,
        completed: followed.completed,
      });
    } finally {
      followed.stop();
    }
  }

  protected async drainInterruptedTurn(
    rpc: AppServer,
    threadId: string,
    turn?: { id: string; completed: Promise<string> },
  ) {
    try {
      if (turn) {
        await rpc.request("turn/interrupt", { threadId, turnId: turn.id });
        await withTimeout(
          turn.completed,
          "Codex did not finish the interrupted turn",
          INTERRUPTED_TURN_COMPLETION_MS,
        );
      }
      await this.terminals(rpc, threadId, STOP_LINGER_MS);
    } catch {
      await rpc.close();
    }
  }

  /** Compacts thread `threadId`, which runs as a turn of its own on it. */
  protected async compact(
    rpc: AppServer,
    signal: AbortSignal,
    threadId: string,
    agent: AgentKey,
    key: string,
  ) {
    const turn: { threadId: string; turnId?: string; finished: boolean } = {
      threadId,
      finished: false,
    };
    // Keep following until the provider ends the turn, even if Interrupt is
    // clicked before its turn/started notification arrives.
    const followed = follow(rpc, new AbortController().signal, turn);
    let stopping: Promise<unknown> | undefined;
    const interrupt = () => {
      if (!signal.aborted || !turn.turnId || turn.finished) return;
      if (stopping) return;
      stopping = rpc
        .request("turn/interrupt", { threadId, turnId: turn.turnId })
        .catch(() => rpc.close("turn interrupt"));
    };
    const off = rpc.onMessage(interrupt);
    signal.addEventListener("abort", interrupt);
    try {
      signal.throwIfAborted();
      this.status(agent, key, "Compacting");
      await rpc.request("thread/compact/start", { threadId });
      const status = await followed.completed;
      signal.throwIfAborted();
      if (status !== "completed") throw new Error("Compaction was interrupted");
    } catch (error) {
      await rpc
        .request("thread/unsubscribe", { threadId })
        .catch(() => rpc.close("thread unsubscribe"));
      throw error;
    } finally {
      signal.removeEventListener("abort", interrupt);
      off();
      followed.stop();
    }
  }

  protected start(
    request: TextRequest,
    key: string,
    lane: Lane,
    entry: Entry,
    admitted?: Promise<boolean>,
  ) {
    const current = lane;
    let began!: (active?: Active) => void;
    const next: Next = {
      request,
      began: new Promise((resolve) => (began = resolve)),
      steering: Promise.resolve(),
      begin: (active) => {
        next.begin = () => {};
        if (active) next.active = active;
        current.queued.splice(current.queued.indexOf(next), 1);
        began(active);
      },
    };
    current.queued.push(next);
    const job = lane.tail
      .catch(() => undefined)
      .then(async () => {
        const ready = admitted ? await admitted : true;
        // A server-started voice turn can arrive after this job was queued.
        while (current.active || current.voice?.rejectedSpeechClosing)
          await (current.active?.released ??
            current.voice?.rejectedSpeechClosing);
        entry.waiting.delete(request);
        if (!ready) return;
        if (entry.abort.signal.aborted) {
          request.failActivity("Codex was stopped");
          return;
        }
        if (request.current && !request.current()) {
          request.answered();
          return;
        }
        // Its model route chooses as the turn begins; messages behind it
        // steer in on that choice.
        if (request.route) {
          let chosen: Awaited<ReturnType<NonNullable<Delivery["route"]>>>;
          try {
            chosen = await request.route();
          } finally {
            delete request.route;
          }
          if (!chosen) {
            request.answered(true);
            return;
          }
          if (chosen.model) request.model = chosen.model;
          if (chosen.effort) request.effort = chosen.effort;
          if (entry.abort.signal.aborted) {
            request.failActivity("Codex was stopped");
            return;
          }
          if (request.current && !request.current()) {
            request.answered();
            return;
          }
        }
        try {
          await entry.after;
          // A rerun waits for the retired Huddle seat to let go of the lane.
          while (await this.execute(request, key, current, entry, next))
            await current.voice?.rejectedSpeechClosing;
        } catch (error) {
          request.failActivity(message(error));
          throw error;
        }
      })
      // Messages that joined a turn that never began queue on their own.
      .finally(() => next.begin());
    lane.tail = job;
    this.status(request.agent.key, key, "Starting");
    // Agents can deliver follow-ups and other conversations immediately.
    void job
      .catch(async (error) => {
        entry.waiting.delete(request);
        request.failActivity(message(error));
        const reason = `Codex could not start: ${message(error)}.`;
        this.status(request.agent.key, key, "Needs attention", reason);
        await this.publish(request, reason).catch((failure) =>
          console.error("Codex could not publish its failure", failure),
        );
      })
      .finally(() => {
        if (
          current.tail === job &&
          !current.active &&
          !current.voice &&
          !current.voiceOpening
        ) {
          entry.lanes.delete(key);
          if (this.entries.get(request.agent.key) !== entry) return;
          if (
            this.sessions(request.agent.key).find((view) => view.key === key)
              ?.status === "Starting"
          )
            this.status(request.agent.key, key, "Idle");
          else for (const listener of this.listeners) listener();
        }
      });
    return job;
  }
}
