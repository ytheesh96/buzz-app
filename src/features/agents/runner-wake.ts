// AgentRunners methods: wake. A layer of the class in runner.ts.
import type { Agent, Trigger, Agents } from "./types";
import type { RelayEvent } from "../relay/events";
import {
  type PluginTrigger,
  placeOf,
  turnChannel,
  unframed,
} from "../agent-harness/plugin-wake";
import {
  addressedTo,
  type AttentionObject,
  sourceSignature,
} from "./attention";
import type { AgentKey } from "./membership";
import { setAttention } from "./store";
import type {
  Job,
  MentionDelivery,
  WakeOutcome,
  WakeDropReason,
} from "./runner-types";
import { remember } from "./runner-helpers";
import { AgentRunnersWakes } from "./runner-wakes";

export abstract class AgentRunnersWake extends AgentRunnersWakes {
  /** A terminal producer retains its registration until every queued turn settles. */
  async completeSource(
    key: AgentKey,
    object: AttentionObject,
    revision: string | undefined,
  ) {
    let remove = false;
    // Its completion is saved here first, as run state: a removal that its
    // attention's store then refuses never runs the producer again.
    await this.host.change(key, (record) => {
      if (record.attention[object.slug] !== object) return record;
      const pending =
        [...this.sourceJobs].some(
          ([job, agent]) => agent === key && job.matched?.object === object,
        ) ||
        this.runners
          .get(key)
          ?.queues.watch.some((job) => job.matched?.object === object);
      remove = !pending && !this.failedSources.has(object);
      return {
        ...record,
        sourceRuns: {
          ...record.sourceRuns,
          [object.slug]: sourceSignature(object),
        },
      };
    });
    if (remove)
      await this.host.change(
        key,
        (record) =>
          record.attention[object.slug] === object
            ? setAttention(record, object.slug, null)
            : record,
        false,
        { slug: object.slug, head: revision },
      );
  }
  /** Wakes the agent's runner, as when the changes its timers wait for are
   * saved: one due meanwhile starts now, not at the next tick. */
  wake(key: AgentKey) {
    const runner = this.runners.get(key);
    if (!runner) return;
    this.admit(runner);
    void this.drain(runner);
  }
  /** Queues a plugin's wake in the agent's mention lane. Throws when this
   * copy does not run the agent, or the lane is full. */
  /** Delivers one of the owner's own messages to the agent as if the owner
   * had tagged it: an ordinary mention from then on, placed like any other.
   * Nothing is published. The caller checked the event is the owner's,
   * signed. */
  deliverMention(
    key: AgentKey,
    event: RelayEvent,
    channelId: string,
    note: string | undefined,
  ): MentionDelivery {
    const runner = this.runners.get(key);
    const agent = this.host.ready(key);
    if (!runner || !this.runs(key) || !agent)
      return { status: "dropped", reason: "unavailable" };
    if (event.pubkey !== agent.owner)
      return { status: "dropped", reason: "not-owner" };
    if (addressedTo(event, agent.pubkey))
      return { status: "dropped", reason: "tagged" };
    if (runner.mentioned.has(event.id) || runner.delivered.has(event.id))
      return { status: "dropped", reason: "delivered" };
    // Even when a watch already woke it for this message: like a tag, the
    // mention is owed a reply, which a watch turn never is.
    const queued = this.enqueue(runner, {
      trigger: { type: "mention", event },
      channelId,
      ...(note ? { note } : {}),
    });
    // Refused: a later try may still deliver it.
    if (!queued) {
      runner.mentioned.delete(event.id);
      return { status: "dropped", reason: "busy" };
    }
    remember(runner.delivered, event.id);
    return { status: "delivered" };
  }
  /** Where an addressed turn lives, by `placeOf`; undefined when it has no
   * conversation, or the channel's kind can't be read and the harness is
   * left to decide by the same rule. */
  protected async placeTurn(
    agent: Agent,
    job: Job,
    placement: import("./mention-placement").MentionPlacement | undefined,
    signal: AbortSignal,
  ) {
    const { trigger } = job;
    if (
      trigger.type !== "mention" &&
      trigger.type !== "plugin" &&
      trigger.type !== "attention"
    )
      return undefined;
    const channel = turnChannel(
      trigger,
      job.channelId ? { channelId: job.channelId } : {},
    );
    if (!channel) return undefined;
    signal.throwIfAborted();
    const flat = this.host.flatChannel?.(agent, channel);
    return flat === undefined
      ? undefined
      : placeOf(trigger, channel, flat, placement);
  }
  wakeIn(key: AgentKey, trigger: PluginTrigger) {
    const runner = this.runners.get(key);
    if (!runner || !this.runs(key) || !this.host.ready(key))
      throw new Error("This copy of Buzz does not run that agent");
    if (!this.enqueue(runner, { trigger, channelId: trigger.channel }))
      throw new Error("The agent is busy and could not take this wake");
  }
  wakeGuarded(
    key: AgentKey,
    trigger: PluginTrigger,
    options: Parameters<Agents["wake"]>[2],
    available: () => boolean,
    lifetime: AbortSignal,
  ): Promise<WakeOutcome> {
    const runner = this.runners.get(key);
    if (!runner || !this.runs(key) || !this.host.ready(key))
      return Promise.resolve({ status: "dropped", reason: "unavailable" });
    if (runner.type?.supportsGuardedWake !== true)
      return Promise.resolve({ status: "dropped", reason: "refused" });
    const controller = runner.controller.signal;
    return new Promise((resolve) => {
      let outcome: WakeOutcome | undefined;
      const signals = [
        controller,
        lifetime,
        ...(options.signal ? [options.signal] : []),
      ];
      const finish = (result: WakeOutcome) => {
        if (outcome) return;
        outcome = result;
        for (const signal of signals)
          signal.removeEventListener("abort", cancel);
        if (result.status === "dropped") {
          const index = runner.queues.mention.indexOf(job);
          if (index >= 0) runner.queues.mention.splice(index, 1);
          job.work?.remove();
        }
        resolve(result);
      };
      const drop = (reason: WakeDropReason = "refused") =>
        finish({ status: "dropped", reason });
      const current = () => {
        if (outcome?.status === "dropped") return false;
        if (controller.aborted || lifetime.aborted || !available()) {
          drop("unavailable");
          return false;
        }
        if (options.signal?.aborted) {
          drop("aborted");
          return false;
        }
        try {
          const valid = options.current() === true;
          if (controller.aborted || lifetime.aborted || !available())
            drop("unavailable");
          else if (options.signal?.aborted) drop("aborted");
          else if (valid) return true;
          else drop("stale");
        } catch {
          drop("guard-error");
        }
        return false;
      };
      const job: Job = {
        trigger,
        channelId: trigger.channel,
        guardedWake: {
          current,
          accepted: () => finish({ status: "delivered" }),
          drop,
        },
      };
      const cancel = () => {
        // An active harness owns its last guard and transport handoff. Let it
        // settle that race; only work still in this queue can be removed here.
        if (runner.queues.mention.includes(job)) current();
      };
      for (const signal of signals)
        signal.addEventListener("abort", cancel, { once: true });
      if (!current()) return;
      if (!this.enqueue(runner, job)) drop();
    });
  }
  wakeSource(
    key: AgentKey,
    trigger: Extract<Trigger, { type: "source" }>,
    object: AttentionObject,
    sourceCurrent: () => boolean,
    /** The relay head its producer's run started from: a job it emits
     * after the watch was replaced still removes only the old one. */
    revision: string | undefined,
  ) {
    const runner = this.runners.get(key);
    if (!runner || !this.runs(key) || !this.host.ready(key))
      throw new Error("This copy of Buzz does not run that agent");
    const job = {
      trigger,
      matched: {
        object,
        epoch: runner.epoch,
        revision,
      },
      sourceCurrent,
    };
    const agent = this.host.ready(key) as Agent;
    const accepted = trigger.watch.classifier
      ? this.classified(runner, agent, job)
      : this.enqueue(runner, job);
    if (!accepted)
      throw new Error("The agent is busy and could not take this wake");
  }

  /** Whether this copy runs the agent: its type can run it, and no other
   * copy of the app holds it. */
  runs(key: AgentKey) {
    const runner = this.runners.get(key);
    return !!runner?.type?.run && !!runner.asked && runner.mayHold;
  }
  /** Leaves `text` for the agent's next turn in this conversation, while this copy
   * runs it. */
  note(key: AgentKey, channelId: string, text: string, root?: string) {
    const runner = this.runners.get(key);
    if (!runner || !this.runs(key)) return false;
    runner.notes.set(channelId, [
      ...(runner.notes.get(channelId) ?? []),
      // A plugin's note cannot pose as the turn's event or steer section.
      { text: unframed(text), root },
    ]);
    return true;
  }
}
