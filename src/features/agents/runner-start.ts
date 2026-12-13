// AgentRunners methods: start. A layer of the class in runner.ts.
import { hasInvocationIntent } from "./session-admission";
import type { Agent, AgentHandle, RegisteredAgentType } from "./types";
import { channelOf, createRunnerHandle, seconds } from "./runner-handle";
import type { TurnPick } from "./model-routes";
import type { LocalAgentActivity, StepOrigin } from "./local-activity";
import type { MentionRefusal } from "./owner-attestation";
import { threadReference } from "../relay/thread-reference";
import { wake, wakePrompt } from "../agent-harness/wakes";
import { wakeAnchor } from "../agent-harness/plugin-wake";
import { sourceCompleted, timerSpent, timerState } from "./attention";
import { setAttention } from "./store";
import type { Job, Runner, RunnerHost } from "./runner-types";
import {
  addressed,
  conversationWake,
  pickFor,
  withNotes,
  standalone,
  message,
} from "./runner-helpers";
import { TIMEOUT_LIMIT_MS } from "./runner-limits";
import { AgentRunnersQueue } from "./runner-queue";

export abstract class AgentRunnersStart extends AgentRunnersQueue {
  /** Runs `job` in `lane`, holding the lane until it may take another. */
  protected start(
    runner: Runner,
    agent: Agent,
    type: RegisteredAgentType,
    run: NonNullable<RegisteredAgentType["run"]>,
    lane: string,
    job: Job,
  ) {
    runner.busy.add(lane);
    if (lane !== "mention") runner.active.set(lane, { job, at: seconds() });
    this.noteWorking();
    if (job.trigger.type === "source") this.sourceJobs.set(job, agent.key);
    const lifetime = runner.controller.signal;
    const signal = AbortSignal.any([
      lifetime,
      AbortSignal.timeout(type.timeoutMs ?? 60_000),
    ]);
    const anchor = conversationWake(job.trigger, "");
    this.showWork(runner, job, anchor);
    const handle = this.handleFor(runner, agent, true, job.work);
    const destination = !addressed(job.trigger) ? anchor : undefined;
    const working = this.working(
      runner,
      anchor ? { ...job, trigger: anchor, channelId: anchor.channel } : job,
      agent,
    );
    const trigger = job.trigger;
    const named =
      trigger.type === "mention"
        ? (title: string) => this.host.named(agent, trigger.event, title)
        : undefined;
    let attempted = false;
    let rootRefused = false;
    const woke = () => {
      attempted = true;
      if (!addressed(trigger) && job.matched)
        this.host.woke?.(
          agent.key,
          job.matched.object,
          trigger.type === "watch"
            ? [trigger.event]
            : trigger.type === "catch-up"
              ? trigger.events.map(({ event }) => event)
              : undefined,
        );
    };
    const invoke: typeof run = (delivery) => {
      woke();
      return run(delivery);
    };
    const completion = Promise.resolve().then(async () => {
      this.assertProtected(agent, type, handle);
      if (
        trigger.type === "mention" &&
        !(type.invocationRouting && this.host.routeConversation)
      ) {
        const { event } = trigger;
        const thread = threadReference(event);
        const channelId =
          job.channelId ?? event.tags.find(([tag]) => tag === "h")?.[1];
        if (
          thread &&
          channelId &&
          hasInvocationIntent({
            agent: agent.key,
            owner: agent.owner,
            invocationId: event.id,
            event,
            source: { channelId, root: thread.rootId },
          })
        )
          throw new Error(
            "Invocation routing is unavailable for this agent. Restore it and retry.",
          );
      }
      // Asked while the turn starts; the harness reads it on delivery. A
      // resumed mention keeps what its first turn was given, and a Solo
      // chat's turns are at its top level, wherever a plugin would put them.
      const mentionChannel =
        trigger.type === "mention" &&
        !trigger.resumed &&
        trigger.event.pubkey === agent.owner
          ? (job.channelId ?? channelOf(trigger.event))
          : undefined;
      const placing =
        trigger.type === "mention" &&
        mentionChannel &&
        this.host.placeMention &&
        this.host.flatChannel?.(agent, mentionChannel) !== true
          ? this.host
              .placeMention(agent, mentionChannel, trigger.event, signal)
              .catch(() => ({}))
          : undefined;
      // Before any type code (its models included) runs for this turn.
      const routing = await this.gatewayRouting(
        agent,
        type,
        job,
        anchor,
        signal,
      );
      const owned = await pickFor(job.trigger, agent, type);
      // A watch or timer run as a standalone turn keeps its own picks: the
      // harness starts it on its default, so no route chooses for it.
      const runsAlone = !addressed(trigger) && !anchor && !!type.runOnce;
      const choose = runsAlone
        ? undefined
        : await this.host.route?.(
            agent,
            type,
            trigger,
            trigger.type === "mention"
              ? {
                  channelId: job.channelId ?? channelOf(trigger.event) ?? "",
                  root:
                    threadReference(trigger.event)?.rootId ?? trigger.event.id,
                }
              : anchor && {
                  channelId: anchor.channel,
                  ...(anchor.root ? { root: anchor.root } : {}),
                },
            owned,
            signal,
          );
      // The harness's Stop for this request, once it offers one.
      let harnessStop: (() => Promise<void>) | undefined;
      let selecting = false;
      let chosen: Promise<TurnPick | undefined> | undefined;
      // Asked by the harness as the turn starts, once: Stop meanwhile ends
      // the choice, and the request with it.
      const route =
        choose &&
        (() =>
          (chosen ??= (async () => {
            const stop = new AbortController();
            selecting = true;
            job.work?.interruptible(async () => {
              stop.abort(new Error("The owner stopped the request"));
              await harnessStop?.().catch(() => {});
            });
            try {
              const { routed, ended, ...pick } = await choose(
                AbortSignal.any([lifetime, stop.signal]),
              );
              // The conversation's last routed turn ends with its work.
              if (ended) void working.settled.then(ended, ended);
              // The turn's activity says what its route chose, and why.
              if (routed)
                job.work?.notice(
                  `${routed.route.label}${routed.fallback ? " fell back to" : " chose"} ${routed.label}${routed.rationale ? `: ${routed.rationale}` : ""}`,
                );
              return pick;
            } catch (error) {
              if (stop.signal.aborted) return undefined;
              throw error;
            } finally {
              selecting = false;
              if (harnessStop) job.work?.interruptible(harnessStop);
            }
          })()));
      // A route's pick is the turn's, chosen as it starts.
      const pick = route ? {} : owned;
      const start = await this.host.start(agent);
      if (!start.ok) throw new Error(start.reason);
      const team = this.host.team(agent.key);
      let admission:
        | ReturnType<NonNullable<RunnerHost["prepareSession"]>>
        | undefined;
      const prepareSession: NonNullable<
        import("./types").Delivery["prepareSession"]
      > = async (placement, deferred = false) => {
        admission ??=
          this.host.prepareSession?.(
            agent,
            type,
            addressed(job.trigger) ? job.trigger : (anchor ?? job.trigger),
            placement,
            deferred ? lifetime : signal,
          ) ?? Promise.resolve(undefined);
        const admitted = await admission;
        if (admitted) job.work?.associate(admitted.session);
        return admitted
          ? {
              session: admitted.session,
              ...(admitted.context ? { context: admitted.context } : {}),
            }
          : undefined;
      };
      const asked: import("./mention-placement").PlacedMention =
        (await placing) ?? {};
      signal.throwIfAborted();
      const placement = job.placed
        ? job.placed.placement
        : trigger.type === "mention" && mentionChannel
          ? await this.placedIn(
              runner,
              mentionChannel,
              trigger.event,
              asked.placement,
            )
          : undefined;
      signal.throwIfAborted();
      // The turn's own notes: they go with this delivery, wherever the
      // harness keys its conversation, and never to another request.
      const notes = job.placed
        ? (job.placed.notes ?? [])
        : [job.note, asked.note].filter((text): text is string => !!text);
      // Where the turn lives, decided once here for every harness: they take
      // their session, context and default `send` target from it. Left to
      // the harness (`turnOf`, by the same rule) when the channel's kind
      // can't be read.
      const place = await this.placeTurn(agent, job, placement, signal);
      signal.throwIfAborted();
      working.placed(
        place,
        placement || notes.length
          ? {
              ...(placement ? { placement } : {}),
              ...(notes.length ? { notes } : {}),
            }
          : undefined,
      );
      // Most harnesses follow placement. A harness that decides its own reply
      // root can supply that root without changing the session's notes address.
      const startupContext = job.startupContext;
      const placedInThread = placement && "root" in placement;
      let checkedContext = false;
      const startup =
        trigger.type === "mention" && mentionChannel && startupContext
          ? {
              state: startupContext,
              read: (
                channel: string,
                replyRoot?: string,
                restored?: string,
              ) => {
                if (
                  channel !== mentionChannel ||
                  (replyRoot === undefined
                    ? placedInThread
                    : replyRoot !== trigger.event.id)
                )
                  return;
                if (restored !== undefined) return restored;
                if (checkedContext) return;
                checkedContext = true;
                return this.host.mentionContext?.(
                  agent,
                  mentionChannel,
                  trigger.event,
                );
              },
            }
          : undefined;
      signal.throwIfAborted();
      const turnHandle =
        notes.length || startup ? withNotes(handle, notes, startup) : handle;
      // The gateway's context names the conversation the turn moved to.
      const routed =
        placement && routing.gateway
          ? {
              ...routing,
              gateway: Object.freeze({
                ...routing.gateway,
                turn: this.gatewayTurn(agent, job, anchor, placement),
              }),
            }
          : routing;
      const routingTrigger = addressed(job.trigger) ? job.trigger : anchor;
      const routeConversation = this.host.routeConversation;
      const delivery = Object.freeze({
        trigger: job.trigger,
        ...(routingTrigger && routeConversation
          ? {
              routeConversation: async (
                placement: Parameters<
                  NonNullable<import("./types").Delivery["routeConversation"]>
                >[0],
                admissionSignal = signal,
              ) => {
                const route = await routeConversation(
                  agent,
                  type,
                  routingTrigger,
                  placement,
                  admissionSignal,
                  job.nativePlacement,
                  routingTrigger.type === "mention"
                    ? working.pinNativePlacement
                    : undefined,
                );
                if (route) {
                  admissionSignal.throwIfAborted();
                  job.work?.routed(route);
                } else if (routingTrigger.type === "mention") {
                  admissionSignal.throwIfAborted();
                  // Ordinary turns keep the best-effort recovery write. A
                  // matching router awaits the pin when it chooses native.
                  void working.pinNativePlacement();
                  job.nativePlacement = true;
                }
                return route;
              },
            }
          : {}),
        ...(type.sessionAdmission ? { prepareSession } : {}),
        ...(place ? { place } : {}),
        ...(placement ? { placement } : {}),
        ...(job.channelId ? { channelId: job.channelId } : {}),
        ...routed,
        agent: turnHandle,
        config: start.config,
        revisions: start.revisions,
        ...(start.synced && { synced: start.synced }),
        ...pick,
        ...(route ? { route } : {}),
        ...(team ? { team } : {}),
        signal,
        ...(job.guardedWake ? { accepted: job.guardedWake.accepted } : {}),
        workingUntil: working.hold,
        ...(job.work
          ? {
              ignored: (refusal?: MentionRefusal) => job.work?.remove(refusal),
              acknowledged: (input?: Readonly<{ steering?: true }>) => {
                job.work?.started();
                job.work?.acknowledged(input);
                void admission?.then((admitted) => admitted?.acknowledged());
              },
              superseded: () => job.work?.supersede(),
              interruptible: (stop: () => Promise<void>) => {
                harnessStop = stop;
                // While a route chooses, its Stop calls this one too.
                if (!selecting) job.work?.interruptible(stop);
              },
              action: (eventId: string, observedAt?: number) =>
                job.work?.action(eventId, observedAt),
              step: (tool: string, target?: string, origin?: StepOrigin) =>
                job.work?.step(tool, target, origin),
            }
          : {}),
        ...(!job.work && type.sessionAdmission
          ? {
              acknowledged: () => {
                void admission?.then((admitted) => admitted?.acknowledged());
              },
            }
          : {}),
        ...(named ? { named } : {}),
        current: () =>
          !lifetime.aborted &&
          this.stillCurrent(runner, job) &&
          (!destination ||
            this.host.member(agent, wakeAnchor(destination)) === true),
      });
      const runOnce = type.runOnce?.bind(type);
      if (addressed(trigger)) {
        if (job.guardedWake && !delivery.current()) return;
        return invoke(delivery);
      }
      if (anchor) {
        if (!delivery.current()) return;
        if (anchor.root) {
          if (!(await this.rootInChannel(agent, anchor.channel, anchor.root))) {
            rootRefused = true;
            throw new Error("The delivery root is not in its channel");
          }
          if (!delivery.current()) return;
        }
        const wakeText = async () => {
          const text = await wakePrompt(
            handle,
            trigger,
            trigger.slug.replace(/^watch\//, ""),
            delivery.current,
            { includeReview: !type.conversationAddsAttention },
          );
          if (text !== undefined) job.work?.requestText(text);
          return text;
        };
        const text = await wakeText();
        if (!text || !delivery.current()) return;
        return invoke({
          ...delivery,
          channelId: anchor.channel,
          trigger: { ...anchor, text },
          wakeText,
        });
      }
      if (!runOnce) return invoke(delivery);
      // A watch or timer is a standalone turn; this lane is held until it ends.
      delivery.workingUntil(
        wake(
          handle,
          trigger,
          delivery.current,
          (key, prompt) =>
            standalone(lifetime, (signal) => {
              woke();
              return runOnce({ delivery, key, signal, prompt });
            }),
          type.title,
        ),
      );
    });
    void working.settled
      .then(async () => {
        job.guardedWake?.current();
        job.guardedWake?.drop();
        this.sourceJobs.delete(job);
        if (
          lifetime.aborted ||
          !working.ok() ||
          !attempted ||
          !this.stillCurrent(runner, job)
        ) {
          if (trigger.type === "source" && job.matched)
            this.failedSources.add(job.matched.object);
          return;
        }
        const object = job.matched?.object;
        if (!object) return;
        if (
          trigger.type === "source" &&
          sourceCompleted(this.host.record(agent.key).sourceRuns, object)
        )
          await this.completeSource(agent.key, object, job.matched?.revision);
        if (trigger.type === "timer")
          await this.host.change(
            agent.key,
            (record) =>
              record.attention[object.slug] === object &&
              timerSpent(
                trigger.timer,
                timerState(
                  trigger.timer,
                  record.timers?.[object.slug],
                  Math.floor(Date.now() / 1000),
                ),
                Math.floor(Date.now() / 1000),
              )
                ? setAttention(record, object.slug, null)
                : record,
            false,
            { slug: object.slug, head: job.matched?.revision },
          );
      })
      .catch((error) =>
        console.warn("Completed subscription was not removed", error),
      );
    // Set only for a wake that delivers to a conversation.
    const reported =
      destination &&
      trigger.type !== "mention" &&
      trigger.type !== "plugin" &&
      trigger.type !== "attention"
        ? { key: `${agent.key}\0${trigger.slug}`, trigger, destination }
        : undefined;
    // Handover expiry releases the queue, never the actual work's outcome.
    void completion.then(
      () => {
        if (!attempted) job.work?.remove();
        working.release();
        if (reported) this.reportedWakes.delete(reported.key);
      },
      (error) => {
        if (!attempted && !this.stillCurrent(runner, job)) job.work?.remove();
        working.release({ ok: false, error: message(error) });
        // A wake that fails before its turn is handed over has no harness to
        // report it, so it says so where its turn would have been, once until
        // one of its turns starts again.
        if (
          !reported ||
          lifetime.aborted ||
          this.reportedWakes.has(reported.key) ||
          !this.stillCurrent(runner, job) ||
          this.host.member(agent, wakeAnchor(reported.destination)) !== true
        )
          return;
        this.reportedWakes.add(reported.key);
        const what = reported.trigger.type === "timer" ? "timer" : "watch";
        const slug = reported.trigger.slug.replace(/^watch\//, "");
        // A root refused as not in its channel is not replied to.
        const root = rootRefused ? undefined : reported.destination.root;
        void handle
          .publish({
            kind: 9,
            content: `⚠️ My ${what} ${slug} woke me but its turn couldn't start: ${message(error).slice(0, 500)}`,
            tags: [
              ["h", reported.destination.channel],
              ...(root ? [["e", root, "", "reply"]] : []),
              ["p", agent.owner],
            ],
          })
          .catch((failure) =>
            console.warn("A failed wake could not be reported", failure),
          );
      },
    );
    const aborted = new Promise<never>((_, reject) => {
      if (signal.aborted) reject(signal.reason);
      signal.addEventListener("abort", () => reject(signal.reason), {
        once: true,
      });
    });
    const returned = Promise.race([completion, aborted]).catch((error) => {
      if (!lifetime.aborted)
        console.error(`Agent run failed: ${agent.name}`, error);
    });
    // An Interest's next turn waits for all of this one's work, however it
    // handed it off, as Janet's lanes do.
    const held =
      lane === "mention"
        ? returned
        : returned.then(() =>
            Promise.race([
              working.settled,
              new Promise<void>((resolve) => {
                const timer = setTimeout(() => {
                  console.warn(
                    `Agent ${agent.name} ${lane} is still working; its lane goes on`,
                  );
                  resolve();
                }, TIMEOUT_LIMIT_MS);
                void working.settled.then(() => clearTimeout(timer));
              }),
            ]),
          );
    void held.then(() => {
      runner.busy.delete(lane);
      runner.active.delete(lane);
      this.noteWorking();
      void this.drain(runner);
    });
  }

  /** The agent as `run` holds it. */
  protected handleFor(
    runner: Runner,
    agent: Agent,
    run = false,
    work?: ReturnType<LocalAgentActivity["begin"]>,
  ): AgentHandle {
    return createRunnerHandle(
      this.host,
      runner,
      agent,
      {
        wakes: (key, filter) => this.wakes(key, filter),
        cancelWake: (key, id, interest) => this.cancelWake(key, id, interest),
      },
      run,
      work,
    );
  }
}
