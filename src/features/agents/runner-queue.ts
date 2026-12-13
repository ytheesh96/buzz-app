// AgentRunners methods: queue. A layer of the class in runner.ts.
import type { Agent, RegisteredAgentType } from "./types";
import { threadReference } from "../relay/thread-reference";
import {
  type ConversationWake,
  placeOf,
  wakeAnchor,
} from "../agent-harness/plugin-wake";
import {
  fallbackNotice,
  gatewayRoutes,
  TURN_READINESS_WAIT_MS,
  SELECTION_PENDING_NOTICE,
  unattributedNotice,
} from "./gateway/route";
import type { Job, Runner } from "./runner-types";
import { interestOf, addressed, laneOf } from "./runner-helpers";
import { RATE_WINDOW_MS, INTEREST_LANES } from "./runner-limits";
import { AgentRunnersControl } from "./runner-control";

export abstract class AgentRunnersQueue extends AgentRunnersControl {
  /** Queues `job`, or drops it when the lane is full; returns whether queued. */
  protected enqueue(runner: Runner, job: Job) {
    // Like a tag, a mention a plugin delivered (`deliverMention`) means no
    // watch turn for the same message.
    if (
      job.trigger.type === "watch" &&
      runner.delivered.has(job.trigger.event.id)
    )
      return true;
    if (job.trigger.type === "mention") {
      runner.mentioned.set(job.trigger.event.id, job.trigger.event.created_at);
      if (job.startupContext === undefined)
        job.startupContext = job.trigger.resumed ? null : {};
    }
    const now = Date.now();
    const lane = laneOf(job.trigger);
    const rate = runner.rates[lane];
    const queue = runner.queues[lane];
    if (now - rate.windowStart >= RATE_WINDOW_MS) {
      rate.windowStart = now;
      rate.admitted = 0;
    }
    const interest = interestOf(job.trigger);
    if (
      !this.fits(
        runner,
        lane === "mention" ? 1 : 0,
        interest === undefined ? [] : [interest],
        0,
      )
    ) {
      if (runner.activityClaimed) {
        this.showWork(runner, job);
        job.work?.finish({
          ok: false,
          error:
            "Agent is busy and could not queue this request. Try again when it finishes.",
        });
      }
      console.warn(
        `Agent ${this.host.agent(runner.key)?.name} dropped an event`,
      );
      return false;
    }
    rate.admitted++;
    this.charged.set(job, rate.windowStart);
    if (runner.activityClaimed) this.showWork(runner, job);
    queue.push(job);
    void this.drain(runner);
    return true;
  }
  /** Drops the queued mentions. `forget` forgets the resumed ones saved as
   * working too; otherwise they stay saved for the copy that runs the agent. */
  protected dropMentions(runner: Runner, forget = false) {
    const resumed = runner.queues.mention.flatMap(({ trigger }) =>
      trigger.type === "mention" && trigger.resumed ? [trigger.event.id] : [],
    );
    for (const job of [...runner.queues.mention])
      job.guardedWake?.drop("unavailable");
    runner.queues.mention.length = 0;
    if (forget && resumed.length) this.unmark(runner.key, resumed);
  }

  protected showWork(runner: Runner, job: Job, destination?: ConversationWake) {
    if (job.work) return;
    const trigger = job.trigger;
    const wake =
      destination ??
      (trigger.type === "plugin" || trigger.type === "attention"
        ? trigger
        : undefined);
    const event =
      trigger.type === "mention" ? trigger.event : wake && wakeAnchor(wake);
    if (!event) return;
    const agent = this.host.agent(runner.key);
    const scope = agent && this.host.scope(agent);
    const channelId =
      wake?.channel ??
      job.channelId ??
      event.tags.find(([key]) => key === "h")?.[1];
    if (!scope || !channelId) return;
    const channel = this.host.channel(agent, event);
    // A mention's work is where its turn will be, by the turn's own rule:
    // a thread on a top-level mention, from the start, or where a resumed
    // turn was placed. `placed` moves it if a plugin places the turn
    // elsewhere. A DM is answered at its top level, so its work stays there.
    const place =
      trigger.type === "mention" && channel?.channelType !== "dm"
        ? placeOf(
            trigger,
            channelId,
            channel?.channelType === "solo",
            job.placed?.placement,
          )
        : undefined;
    const threadRootId =
      place && "root" in place ? place.root : threadReference(event)?.rootId;
    const thread = place
      ? "root" in place
      : threadRootId &&
        channel?.channelType !== "solo" &&
        channel?.channelType !== "dm";
    const soloChat =
      channel?.channelType === "solo" &&
      !channel.cached &&
      !channel.pending &&
      !channel.metadataPending;
    const conversationName = channel?.name?.trim();
    job.work = this.host.activity.begin(
      {
        scope,
        agent: runner.member.pubkey,
        channelId,
        messageId: event.id,
        ...(wake
          ? {
              syntheticMessage: true,
              ...(trigger.type === "timer"
                ? { attentionTimerId: trigger.slug }
                : {}),
              ...(wake.text ? { requestText: wake.text } : {}),
            }
          : {}),
        threadRootId: threadRootId ?? event.id,
        sourceRootId:
          channel?.channelType === "solo" ||
          channel?.channelType === "dm" ||
          (wake && !wake.root)
            ? null
            : (threadRootId ?? event.id),
        ...(thread ? { thread: true } : {}),
        ...(soloChat ? { soloChat: true } : {}),
        ...(soloChat && conversationName ? { conversationName } : {}),
      },
      // A resumed mention must not reuse its resume marker on retry.
      addressed(trigger) && !job.guardedWake
        ? () =>
            void this.enqueue(runner, {
              trigger:
                trigger.type === "mention"
                  ? { type: "mention", event: trigger.event }
                  : trigger,
              startupContext: job.startupContext,
              ...(job.channelId ? { channelId: job.channelId } : {}),
              ...(job.nativePlacement ? { nativePlacement: true } : {}),
              ...(job.note ? { note: job.note } : {}),
              ...(job.placed ? { placed: job.placed } : {}),
            })
        : undefined,
      trigger.type === "mention"
        ? { author: trigger.event.pubkey, text: trigger.event.content }
        : undefined,
    );
    if (
      !soloChat &&
      channel?.channelType === "solo" &&
      channel.pending &&
      !channel.cached &&
      !channel.metadataPending
    ) {
      const starting = this.host.starting?.(agent, channelId);
      if (starting)
        void starting.then(
          () => {
            const confirmed = this.host.channel(agent, event);
            if (
              confirmed?.channelType === "solo" &&
              !confirmed.cached &&
              !confirmed.metadataPending
            )
              job.work?.confirmSolo(confirmed.name ?? undefined);
          },
          () => {},
        );
    }
  }

  // Mentions run one at a time, in arrival order. Beside them, attention work
  // runs in Janet's lanes: each Interest's jobs one at a time, in arrival
  // order and then a due timer, and at most INTEREST_LANES Interests at once;
  // a freed lane goes to the oldest waiting job. Each job runs the agent as it
  // is when the job starts. While its community's session is not live the
  // queue pauses and update() resumes it; a type that cannot run drops what is
  // queued. A mention run that ignores its deadline stops holding its lane
  // when the deadline passes; an Interest's lane is held until its work
  // settles, so its turns never overlap, up to TIMEOUT_LIMIT_MS. Runs are not
  // otherwise fenced.
  protected async drain(runner: Runner) {
    if (runner.running || runner.transitioning) return;
    runner.running = true;
    while (this.runners.get(runner.key) === runner) {
      const agent = this.host.ready(runner.key);
      if (agent) delete runner.changed;
      const type = runner.type;
      const run = type?.run;
      // A reload pauses new starts; custody and queued work wait for it.
      if (!agent && type && run && this.retained(runner)) break;
      // An agent this copy cannot run is left to another copy of the app.
      if (!agent || !type || !run) {
        if (agent) {
          this.host.activity.clear(runner.scope, runner.member.pubkey);
          this.dropMentions(runner);
          runner.queues.watch.length = 0;
        }
        await this.release(runner);
        // It may have come back into view, or gained its type, meanwhile.
        if (this.host.ready(runner.key) !== agent || runner.type !== type)
          continue;
        break;
      }
      // Every copy of the app on this machine hears the same events; only the
      // one holding the agent runs them. Asked on every wake too, so a copy
      // takes over within a tick of the holder quitting or letting go.
      const held = await this.claim(runner);
      if (!held) {
        this.host.activity.clear(runner.scope, runner.member.pubkey);
        runner.activityClaimed = false;
        // Only confirmed custody elsewhere discards this copy's work. An
        // uncertain claim stays closed and retries the same queues on a wake.
        if (held === false) {
          this.dropMentions(runner);
          runner.queues.watch.length = 0;
        }
        break;
      }
      // Retype may have reserved this idle runner while claim was pending.
      if (runner.transitioning) break;
      // The agent or its type may have changed meanwhile.
      if (this.host.ready(runner.key) !== agent || runner.type !== type)
        continue;
      runner.activityClaimed = true;
      for (const queued of runner.queues.mention) this.showWork(runner, queued);
      const next = this.next(runner, agent);
      if (!next) break;
      // Taking a job made room: held and backlogged work may go in now.
      this.admit(runner);
      if (next.job) this.start(runner, agent, type, run, next.lane, next.job);
    }
    runner.running = false;
  }
  /** The job a free lane starts next, taken from its queue; its `job` is
   * undefined when the one taken is no longer current. */
  private next(
    runner: Runner,
    agent: Agent,
  ): { lane: string; job: Job | undefined } | undefined {
    const { mention, watch } = runner.queues;
    if (mention.length && !runner.busy.has("mention"))
      return {
        lane: "mention",
        job: this.current(runner, agent, mention.shift() as Job),
      };
    const attention = runner.busy.size - (runner.busy.has("mention") ? 1 : 0);
    if (attention >= INTEREST_LANES) return undefined;
    const lane = (job: Job) => `interest/${interestOf(job.trigger)}`;
    const index = watch.findIndex((job) => !runner.busy.has(lane(job)));
    if (index >= 0) {
      const [queued] = watch.splice(index, 1) as [Job];
      return { lane: lane(queued), job: this.current(runner, agent, queued) };
    }
    // A due timer, of an Interest with nothing running or waiting.
    const timer = this.dueTimer(
      runner,
      agent,
      (interest) =>
        !runner.busy.has(`interest/${interest}`) &&
        !watch.some((job) => interestOf(job.trigger) === interest),
    );
    return timer && { lane: lane(timer), job: timer };
  }
  /** The membership's gateway route, this turn's context and its harness's
   * upstream base, frozen before the type is asked to run, as `gateway`. A
   * type that names no harness, whose harness this build gives no upstream
   * (including any harness under an invalid runtime descriptor, which fails
   * open), or whose harness the gateway doesn't enable for this membership
   * keeps its existing behavior, without a notice. While an access check is
   * in flight, such as the first one at cold start, the turn waits for it
   * for up to `TURN_READINESS_WAIT_MS`, or until the turn is cancelled. A
   * blocked `auth` route (a 401 or 403) then fails the turn, and so does one
   * still pending after the wait, whose answer could yet be a denial. Any
   * other blocked route runs it with its own configuration and none of the
   * Buzz context, as `gatewayFallback`, and notes that on a mention's
   * request. The choice is made here, before dispatch, so nothing is ever
   * replayed. A turn whose access is revoked after dispatch is the harness's
   * to fail visibly. An `attribution` type's turn never waits or fails here:
   * it takes the route as it stands, and any blocked route, `auth` and
   * `readiness_pending` included, runs it unattributed with a notice. A
   * harness a plugin's list leaves out (`GatewayRoutes.excludes`) runs with
   * its own configuration, without a notice, whatever the route: a turn
   * waits for the list first, within the same cap, and then neither waits
   * for nor rechecks an access check. An `attribution` turn doesn't wait for
   * the list either: while it is unknown, the turn runs unattributed with
   * `SELECTION_PENDING_NOTICE`, unless its route is already external. */
  protected async gatewayRouting(
    agent: Agent,
    type: RegisteredAgentType,
    job: Job,
    anchor: ConversationWake | undefined,
    signal: AbortSignal,
  ) {
    const harness = type.gateway?.harness;
    const upstream = harness && gatewayRoutes.upstream(harness);
    if (!upstream) return {};
    const attribution = type.gateway?.mode === "attribution";
    // Attribution never holds a turn, for the plugin's list or an access
    // check. A list that leaves this harness out, or a route already
    // external, runs it on its own configuration without a notice. While the
    // list is unknown, it runs unattributed with a notice that says only
    // that, since no access check has gone out yet.
    if (attribution) {
      if (gatewayRoutes.excludes(harness)) return {};
      if (gatewayRoutes.selecting) {
        if (gatewayRoutes.routeFor(agent.key).kind === "external") return {};
        const notice = SELECTION_PENDING_NOTICE;
        job.work?.notice(notice);
        return {
          gatewayFallback: Object.freeze({
            reason: "readiness_pending" as const,
            notice,
          }),
        };
      }
    }
    // One cap for the list and the access check together.
    const wait = attribution
      ? undefined
      : AbortSignal.any([signal, AbortSignal.timeout(TURN_READINESS_WAIT_MS)]);
    // The list first, so a harness it leaves out never waits for, or
    // rechecks, an access check. A route already external, such as an
    // unlisted community's, doesn't wait for the list.
    if (
      wait &&
      gatewayRoutes.selecting &&
      gatewayRoutes.routeFor(agent.key).kind !== "external"
    ) {
      await gatewayRoutes.selectionForTurn(wait);
      signal.throwIfAborted();
    }
    // A harness the plugin's list leaves out keeps its own configuration
    // whatever the route, so a partial list never fails its turns.
    if (gatewayRoutes.excludes(harness)) return {};
    // Attribution takes the route as it stands, while any check carries on
    // for later turns.
    const route = await gatewayRoutes.routeForTurn(agent.key, wait);
    signal.throwIfAborted();
    if (route.kind === "external") return {};
    if (route.kind === "blocked") {
      if (attribution) {
        const notice = unattributedNotice(route.reason);
        job.work?.notice(notice);
        return {
          gatewayFallback: Object.freeze({ reason: route.reason, notice }),
        };
      }
      if (route.reason === "auth" || route.reason === "readiness_pending")
        throw new Error(route.message);
      const notice = fallbackNotice(route.reason);
      job.work?.notice(notice);
      return {
        gatewayFallback: Object.freeze({ reason: route.reason, notice }),
      };
    }
    if (!route.harnesses.includes(harness)) return {};
    const turn = this.gatewayTurn(agent, job, anchor);
    return { gateway: Object.freeze({ route, turn, upstream }) };
  }
}
