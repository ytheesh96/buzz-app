// AgentRunners methods: missed. A layer of the class in runner.ts.
import type { Agent, Trigger } from "./types";
import { channelOf, seconds } from "./runner-handle";
import {
  hasEventProof,
  type ReadFilter,
  type RelayEvent,
} from "../relay/events";
import type { AttentionObject } from "./attention";
import {
  admitted,
  CATCH_UP_PAGES,
  finished,
  inStream,
  MENTIONS,
  PRIVATE_MENTIONS,
  readWindow,
  streamKey,
  streamsOf,
  undelivered,
  type Checkpoint,
  type Stream,
} from "./catch-up";
import type { Runner, Pass, WatchTrigger } from "./runner-types";
import { streamOf, watchReadErrorSummary, sizeOf } from "./runner-helpers";
import {
  MISSED_MENTION_MAX_AGE,
  CATCH_UP_RETRY_MS,
  CATCH_UP_RETRY_BASE_MAX_MS,
  CATCH_UP_BATCH,
  CATCH_UP_WAIT_MS,
  CATCH_UP_BATCH_CHARS,
} from "./runner-limits";
import { AgentRunnersMatching } from "./runner-matching";

export abstract class AgentRunnersMissed extends AgentRunnersMatching {
  /** Reads each stream's missed events through `upper`, or its own `upper`
   * when that is a function, a window at a time,
   * and delivers them oldest first, in batches, saving its checkpoint after
   * each. A stream with an `overlap` keeps that many seconds below its
   * window open for its next read. A watch's streams are read one after
   * another; once all of them are read, its live events that waited go on.
   * A failed history read leaves that stream for the next try, while the
   * other streams go on. */
  protected async readMissed(
    runner: Runner,
    pass: Pass,
    streams: readonly Stream[],
    upper: number | ((stream: Stream) => number),
    overlap: (stream: Stream) => number,
  ) {
    const signal = AbortSignal.any([
      pass.controller.signal,
      pass.community.controller.signal,
    ]);
    const name = () => this.host.agent(runner.key)?.name;
    const read = (stream: Stream) => async (filter: ReadFilter) => {
      // Only the relay's page: read() also adds events the session observed
      // meanwhile and the owner's messages not yet sent, and an older one of
      // those would page past events the relay has not returned yet.
      const agent = this.host.agent(runner.key);
      const events = stream.private
        ? agent && this.host.readPrivateMentions
          ? await this.host.readPrivateMentions(agent, filter, signal)
          : []
        : await pass.community.session.readRemote([filter], {
            signal,
            priority: "background",
            fresh: true,
            // Of every channel: a public one the session does not know yet too.
            ...(filter["#h"] ? {} : { resolveChannels: true }),
          });
      signal.throwIfAborted();
      // Only what the relay signed.
      const signed = events.filter(hasEventProof) as RelayEvent[];
      for (const event of signed)
        this.readAddressable.set(
          event,
          !!agent &&
            this.host.unattended(agent, event, false) &&
            // The owner's mentions stream gives the rest.
            (!stream.private || !!this.host.ownerHidden?.(agent, event)),
        );
      return signed;
    };
    const progress = (key: string, checkpoint: Checkpoint) => {
      this.setCheckpoint(key, checkpoint);
      this.saveCheckpoints();
    };
    try {
      const slugs = [...new Set(streams.map(({ slug }) => slug))];
      for (const slug of slugs) {
        for (const stream of streams.filter((item) => item.slug === slug))
          for (;;) {
            const window = await readWindow(
              stream,
              this.checkpoints[stream.key],
              typeof upper === "number" ? upper : upper(stream),
              read(stream),
            )
              .then((window) => {
                signal.throwIfAborted();
                if (window && runner.readRetries.delete(stream.key))
                  this.host.watchReadFailuresChanged();
                return window;
              })
              .catch((error) => {
                if (stream.private && !signal.aborted) {
                  console.warn(
                    `Agent ${name()} could not catch up its private mentions`,
                    error,
                  );
                  return undefined;
                }
                if (signal.aborted || stream.mentions) throw error;
                const object = pass.attention?.[slug];
                if (!object) throw error;
                const prior = runner.readRetries.get(stream.key);
                const delay = Math.min(
                  (prior?.delay ?? CATCH_UP_RETRY_MS / 2) * 2,
                  CATCH_UP_RETRY_BASE_MAX_MS,
                );
                const failedAt = Date.now();
                const failure = Object.freeze({
                  agentKey: runner.key,
                  watchSlug: slug,
                  channelId: stream.channel ?? null,
                  summary: watchReadErrorSummary(error),
                  consecutiveFailures:
                    (prior?.failure.consecutiveFailures ?? 0) + 1,
                  failedAt,
                  retryAt:
                    failedAt + delay + Math.floor((delay * Math.random()) / 4),
                });
                runner.readRetries.set(stream.key, { object, delay, failure });
                this.host.watchReadFailuresChanged();
                console.warn(
                  `Agent ${name()} could not catch up ${slug} in ${stream.channel ?? "all channels"}`,
                  error,
                );
                return undefined;
              });
            if (!window) break;
            if (window.skipped)
              console.warn(
                `Agent ${name()} skipped the oldest events ${slug} missed: catch-up reads at most ${CATCH_UP_PAGES} pages`,
              );
            progress(stream.key, window.checkpoint);
            // A mention the owner's app would not hear for the owner, or
            // from someone who can't direct the agent, wakes only watches,
            // which their own pass reads: the mention pass passes it, so a
            // full Interest cannot hold up the mentions, and the watch's own
            // checkpoint moves past it. A one-to-one DM stays a mention.
            const agent = this.host.agent(runner.key);
            const events = window.events.filter(
              (event) =>
                inStream(stream, event) &&
                (!stream.mentions ||
                  (!!agent &&
                    !!this.readAddressable.get(event) &&
                    (this.takesAsMention(agent, event) ||
                      (event.kind === 9 && this.host.dm(agent, event))))),
            );
            let skipped = window.skipped;
            for (let index = 0; index < events.length; ) {
              const taken = await this.caughtUp(
                runner,
                pass,
                slug,
                events.slice(index, index + CATCH_UP_BATCH),
                skipped,
                signal,
              );
              if (!taken) return;
              skipped = false;
              index += taken;
              progress(
                stream.key,
                admitted(
                  window,
                  events.slice(0, index),
                  this.checkpoints[stream.key]?.heard,
                  overlap(stream),
                ),
              );
            }
            progress(
              stream.key,
              finished(
                window,
                this.checkpoints[stream.key]?.heard,
                overlap(stream),
              ),
            );
          }
        if (runner.catching.has(slug)) {
          const catching = new Set(runner.catching);
          catching.delete(slug);
          this.setCatching(runner, catching);
        }
      }
      pass.done = true;
      pass.doneAt ??= Date.now();
    } catch (error) {
      if (signal.aborted) return;
      pass.failedAt = Date.now();
      // Live events go on rather than wait for the next try. Mentions never
      // wait, so their pass leaves the watches' catch-up alone.
      if (!streams[0]?.mentions) this.setCatching(runner, new Set());
      console.warn(`Agent ${name()} could not catch up`, error);
    }
  }
  /** Gives the agent the first of `events` it has room for, once the rosters
   * their watches need are confirmed: a checkpoint saved past an event never
   * drops or evicts it. One that makes more jobs than the agent has room for
   * goes to its watches a few at a time. Each watch they match gets one
   * job with all of its events, oldest first, so a long absence does not
   * cost a turn per message. One from before the listener started wakes only
   * watches, so a mention from before the app listened is not answered late;
   * nor is one older than MISSED_MENTION_MAX_AGE.
   * A later one live would have heard, mentions too; catch-up may read it
   * before replay does, which then skips it as seen. Returns how many events
   * were taken, or 0 when an edit since ends the watches' pass: the next one
   * reads them again. */
  private async caughtUp(
    runner: Runner,
    pass: Pass,
    slug: string,
    events: readonly RelayEvent[],
    skipped: boolean,
    signal: AbortSignal,
  ): Promise<number> {
    for (;;) {
      signal.throwIfAborted();
      const agent = this.host.ready(runner.key);
      if (!agent || (pass.attention && agent.attention !== pass.attention))
        return 0;
      const taken = this.batch(runner, agent, pass, slug, events, skipped);
      if (taken) return taken;
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, CATCH_UP_WAIT_MS);
        signal.addEventListener("abort", done, { once: true });
      });
    }
  }
  /** Delivers the longest run of `events`, oldest first, whose jobs the agent
   * has room for now; returns how many it took, or 0 for none. With no room
   * for all of the first one's, what room there is goes to some of them. */
  private batch(
    runner: Runner,
    agent: Agent,
    pass: Pass,
    slug: string,
    events: readonly RelayEvent[],
    skipped: boolean,
  ) {
    const mentions: { trigger: Trigger; channel?: string }[] = [];
    const watches = new Map<string, WatchTrigger[]>();
    let taken = 0;
    let bytes = 0;
    for (const event of events) {
      const channel = channelOf(event);
      // Seen once its first watches have it; the rest still get it.
      const fanning =
        runner.fanning?.id === event.id ? runner.fanning : undefined;
      const heard =
        (!fanning && this.hasSeen(runner, event.id, channel)) ||
        event.pubkey === agent.pubkey
          ? { triggers: [] }
          : this.heard(
              runner,
              agent,
              event,
              this.readAddressable.get(event) ??
                this.host.unattended(agent, event, false),
              fanning?.done,
            );
      if (heard.discarded?.length) {
        this.heardLive(agent, event, new Set(heard.discarded));
        runner.fanning = {
          id: event.id,
          done: new Set([...(fanning?.done ?? []), ...heard.discarded]),
        };
      }
      const answerable =
        event.created_at >= pass.community.connection.start &&
        event.created_at >= seconds() - MISSED_MENTION_MAX_AGE;
      const triggers = heard.triggers.filter((trigger) =>
        trigger.type === "watch"
          ? !fanning?.done.has(trigger.slug) && this.missed(runner, trigger)
          : !fanning && answerable,
      );
      if (heard.held) {
        if (!taken) this.fanOut(runner, agent, event, triggers, slug, skipped);
        break;
      }
      const nextMentions = [...mentions];
      const nextWatches = new Map(
        [...watches].map(([key, list]) => [key, [...list]]),
      );
      for (const trigger of triggers)
        if (trigger.type === "watch")
          nextWatches.set(trigger.slug, [
            ...(nextWatches.get(trigger.slug) ?? []),
            trigger,
          ]);
        else nextMentions.push({ trigger, ...(channel ? { channel } : {}) });
      const classified = [...nextWatches.values()].reduce(
        (sum, list) => sum + (list[0]?.watch.classifier ? list.length : 0),
        0,
      );
      const size = sizeOf(event);
      if (taken && bytes + size > CATCH_UP_BATCH_CHARS) break;
      if (
        !this.fits(
          runner,
          nextMentions.length,
          [...nextWatches.values()].map(
            (list) => (list[0] as WatchTrigger).watch.interest_id,
          ),
          classified,
        )
      ) {
        if (!taken) this.fanOut(runner, agent, event, triggers, slug, skipped);
        break;
      }
      mentions.splice(0, mentions.length, ...nextMentions);
      watches.clear();
      for (const [key, list] of nextWatches) watches.set(key, list);
      bytes += size;
      taken++;
    }
    if (!taken) return 0;
    for (const event of events.slice(0, taken)) {
      if (runner.fanning?.id === event.id) delete runner.fanning;
      const channel = channelOf(event);
      if (this.hasSeen(runner, event.id, channel)) continue;
      this.markSeen(runner, event.id, channel);
    }
    this.give(runner, agent, mentions, watches, slug, skipped);
    return taken;
  }
  /** Gives a missed event that makes more jobs than the agent has room for
   * to as many of its watches as there is room for now; later tries give it
   * to the rest, and only then is it taken, so its checkpoint never passes a
   * watch that did not get it. It is seen from the first, so a replay does
   * not give it again. */
  private fanOut(
    runner: Runner,
    agent: Agent,
    event: RelayEvent,
    triggers: readonly Trigger[],
    slug: string,
    skipped: boolean,
  ) {
    const channel = channelOf(event);
    const mentions = triggers
      .filter((trigger) => trigger.type !== "watch")
      .map((trigger) => ({ trigger, ...(channel ? { channel } : {}) }));
    const watches = new Map<string, WatchTrigger[]>();
    let classified = 0;
    for (const trigger of triggers) {
      if (trigger.type !== "watch") continue;
      const more = trigger.watch.classifier ? 1 : 0;
      const interests = [...watches.values()].map(
        (list) => (list[0] as WatchTrigger).watch.interest_id,
      );
      if (
        !this.fits(
          runner,
          mentions.length,
          [...interests, trigger.watch.interest_id],
          classified + more,
        )
      )
        break;
      watches.set(trigger.slug, [trigger]);
      classified += more;
    }
    if (!watches.size) return;
    if (!this.hasSeen(runner, event.id, channel))
      this.markSeen(runner, event.id, channel);
    // Saved for each watch's stream too, so a restart before the rest have it
    // does not give it to these again.
    let changed = false;
    for (const [trigger] of watches.values()) {
      changed =
        this.heardIn(streamOf(runner.key, trigger as WatchTrigger), event) ||
        changed;
    }
    if (changed) this.saveCheckpoints();
    const done = runner.fanning?.id === event.id ? runner.fanning.done : [];
    runner.fanning = {
      id: event.id,
      done: new Set([...done, ...watches.keys()]),
    };
    this.give(runner, agent, mentions, watches, slug, skipped);
  }
  /** Queues catch-up's mentions, and one job per watch with its events. */
  private give(
    runner: Runner,
    agent: Agent,
    mentions: readonly { trigger: Trigger; channel?: string }[],
    watches: ReadonlyMap<string, readonly WatchTrigger[]>,
    slug: string,
    skipped: boolean,
  ) {
    for (const { trigger, channel } of mentions)
      this.enqueue(runner, {
        trigger,
        ...(channel ? { channelId: channel } : {}),
      });
    for (const [key, list] of watches) {
      const [{ watch, interest }] = list as [WatchTrigger];
      this.submit(runner, agent, {
        trigger: {
          type: "catch-up",
          slug: key,
          watch,
          ...(interest ? { interest } : {}),
          events: list.map(({ event }) => ({ event })),
          ...(skipped && key === slug ? { skipped } : {}),
        },
        matched: {
          object: agent.attention[key] as AttentionObject,
          epoch: runner.epoch,
        },
      });
    }
  }
  /** Whether a catch-up event read for one watch is also one `trigger`'s
   * watch missed: it is past that watch's stream's checkpoint, so a watch
   * added or widened since wakes for nothing older. */
  private missed(runner: Runner, trigger: WatchTrigger) {
    const checkpoint = this.checkpoints[streamOf(runner.key, trigger)];
    return !!checkpoint && undelivered(checkpoint, trigger.event);
  }
  /** Keep progress current during admission. A relay slice may arrive as
   * several synchronous deliveries with different channel provenance. */
  protected batchCheckpoints(run: () => void) {
    if (this.batchingCheckpoints) return run();
    this.batchingCheckpoints = true;
    try {
      run();
    } finally {
      this.batchingCheckpoints = false;
      if (this.heardCheckpointDirty && !this.checkpointFlushQueued) {
        this.checkpointFlushQueued = true;
        queueMicrotask(() => {
          this.checkpointFlushQueued = false;
          if (this.heardCheckpointDirty) this.saveCheckpoints();
        });
      }
    }
  }
  /** Saves the checkpoints of watches that still exist. Unsaved, catch-up
   * starts from the last saved one again, which `seen` dedupes until a
   * restart, and each stream's saved `heard` after one. */
  protected saveCheckpoints() {
    this.heardCheckpointDirty = false;
    const keys = new Set([
      ...this.host.records().flatMap((record) =>
        // A record's `pubkey` is its membership's key.
        streamsOf({ key: record.pubkey, attention: record.attention }).map(
          (stream) => stream.key,
        ),
      ),
      // Mentions need no record: a membership added to a community has none
      // until something is saved for it there.
      ...[...this.runners.keys()].flatMap((key) => [
        streamKey(key, MENTIONS),
        streamKey(key, PRIVATE_MENTIONS),
      ]),
    ]);
    // Only a stream that went is taken out: the record is kept otherwise.
    if (Object.keys(this.checkpoints).some((key) => !keys.has(key))) {
      this.checkpoints = Object.fromEntries(
        Object.entries(this.checkpoints).filter(([key]) => keys.has(key)),
      );
    }
    this.checkpointsShared = true;
    try {
      this.host.checkpoints.write(this.checkpoints);
    } catch (error) {
      console.warn("Agent catch-up progress was not saved", error);
    }
  }
  /** Matches the held events of a community's agents again, as its rosters
   * change: one now confirmed wakes the watches it matches, or none. They go
   * back through the backlog, ahead of what came after them: a confirmed
   * roster can release more than the agent has room for at once, and each is
   * already seen, so one dropped here would never come again. */
  releaseHeld(heard: (agent: Agent) => boolean) {
    for (const runner of this.runners.values()) {
      if (!runner.held.size) continue;
      const agent = this.host.ready(runner.key);
      if (!agent || !heard(agent)) continue;
      runner.backlog.unshift(...runner.held.values());
      runner.held.clear();
      this.admit(runner);
    }
  }
}
