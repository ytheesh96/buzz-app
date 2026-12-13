// AgentRunners methods: matching. A layer of the class in runner.ts.
import { interestPaused } from "./attention";
import type { Agent, Trigger } from "./types";
import { seconds } from "./runner-handle";
import type { RelayEvent } from "../relay/events";
import type { LiveBatch } from "../relay/incoming";
import { LIVE_REPLAY_LIMIT } from "../relay/live";
import { heardAfter, inStream, streamsOf, undelivered } from "./catch-up";
import type { Job, Runner, CompiledWatch, Lane } from "./runner-types";
import {
  type PassLane,
  passKey,
  PASSES,
  streamOf,
  bounded,
  interestOf,
  classifications,
} from "./runner-helpers";
import {
  BACKLOG_LIMIT,
  SEEN_CHANNELS,
  INTEREST_LIMIT,
  RATE_WINDOW_MS,
  QUEUE_LIMIT,
  RATE_LIMIT,
  CLASSIFY_LIMIT,
  MISSED_MENTION_MAX_AGE,
  HELD_LIMIT,
} from "./runner-limits";
import { AgentRunnersDelivery } from "./runner-delivery";

export abstract class AgentRunnersMatching extends AgentRunnersDelivery {
  protected passUnderway(runner: Runner, lane: PassLane) {
    const pass = this.passes.get(passKey(runner.key, lane));
    return !!pass && !pass.done && !pass.failedAt;
  }
  protected retire(runner: Runner) {
    for (const lane of PASSES) {
      const key = passKey(runner.key, lane);
      this.passes.get(key)?.controller.abort();
      this.passes.delete(key);
    }
    this.host.activity.clear(runner.scope, runner.member.pubkey);
    this.dropMentions(runner, true);
    this.dropWatchWork(runner);
    runner.held.clear();
    runner.backlog.length = 0;
    runner.controller.abort();
  }
  /** The runner's event watches for the agent's current attention. */
  protected watches(runner: Runner, agent: Agent) {
    if (runner.compiled?.attention === agent.attention)
      return runner.compiled.watches;
    const watches: CompiledWatch[] = [];
    for (const object of Object.values(agent.attention)) {
      const watch = object.value;
      if (
        watch.type !== "event" ||
        !watch.enabled ||
        interestPaused(agent.attention, watch.interest_id)
      )
        continue;
      const interest = agent.attention[`interest/${watch.interest_id}`]?.value;
      watches.push({
        slug: object.slug,
        watch,
        ...(interest?.type === "interest" ? { interest } : {}),
      });
    }
    runner.compiled = { attention: agent.attention, watches };
    return watches;
  }

  /** Gives a community's live events, and replayed ones from `since` on, to
   * the agents in it. */
  dispatch(batch: LiveBatch, heard: (agent: Agent) => boolean, since: number) {
    this.batchCheckpoints(() => {
      for (const runner of this.runners.values()) {
        const agent = this.host.ready(runner.key);
        if (!agent || !heard(agent) || !runner.type?.run) continue;
        // An earlier slice may have filled the queue before a rate window
        // opened. Give that work room before filling it with this slice.
        if (
          batch.replay &&
          runner.backlog.length &&
          runner.backlog.length + batch.events.length > BACKLOG_LIMIT
        ) {
          this.admit(runner);
          if (runner.controller.signal.aborted) continue;
        }
        let overflow = 0;
        for (const event of batch.events) {
          if (batch.replay && event.created_at < since) continue;
          if (!batch.replay) {
            this.hear(runner, agent, event, batch.channelId);
            continue;
          }
          const channel = event.tags.find((tag) => tag[0] === "h")?.[1];
          if (this.hasSeen(runner, event.id, channel)) continue;
          if (runner.backlog.length >= BACKLOG_LIMIT) {
            overflow++;
            continue;
          }
          this.markSeen(runner, event.id, channel);
          if (this.isOwn(agent, event)) continue;
          // A replay waits for room rather than take the drops a burst of
          // live traffic would.
          runner.backlog.push({
            event,
            ...(batch.channelId ? { channelId: batch.channelId } : {}),
            addressable: this.host.unattended(agent, event, true),
            replay: true,
          });
        }
        if (overflow)
          console.warn(
            `Agent ${agent.name} left ${overflow} replayed events for later`,
          );
        if (batch.replay) this.admit(runner);
      }
    });
  }
  /** The agent's watches whose streams started after a replayed `event`.
   * Asked as it is admitted: an attention change starts its streams in the
   * same call that saves it, before anything is admitted again. */
  private before(runner: Runner, agent: Agent, event: RelayEvent) {
    return new Set(
      this.watches(runner, agent).flatMap(({ slug, watch }) => {
        const started = this.started.get(
          streamOf(runner.key, { slug, watch, event }),
        );
        return started !== undefined && event.created_at < started
          ? [slug]
          : [];
      }),
    );
  }
  protected hasSeen(runner: Runner, id: string, channel: string | undefined) {
    return (
      runner.seen.has(id) ||
      runner.mentioned.has(id) ||
      (!!channel && !!runner.seenIn.get(channel)?.has(id))
    );
  }
  /** An agent never hears itself. */
  private isOwn(agent: Agent, event: RelayEvent) {
    return event.pubkey === agent.pubkey;
  }
  protected markSeen(runner: Runner, id: string, channel: string | undefined) {
    bounded(runner.seen, id);
    if (!channel) return;
    const ids = runner.seenIn.get(channel) ?? new Set<string>();
    // Moved to the newest end, so the quietest channel is forgotten first.
    runner.seenIn.delete(channel);
    runner.seenIn.set(channel, ids);
    bounded(ids, id, LIVE_REPLAY_LIMIT);
    if (runner.seenIn.size > SEEN_CHANNELS)
      runner.seenIn.delete(runner.seenIn.keys().next().value as string);
  }
  /** Whether the agent can take `mentions` more mentions and an attention
   * job for each of `interests`, `classified` events of them first through
   * the classifier, without dropping any. Every attention job is admitted
   * here, and one being classified keeps the room it was admitted to. */
  protected fits(
    runner: Runner,
    mentions: number,
    interests: readonly string[],
    classified: number,
  ) {
    const watches = interests.length;
    const adding = new Map<string, number>();
    for (const interest of interests)
      adding.set(interest, (adding.get(interest) ?? 0) + 1);
    for (const [interest, count] of adding)
      if (
        this.waitingIn(runner, interest) +
          (runner.classifyingIn.get(interest) ?? 0) +
          count >
        INTEREST_LIMIT
      )
        return false;
    const admitted = (lane: Lane) => {
      const rate = runner.rates[lane];
      return Date.now() - rate.windowStart >= RATE_WINDOW_MS
        ? 0
        : rate.admitted;
    };
    const { mention, watch } = runner.queues;
    let reserved = 0;
    for (const count of runner.classifyingIn.values()) reserved += count;
    return (
      mention.length + mentions <= QUEUE_LIMIT &&
      admitted("mention") + mentions <= RATE_LIMIT &&
      watch.length + reserved + watches <= QUEUE_LIMIT &&
      runner.classifying + classified <= CLASSIFY_LIMIT &&
      admitted("watch") + reserved + watches <= RATE_LIMIT
    );
  }
  /** Attention jobs waiting for the Interest's lane. */
  private waitingIn(runner: Runner, interest: string) {
    let count = 0;
    for (const job of runner.queues.watch)
      if (interestOf(job.trigger) === interest) count++;
    return count;
  }
  /** Whether the agent has room for every job `triggers` make. One that
   * makes more jobs than an idle agent takes goes when it is idle, and loses
   * the excess as live delivery would. */
  private takes(runner: Runner, triggers: readonly Trigger[]) {
    const mentions = triggers.filter((t) => t.type === "mention").length;
    // At most what one Interest holds, and what the queue does.
    const counts = new Map<string, number>();
    const interests = triggers
      .flatMap((t) => interestOf(t) ?? [])
      .filter((interest) => {
        const count = (counts.get(interest) ?? 0) + 1;
        counts.set(interest, count);
        return count <= INTEREST_LIMIT;
      });
    return this.fits(
      runner,
      Math.min(mentions, QUEUE_LIMIT),
      interests.slice(0, QUEUE_LIMIT),
      Math.min(
        triggers.reduce((sum, t) => sum + classifications(t), 0),
        CLASSIFY_LIMIT,
      ),
    );
  }
  /** Delivers backlogged events, oldest first, while the agent has room for
   * every job each makes; the rest wait for a later tick. Each is matched
   * against the agent's attention as it is when it is delivered. */
  protected admit(runner: Runner) {
    const agent = this.host.ready(runner.key);
    if (!agent || !runner.type?.run) return;
    // First the live events held back while their watch caught up.
    while (runner.later.length) {
      const job = runner.later[0] as Job;
      if (
        !this.fits(
          runner,
          0,
          [interestOf(job.trigger) as string],
          classifications(job.trigger),
        )
      )
        return;
      runner.later.shift();
      this.submit(runner, agent, job);
    }
    if (!runner.backlog.length) return;
    this.batchCheckpoints(() => {
      while (runner.backlog.length) {
        const { event, channelId, addressable, replay, ...entry } = runner
          .backlog[0] as Runner["backlog"][0];
        // Matched against the watches as they are now: one turned on while a
        // replay waited does not wake for it.
        const done = replay
          ? new Set([
              ...(entry.done ?? []),
              ...this.before(runner, agent, event),
            ])
          : entry.done;
        const all = this.heard(runner, agent, event, addressable, done);
        // A replay's mentions are missed ones, as catch-up's are: past
        // MISSED_MENTION_MAX_AGE they are passed over, before `takes`, so a
        // stale one needs no room and holds nothing up.
        const heard =
          replay && event.created_at < seconds() - MISSED_MENTION_MAX_AGE
            ? {
                ...all,
                triggers: all.triggers.filter(
                  (trigger) => trigger.type !== "mention",
                ),
              }
            : all;
        if (
          (heard.held && runner.held.size >= HELD_LIMIT) ||
          !this.takes(runner, heard.triggers)
        )
          return;
        runner.backlog.shift();
        this.deliver(
          runner,
          agent,
          event,
          channelId,
          addressable,
          heard,
          done,
          replay,
        );
      }
    });
  }
  /** Gives the agent `event` once, however many times it arrives. */
  private hear(
    runner: Runner,
    agent: Agent,
    event: RelayEvent,
    channelId: string | undefined,
  ) {
    const channel = event.tags.find((tag) => tag[0] === "h")?.[1];
    if (this.hasSeen(runner, event.id, channel)) return;
    if (this.isOwn(agent, event)) {
      this.markSeen(runner, event.id, channel);
      return;
    }
    const addressable = this.host.unattended(agent, event, true);
    const heard = this.heard(runner, agent, event, addressable);
    this.markSeen(runner, event.id, channel);
    this.deliver(runner, agent, event, channelId, addressable, heard);
  }
  /** Saves `event` as heard by each of the agent's streams it is in and has
   * not passed yet, so catch-up after a restart does not give it again. */
  protected heardLive(
    agent: Agent,
    event: RelayEvent,
    done?: ReadonlySet<string>,
  ) {
    let changed = false;
    for (const stream of streamsOf(agent))
      if ((!done || done.has(stream.slug)) && inStream(stream, event))
        changed = this.heardIn(stream.key, event) || changed;
    if (!changed) return;
    if (this.batchingCheckpoints) this.heardCheckpointDirty = true;
    else this.saveCheckpoints();
  }
  /** Adds `event` to what the stream heard past its checkpoint, unless it is
   * not past it; returns whether it did. */
  protected heardIn(key: string, event: RelayEvent) {
    const checkpoint = this.checkpoints[key];
    if (!checkpoint || !undelivered(checkpoint, event)) return false;
    this.changeCheckpoints()[key] = heardAfter(checkpoint, event);
    return true;
  }
}
