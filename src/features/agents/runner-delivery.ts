// AgentRunners methods: delivery. A layer of the class in runner.ts.
import { interestPaused } from "./attention";
import type { Agent } from "./types";
import { mayDirect } from "./owner-attestation";
import type { RelayEvent } from "../relay/events";
import {
  addressedTo,
  CHAT_KINDS,
  watchable,
  watchMatches,
  type AttentionObject,
  sourceCompleted,
} from "./attention";
import {
  classify,
  notRun,
  type ClassifierOutcome,
  type ClassifierInput,
} from "./classifier";
import type { EventWatch } from "./attention";
import { oldestFirst } from "./catch-up";
import type {
  Job,
  Runner,
  WatchTrigger,
  CatchUpTrigger,
  SourceTrigger,
  Heard,
} from "./runner-types";
import { streamOf, sizeOf, statusKnown, addressed } from "./runner-helpers";
import { HELD_LIMIT, WAITING_LIMIT, WAITING_BYTES } from "./runner-limits";
import { AgentRunnersStart } from "./runner-start";

export abstract class AgentRunnersDelivery extends AgentRunnersStart {
  protected deliver(
    runner: Runner,
    agent: Agent,
    event: RelayEvent,
    channelId: string | undefined,
    addressable: boolean,
    heard = this.heard(runner, agent, event, addressable),
    done: ReadonlySet<string> = new Set(),
    replay?: true,
  ) {
    const { triggers } = heard;
    const completed = new Set([
      ...done,
      ...(heard.discarded ?? []),
      ...triggers.flatMap((trigger) =>
        trigger.type === "watch" ? [trigger.slug] : [],
      ),
    ]);
    if (heard.held) {
      runner.held.set(event.id, {
        event,
        ...(channelId ? { channelId } : {}),
        done: completed,
        addressable,
        ...(replay && { replay }),
      });
      if (runner.held.size > HELD_LIMIT) {
        runner.held.delete(runner.held.keys().next().value as string);
        console.warn(
          `Agent ${agent.name} dropped a watched event its roster held`,
        );
      }
    }
    this.heardLive(agent, event, heard.held ? completed : undefined);
    for (const trigger of triggers) {
      const job = {
        trigger,
        ...(channelId ? { channelId } : {}),
        ...(trigger.type === "watch"
          ? {
              matched: {
                object: agent.attention[trigger.slug] as AttentionObject,
                epoch: runner.epoch,
              },
            }
          : {}),
      };
      if (trigger.type === "watch" && runner.catching.has(trigger.slug))
        this.wait(runner, agent, trigger.slug, job);
      else this.submit(runner, agent, job);
    }
  }
  protected submit(runner: Runner, agent: Agent, job: Job) {
    const { trigger } = job;
    if (
      (trigger.type === "watch" || trigger.type === "catch-up") &&
      trigger.watch.classifier
    )
      this.classified(runner, agent, { ...job, trigger });
    else this.enqueue(runner, job);
  }
  /** Keeps a live event of a watch catching up until it has, as Janet stages
   * them. Past Janet's bounds the watch stops waiting: what it kept goes on
   * now, out of order, rather than be lost. */
  private wait(runner: Runner, agent: Agent, slug: string, job: Job) {
    const waiting = runner.waiting.get(slug) ?? { jobs: [], bytes: 0 };
    runner.waiting.set(slug, waiting);
    waiting.jobs.push(job);
    waiting.bytes += sizeOf((job.trigger as WatchTrigger).event);
    if (waiting.jobs.length <= WAITING_LIMIT && waiting.bytes <= WAITING_BYTES)
      return;
    console.warn(
      `Agent ${agent.name} heard too much for ${slug} while it caught up; it goes on out of order`,
    );
    const catching = new Set(runner.catching);
    catching.delete(slug);
    this.setCatching(runner, catching);
  }
  /** Sets the watches catching up; the live events of any others that
   * waited go on, oldest first, as the agent has room. */
  protected setCatching(runner: Runner, catching: ReadonlySet<string>) {
    runner.catching = catching;
    const released: Job[] = [];
    for (const [slug, { jobs }] of runner.waiting)
      if (!catching.has(slug)) {
        runner.waiting.delete(slug);
        released.push(...jobs);
      }
    if (!released.length) return;
    const event = (job: Job) => (job.trigger as WatchTrigger).event;
    runner.later.push(
      ...released.sort((a, b) => oldestFirst(event(a), event(b))),
    );
    this.admit(runner);
  }
  /** Voids the agent's queued and waiting watch work. */
  protected dropWatchWork(runner: Runner) {
    runner.queues.watch.length = 0;
    runner.later.length = 0;
    runner.waiting.clear();
  }
  /** Runs a matched watch's classifier, then queues the event if it passes.
   * The classifier runs after the watch's selectors and filter, and before the
   * event takes a queue slot, as in Janet. Without a key, or when it fails,
   * the event passes and its turn is told why. Results queue in the order the
   * events arrived, whichever call finishes first. A catch-up's events are
   * each classified, and the ones that pass queue together. */
  protected classified(
    runner: Runner,
    agent: Agent,
    job: Job & { trigger: WatchTrigger | CatchUpTrigger | SourceTrigger },
  ) {
    const { trigger } = job;
    const events =
      trigger.type === "source"
        ? []
        : trigger.type === "watch"
          ? [trigger.event]
          : trigger.events.map(({ event }) => event);
    const inputs =
      trigger.type === "source"
        ? [{ source: { provider: trigger.watch.provider, text: trigger.text } }]
        : events.map((event) => ({ event }));
    const interest = trigger.watch.interest_id;
    // Never bypassed: without room the event is dropped, like a full queue.
    if (!this.fits(runner, 0, [interest], inputs.length)) {
      if (trigger.type !== "source")
        console.warn(`Agent ${agent.name} dropped an event to classify`);
      return false;
    }
    runner.classifying += inputs.length;
    if (trigger.type === "source") this.sourceJobs.set(job, agent.key);
    const count = (by: number) => {
      const next = (runner.classifyingIn.get(interest) ?? 0) + by;
      if (next) runner.classifyingIn.set(interest, next);
      else runner.classifyingIn.delete(interest);
    };
    count(1);
    // Hands the queue and Interest room it holds to its queued job, or gives
    // it back. Cancelled, it gives that back at once; its classifier keeps
    // its in-flight place until it settles.
    let roomHeld = true;
    const release = () => {
      if (!roomHeld) return;
      roomHeld = false;
      count(-1);
      runner.classifyingJobs.delete(job);
    };
    let classifying = true;
    const unreserve = () => {
      release();
      if (!classifying) return;
      classifying = false;
      runner.classifying -= inputs.length;
    };
    const lifetime = runner.controller.signal;
    // Source output belongs to its watch registration, which can survive a
    // harness change. Event classification still belongs to its original run.
    const sameRunner = () =>
      this.runners.get(runner.key) === runner &&
      (trigger.type === "source" || !lifetime.aborted);
    const live = () =>
      sameRunner() &&
      !this.cancelled.has(job) &&
      this.stillCurrent(runner, job);
    runner.classifyingJobs.set(job, { live, release });
    // Checked as non-null by the caller.
    const classifier = trigger.watch.classifier as NonNullable<
      EventWatch["classifier"]
    >;
    const outcomes = Promise.all(
      inputs.map((input) =>
        this.classify(runner, agent, classifier, input, live).catch((error) => {
          console.warn(
            `Agent ${agent.name} could not classify an event`,
            error,
          );
          return undefined;
        }),
      ),
    );
    const previous = runner.classified;
    runner.classified = (async () => {
      try {
        await previous;
        const results = await outcomes;
        if (!sameRunner()) return;
        unreserve();
        // Cancelled with wake_cancel while its classifier ran.
        if (this.cancelled.has(job)) return;
        if (trigger.type === "watch" || trigger.type === "source") {
          const [result] = results;
          if (result)
            this.enqueue(runner, {
              ...job,
              trigger: { ...trigger, classifier: result },
            });
          return;
        }
        const passed = events.flatMap((event, index) => {
          const result = results[index];
          return result ? [{ event, classifier: result }] : [];
        });
        if (passed.length)
          this.enqueue(runner, {
            ...job,
            trigger: { ...trigger, events: passed },
          });
      } finally {
        unreserve();
        if (trigger.type === "source") {
          this.sourceJobs.delete(job);
          const object = job.matched?.object;
          if (object && !live()) this.failedSources.add(object);
          if (
            object &&
            sourceCompleted(this.host.record(agent.key).sourceRuns, object)
          )
            await this.completeSource(
              agent.key,
              object,
              job.matched?.revision,
            ).catch((error) =>
              console.warn("Attention source completion was not saved", error),
            );
        }
      }
    })();
    return true;
  }
  /** The classifier's outcome for one event, or undefined when it does not
   * pass or should no longer be acted on. */
  private async classify(
    runner: Runner,
    agent: Agent,
    classifier: NonNullable<EventWatch["classifier"]>,
    input:
      | { event: RelayEvent }
      | { source: { provider: string; text: string } },
    live: () => boolean,
  ): Promise<ClassifierOutcome | undefined> {
    const decisions = this.host.decisions();
    if (!decisions) return notRun();
    // A provider still checking its setup, such as reading a saved key, is
    // waited for rather than let the event pass unchecked. One that cannot
    // confirm its setup is still asked: it may be able to answer.
    await statusKnown(decisions);
    const status = decisions.status();
    if (status === "needs-setup" || status === "unavailable") return notRun();
    // Only the copy of the app that holds the agent sends its events out.
    if (!(await this.claim(runner)) || !live()) return undefined;
    const facts: ClassifierInput =
      "event" in input
        ? {
            classifier,
            event: input.event,
            author: {
              role: input.event.pubkey === agent.owner ? "owner" : "other",
              name: this.host.displayName(agent, input.event.pubkey),
            },
            context: await this.host.context(agent, input.event),
          }
        : { classifier, ...input };
    if (!live()) return undefined;
    const { pass, result } = await classify(decisions, {
      ...facts,
      community: agent.relay,
    });
    return pass ? result : undefined;
  }
  /** What `event` wakes now, and whether other matching watches still wait
   * for its channel's roster to be confirmed. Mentions wake an agent only in
   * what the owner's app hears for the owner: an event it has only because
   * watches keep its channel live, or looked the channel up, is not
   * `addressable`, and only watches hear it. */
  protected heard(
    runner: Runner,
    agent: Agent,
    event: RelayEvent,
    addressable: boolean,
    done: ReadonlySet<string> = new Set(),
  ): Heard {
    if (this.stopped[runner.key]?.[event.id] !== undefined)
      return { triggers: [] };
    // A one-to-one DM is always addressed to the other member, whoever else it
    // names, so no mention is needed. Only new messages: an edit is not a new
    // turn, and a reaction is not conversation. A group DM still needs the
    // mention.
    if (
      addressable &&
      event.kind === 9 &&
      event.pubkey !== agent.pubkey &&
      this.host.dm(agent, event)
    )
      return { triggers: [{ type: "mention", event }] };
    // An addressed event the owner's app hears for the owner never reaches a
    // watch. Only conversation starts a run, not an encrypted DM (kind 4) it
    // cannot read yet. A reaction to its message is not addressed, so a watch
    // can still hear it. One from someone who can't direct the agent is heard
    // as if untagged: a watch takes it only as what it watches for.
    if (addressable && addressedTo(event, agent.pubkey)) {
      if (!CHAT_KINDS.includes(event.kind)) return { triggers: [] };
      if (this.takesAsMention(agent, event))
        return { triggers: [{ type: "mention", event }] };
    }
    // Nor does one a plugin delivered as a mention.
    if (runner.delivered.has(event.id)) return { triggers: [] };
    // An agent whose Attention waits for startup, or for its attention on the
    // relay, holds what it would hear.
    const pending = !!agent.attentionPending;
    const waiting = !agent.attentionEnabled && (pending || this.starting());
    if (!agent.attentionEnabled && !waiting) return { triggers: [] };
    const matches = this.watches(runner, agent).filter(
      ({ slug, watch }) => !done.has(slug) && watchMatches(watch, event),
    );
    // While its relay set is read, its watches may differ from the ones
    // here, so one none of them takes waits too: catch-up reads only up to
    // the connect on a channel live covers, and the set's watches match it
    // once it is read. Not one no watch could take, or in a channel it can't
    // read.
    if (!matches.length) {
      if (
        !(waiting && pending) ||
        !watchable(event) ||
        this.host.reads(agent, event) === false
      )
        return { triggers: [] };
      this.heldPending.add(agent.key);
      return { triggers: [], held: true };
    }
    if (waiting) {
      // Not for a stream last seen hidden: Attention was off then, so showing
      // it wakes nothing from before. While its relay set is read, a watch
      // that set brings may still take it.
      const hidden = (match: (typeof matches)[number]) => {
        const key = streamOf(agent.key, { ...match, event });
        return !!key && !!this.checkpoints[key]?.hidden;
      };
      const discarded = matches.filter(hidden).map(({ slug }) => slug);
      if (discarded.length === matches.length && !pending)
        return { triggers: [] };
      if (pending) this.heldPending.add(agent.key);
      else this.heldForStartup = true;
      return { triggers: [], held: true, discarded };
    }
    const reads = this.host.reads(agent, event);
    if (reads === undefined) return { triggers: [], held: true };
    if (!reads) return { triggers: [] };
    const destinations = matches.map(({ watch }) =>
      watch.channel
        ? this.host.member(agent, { tags: [["h", watch.channel]] })
        : true,
    );
    const triggers = matches.flatMap((match, index) =>
      destinations[index] ? [{ type: "watch" as const, event, ...match }] : [],
    );
    return {
      triggers,
      discarded: matches.flatMap(({ slug }, index) =>
        destinations[index] === false ? [slug] : [],
      ),
      ...(destinations.includes(undefined) ? { held: true as const } : {}),
    };
  }
  /** Whether a tagged chat event goes to the agent's mention path: one that
   * may be its owner's (`mayDirect`), or in a DM its owner can't read, which
   * no watch hears. */
  protected takesAsMention(agent: Agent, event: RelayEvent) {
    return (
      mayDirect(event, agent.owner, agent.pubkey, (pubkey) =>
        this.host.profile?.(agent, pubkey),
      ) || !!this.host.ownerHidden?.(agent, event)
    );
  }
  /** The job as it should run now, or undefined when it should not run: a
   * watch's event is matched again against the agent's current attention, so
   * one turned off, disabled, removed, replaced or changed since it was
   * queued wakes nothing, even if it now matches again. */
  protected current(runner: Runner, agent: Agent, job: Job): Job | undefined {
    const { trigger } = job;
    if (job.guardedWake && !job.guardedWake.current()) return undefined;
    if (job.sourceCurrent && !job.sourceCurrent()) return undefined;
    if (trigger.type === "source" && job.matched) {
      const { object, epoch } = job.matched;
      return agent.attentionEnabled &&
        epoch === runner.epoch &&
        agent.attention[object.slug] === object &&
        object.value.type === "source" &&
        object.value.enabled &&
        !interestPaused(agent.attention, object.value.interest_id)
        ? job
        : undefined;
    }
    if (trigger.type !== "watch" && trigger.type !== "catch-up") return job;
    if (!agent.attentionEnabled) return undefined;
    if (
      !job.matched ||
      job.matched.epoch !== runner.epoch ||
      agent.attention[trigger.slug] !== job.matched.object
    )
      return undefined;
    if (trigger.type === "catch-up") {
      const match = this.watches(runner, agent).find(
        ({ slug }) => slug === trigger.slug,
      );
      const events = trigger.events.filter(
        ({ event }) => match && watchMatches(match.watch, event),
      );
      if (!match || !events.length) return undefined;
      return {
        ...job,
        trigger: {
          type: "catch-up",
          slug: trigger.slug,
          watch: match.watch,
          ...(match.interest ? { interest: match.interest } : {}),
          events,
          ...(trigger.skipped ? { skipped: true } : {}),
        },
      };
    }
    const match = this.watches(runner, agent).find(
      ({ slug, watch }) =>
        slug === trigger.slug && watchMatches(watch, trigger.event),
    );
    if (!match) return undefined;
    return {
      ...job,
      trigger: {
        type: "watch",
        event: trigger.event,
        ...match,
        ...(trigger.classifier ? { classifier: trigger.classifier } : {}),
      },
    };
  }

  /** Whether `job`, already started, should still run: the rule `current()`
   * applies to a queued job, asked again for work a type queued itself. */
  protected stillCurrent(runner: Runner, job: Job) {
    if (job.guardedWake && !job.guardedWake.current()) return false;
    const agent = this.host.agent(runner.key);
    if (!agent) return false;
    const { trigger } = job;
    if (addressed(trigger)) return true;
    if (
      trigger.type === "watch" ||
      trigger.type === "catch-up" ||
      trigger.type === "source"
    )
      return !!this.current(runner, agent, job);
    // A timer occurrence belongs to the object and epoch it fell due under:
    // attention off and on again, or a disable and rearm, voids it.
    const object = agent.attention[trigger.slug];
    return (
      agent.attentionEnabled &&
      !!job.matched &&
      job.matched.epoch === runner.epoch &&
      object === job.matched.object &&
      object.value.type === "timer" &&
      object.value.enabled &&
      !interestPaused(agent.attention, object.value.interest_id)
    );
  }
}
