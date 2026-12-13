// AgentRunners methods: catch-up. A layer of the class in runner.ts.
import { interestPaused } from "./attention";
import type { Agent, WatchReadFailure } from "./types";
import { seconds } from "./runner-handle";
import type { AttentionObject } from "./attention";
import {
  heardOf,
  MENTIONS,
  POLL_OVERLAP,
  streamKey,
  streamsOf,
  type Checkpoint,
  type Stream,
} from "./catch-up";
import type { Pass, LiveCommunity } from "./runner-types";
import {
  passKey,
  PASSES,
  passOf,
  coveredSince,
  overlapOf,
} from "./runner-helpers";
import {
  CATCH_UP_RETRY_MS,
  CATCH_UP_POLL_MS,
  CATCH_UP_POLL_LAG,
} from "./runner-limits";
import { AgentRunnersMissed } from "./runner-missed";

export abstract class AgentRunnersCatchUp extends AgentRunnersMissed {
  /** The checkpoints, to change a stream's in place: one copy for all the
   * changes made before the next save, not one for each. */
  protected changeCheckpoints() {
    if (this.checkpointsShared) {
      this.checkpoints = { ...this.checkpoints };
      this.checkpointsShared = false;
    }
    return this.checkpoints as Record<string, Checkpoint>;
  }
  /** Sets a stream's checkpoint, keeping what it heard live past it as well
   * as what the checkpoint itself lists as heard. */
  protected setCheckpoint(key: string, checkpoint: Checkpoint) {
    // Kept below a window's cursor too: one read with an overlap lists there
    // what it gave, which a restart before it is done must not give again.
    const heard = this.checkpoints[key]?.heard ?? [];
    this.changeCheckpoints()[key] = heardOf(checkpoint, [
      ...heard,
      ...(checkpoint.heard ?? []),
    ]);
  }
  private currentReadRetry(
    attention: Agent["attention"],
    prior: AttentionObject,
  ) {
    const object = attention[prior.slug];
    return (
      object?.value.type === "event" &&
      object.value.enabled &&
      !interestPaused(attention, object.value.interest_id) &&
      // A new session can reload an unchanged saved definition into a new object.
      (object === prior || JSON.stringify(object) === JSON.stringify(prior))
    );
  }
  watchReadFailures(agent: Agent): readonly WatchReadFailure[] {
    const runner = this.runners.get(agent.key);
    if (
      !agent.attentionEnabled ||
      !runner?.type?.run ||
      !runner.readRetries.size
    )
      return [];
    return [...runner.readRetries.values()].flatMap(({ object, failure }) =>
      this.currentReadRetry(agent.attention, object) ? [failure] : [],
    );
  }
  /** Keeps each agent's catch-up going: on start, and after each connect, its
   * mentions and event watches read the events they missed from their saved
   * checkpoints, up to the connect. From then on live events cover a stream whose channel
   * is live, of kinds live hears, so while the connection stays up a `tick`
   * moves its checkpoint to now; a quit or a drop leaves the checkpoint where
   * the next catch-up starts. Any other stream, and one whose checkpoint is
   * still before the connect or before its route came back, is read again,
   * up to a little before now. */
  catchUp(tick: boolean) {
    const now = seconds();
    let changed = false;
    const observed = new Set<LiveCommunity>();
    /** The community's live channels, each with when it was first seen live. */
    const liveOf = (community: LiveCommunity) => {
      const { epoch } = community.connection;
      let seen = this.liveSince.get(community);
      if (seen?.epoch !== epoch) {
        seen = { epoch, channels: new Map() };
        this.liveSince.set(community, seen);
      }
      if (!observed.has(community)) {
        observed.add(community);
        const live = new Set(
          community.session.live
            .snapshot()
            .routes.flatMap((route) =>
              route.status === "live" && route.channelId
                ? [route.channelId]
                : [],
            ),
        );
        for (const id of seen.channels.keys())
          if (!live.has(id)) seen.channels.delete(id);
        for (const id of live)
          if (!seen.channels.has(id)) seen.channels.set(id, now);
      }
      return seen.channels;
    };
    const move = (key: string, checkpoint: Checkpoint) => {
      this.setCheckpoint(key, checkpoint);
      changed = true;
    };
    // Until plugins finish starting or Attention is shown, every checkpoint
    // stays put, so the first catch-up still reads what the app missed while
    // closed, and live events stay held. After that, no plugin showing
    // Attention is like turning it off. An agent whose attention on the relay
    // is not read yet waits the same way, alone.
    const shown = this.host.attentionShown();
    const held = this.starting();
    for (const runner of this.runners.values()) {
      this.resumeTurns(runner);
      const agent = this.host.agent(runner.key);
      const community = agent && this.host.community(agent);
      const on = !!agent?.attentionEnabled && !!runner.type?.run;
      const reading: Stream[] = [];
      // Only an agent with reads of its own here has private mentions.
      const streams = agent
        ? streamsOf(agent).filter(
            (stream) =>
              !stream.private ||
              this.host.privateMentionsDue?.(agent) !== undefined,
          )
        : [];
      // Saved edits still invalidate retries when a disconnect hides the row.
      const attention =
        agent?.attention ?? this.host.savedAttention(runner.key);
      let retriesChanged = false;
      // Waiting for the relay set keeps backoff, as startup does.
      for (const [key, retry] of runner.readRetries)
        if (
          !shown ||
          !runner.type?.run ||
          !this.currentReadRetry(attention, retry.object)
        ) {
          runner.readRetries.delete(key);
          retriesChanged = true;
        }
      if (retriesChanged) this.host.watchReadFailuresChanged();
      // Mentions need no attention, so only watches wait for the relay set.
      const waits = (stream: Stream) =>
        held || (!!agent?.attentionPending && !stream.mentions);
      for (const stream of streams.filter((stream) => !waits(stream))) {
        const checkpoint = this.checkpoints[stream.key];
        // Mentions are answered with Attention off or not shown.
        const hidden = !shown && !stream.mentions;
        if (!(stream.mentions ? runner.type?.run : on) || !stream.enabled) {
          // Saved too, so one turned on after a restart starts from about
          // when this copy last saw it off, or from when Attention is shown.
          this.quiet.add(stream.key);
          this.started.delete(stream.key);
          if (
            (checkpoint?.through ?? 0) < now ||
            (hidden && !checkpoint?.hidden)
          )
            move(stream.key, { through: now, ...(hidden && { hidden: true }) });
        } else if (
          this.quiet.delete(stream.key) ||
          !checkpoint ||
          checkpoint.hidden
        ) {
          // A stream new to catch-up, as every one is on an upgrade, starts
          // now: an earlier `since` does not replay older events.
          move(stream.key, { through: now });
          this.started.set(stream.key, now);
        }
        // Until its channel's metadata is known, a read returns none of its
        // events: it waits, with its checkpoint where it was.
        else if (
          (stream.channel === undefined ||
            !community?.session.attendPending(stream.channel)) &&
          (runner.readRetries.get(stream.key)?.failure.retryAt ?? 0) <=
            Date.now() &&
          // Not due only holds back a new private pass; one under way runs
          // until its window completes.
          !(
            stream.private &&
            !this.host.privateMentionsDue?.(agent as Agent) &&
            !this.passUnderway(runner, "private")
          )
        )
          reading.push(stream);
      }
      const since = community?.connection.since;
      // Seen on every call, so a route that drops and comes back between
      // ticks is not taken as live all along.
      const live =
        community && since !== undefined ? liveOf(community) : undefined;
      // A mention a read cannot find again need not be remembered: below its
      // stream's checkpoint, with an overlap's margin for the watches' reads.
      const mentioned =
        this.checkpoints[streamKey(runner.key, MENTIONS)]?.through ?? 0;
      for (const [id, created] of runner.mentioned)
        if (created < mentioned - POLL_OVERLAP) runner.mentioned.delete(id);
      // Mentions have their own pass, so watch work waiting for room never
      // holds up the next mention read.
      for (const lane of PASSES) {
        const mentions = lane !== "watches";
        const key = passKey(runner.key, lane);
        const streams = reading.filter((stream) => passOf(stream) === lane);
        const pass = this.passes.get(key);
        // Only a watch's live events wait for its catch-up.
        const catching = (slugs: readonly Stream[]) => {
          if (!mentions)
            this.setCatching(runner, new Set(slugs.map(({ slug }) => slug)));
        };
        if (!agent || !community || since === undefined || !streams.length) {
          pass?.controller.abort();
          this.passes.delete(key);
          catching([]);
          continue;
        }
        const attention = mentions ? undefined : agent.attention;
        if (
          pass &&
          pass.attention === attention &&
          pass.community === community &&
          pass.epoch === community.connection.epoch &&
          !(pass.failedAt && Date.now() - pass.failedAt >= CATCH_UP_RETRY_MS)
        ) {
          if (!pass.done) continue;
          const channels = live ?? new Map<string, number>();
          // Read up to the connect, and to when live began to cover it.
          const due = (stream: Stream) =>
            Math.max(since, coveredSince(stream, channels) ?? since);
          // How far it was read: one read with an overlap keeps its
          // checkpoint behind that.
          const through = (stream: Stream) => {
            const checkpoint = this.checkpoints[stream.key];
            return checkpoint?.read ?? checkpoint?.through ?? 0;
          };
          const ticks = (stream: Stream) =>
            coveredSince(stream, channels) !== undefined &&
            through(stream) >= due(stream);
          if (tick)
            for (const stream of streams.filter(ticks)) {
              const checkpoint = this.checkpoints[stream.key];
              if (checkpoint && !checkpoint.upper && checkpoint.through < now)
                move(stream.key, { through: now });
            }
          const behind = streams.filter(
            (stream) => through(stream) < due(stream),
          );
          const poll = Date.now() - (pass.doneAt ?? 0) >= CATCH_UP_POLL_MS;
          const polled = streams.filter(
            (stream) =>
              !ticks(stream) &&
              (poll ||
                behind.includes(stream) ||
                runner.readRetries.has(stream.key)),
          );
          if (!polled.length) continue;
          const next: Pass = { ...pass, controller: new AbortController() };
          delete next.done;
          if (poll || mentions) delete next.doneAt;
          this.passes.set(key, next);
          // Only one behind holds its live events back, to go on in order.
          catching(behind);
          void this.readMissed(
            runner,
            next,
            polled,
            // One behind reads up to when live began to cover it; any other
            // stays behind now, for events the relay stores late.
            (stream) =>
              Math.max(
                now - CATCH_UP_POLL_LAG,
                behind.includes(stream) ? due(stream) : since,
              ),
            overlapOf(channels),
          );
          continue;
        }
        pass?.controller.abort();
        const next: Pass = {
          ...(attention && { attention }),
          community,
          epoch: community.connection.epoch,
          controller: new AbortController(),
        };
        this.passes.set(key, next);
        catching(streams);
        const channels = live ?? new Map<string, number>();
        void this.readMissed(
          runner,
          next,
          streams,
          // A stream live does not cover is read as a poll reads it: an edit
          // starts a new pass, and edits more often than the poll would
          // otherwise keep it from being read.
          (stream) =>
            coveredSince(stream, channels) === undefined
              ? Math.max(since, now - CATCH_UP_POLL_LAG)
              : since,
          overlapOf(channels),
        );
      }
    }
    // Once each catch-up is under way, so they are heard after what it reads.
    if (!held && this.heldForStartup) {
      this.heldForStartup = false;
      this.releaseHeld(() => true);
    }
    const read = [...this.heldPending].filter(
      (key) => !this.host.agent(key)?.attentionPending,
    );
    if (read.length) {
      for (const key of read) this.heldPending.delete(key);
      this.releaseHeld((agent) => read.includes(agent.key));
    }
    if (changed) this.saveCheckpoints();
  }
}
