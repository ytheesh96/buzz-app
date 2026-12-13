// AgentRunners methods: wakes. A layer of the class in runner.ts.
import { interestPaused } from "./attention";
import { bytesToHex } from "nostr-tools/utils";
import type { Agent } from "./types";
import { seconds } from "./runner-handle";
import {
  type AttentionObject,
  nextOccurrence,
  timerSpent,
  timerState,
  type TimerState,
  type TimerWatch,
} from "./attention";
import {
  AttentionError,
  type WakeFilter,
  type WakeList,
  type WakeSummary,
} from "./attention-objects";
import type { AgentKey } from "./membership";
import type { TimerProgress } from "./store";
import type { Job, Runner, WatchTrigger } from "./runner-types";
import { interestOf, sizeOf, timerWakeId, summary } from "./runner-helpers";
import { RATE_WINDOW_MS, INTEREST_LANES } from "./runner-limits";
import { AgentRunnersTurns } from "./runner-turns";
import type { AgentRunners } from "./runner";

export abstract class AgentRunnersWakes extends AgentRunnersTurns {
  // Spec schedule rules: occurrence k is due at armed_at + k × interval, or at
  // the schedule's k-th local time. At most one runs when overdue, then the next
  // is due an interval after it ran, or at the schedule's next local time. A
  // timer with no saved state counts what was already due as used (see
  // timerState). Checked as a run starts, so no timer has more than one occurrence waiting, and one removed,
  // disabled or expired meanwhile never runs. The longest-waiting timer runs first,
  // so one whose runs outlast its interval cannot hold back the others.
  protected dueTimer(
    runner: Runner,
    agent: Agent,
    idle: (interest: string) => boolean,
  ): Job | undefined {
    // Off, timers keep their saved state; one overdue runs once when back on.
    if (!agent.attentionEnabled) return undefined;
    // A pending change may rearm, restart or remove a timer: a later tick
    // runs from the record it saves.
    if (this.host.changing(agent.key)) return undefined;
    const now = seconds();
    const timers = this.host.timers(agent.key);
    let changed: TimerProgress = {};
    let next:
      | {
          slug: string;
          timer: TimerWatch;
          object: AttentionObject;
          state: TimerState;
        }
      | undefined;
    for (const object of Object.values(agent.attention)) {
      const timer = object.value;
      if (
        timer.type !== "timer" ||
        !timer.enabled ||
        interestPaused(agent.attention, timer.interest_id)
      )
        continue;
      const saved = timers[object.slug];
      const state = timerState(timer, saved, now);
      if (state !== saved)
        changed = { ...changed, [object.slug]: { seen: saved, next: state } };
      if (now < state.nextDue || timerSpent(timer, state, now)) continue;
      if (
        timer.channel &&
        this.host.member(agent, { tags: [["h", timer.channel]] }) !== true
      )
        continue;
      // Its Interest's lane is busy: it goes once that lane is free.
      if (!idle(timer.interest_id)) continue;
      if (!next || state.nextDue < next.state.nextDue)
        next = { slug: object.slug, timer, object, state };
    }
    const ran = next && {
      ...next.state,
      used: next.state.used + 1,
      nextDue: nextOccurrence(next.timer, now),
    };
    if (next && ran)
      changed = {
        ...changed,
        [next.slug]: { seen: timers[next.slug], next: ran },
      };
    if (Object.keys(changed).length) this.host.progress(agent.key, changed);
    if (!next || !ran) return undefined;
    const { slug, timer, object } = next;
    const interest = agent.attention[`interest/${timer.interest_id}`]?.value;
    return {
      wake: timerWakeId(slug, next.state.nextDue),
      trigger: {
        type: "timer",
        slug,
        timer,
        ...(interest?.type === "interest" ? { interest } : {}),
        spent: timerSpent(timer, ran, ran.nextDue),
      },
      matched: {
        object,
        epoch: runner.epoch,
        revision: this.host.revision?.(agent.key, object.slug),
      },
    };
  }

  /** The id wake_list gives a waiting job, stable while it waits. */
  private wakeId(job: Job) {
    job.wake ??= `wake-${bytesToHex(crypto.getRandomValues(new Uint8Array(6)))}`;
    return job.wake;
  }
  /** Why none of the agent's wakes can start now, if one stops them all. */
  private wakesPaused(runner: Runner | undefined, agent: Agent | undefined) {
    if (!runner || !agent)
      return "This copy of the app is not running this agent.";
    // The attention tools run only while Attention is shown, so from one
    // this means its attention on the relay is not read yet or can't be.
    if (!agent.attentionEnabled)
      return agent.attentionPending
        ? "Its attention is still loading; no watch or timer wakes until it is."
        : agent.attentionProblem
          ? `${agent.attentionProblem.replace(/\.$/, "")}. No watch or timer wakes until then.`
          : "Attention is off; no watch or timer wakes.";
    if (!this.host.ready(runner.key))
      return "Its community is not connected; wakes start once it is.";
    if (runner.transitioning)
      return "Its agent type or provider is changing; wakes start after.";
    if (runner.activityClaimed === false)
      return "Another copy of the app holds this agent; wakes start there.";
    return undefined;
  }
  /** The wakes the agent's watches and timers have running, queued or held:
   * running first, then queued oldest first (a free Interest lane takes its
   * oldest), then held. A wake its watch's change, removal or pause voided
   * is left out: it never runs. */
  wakes(key: AgentKey, filter: WakeFilter = {}): WakeList {
    const runner = this.runners.get(key);
    const agent = this.host.agent(key);
    const paused = this.wakesPaused(runner, agent);
    if (!runner || !agent) return { ...(paused ? { paused } : {}), wakes: [] };
    const wakes: WakeSummary[] = [];
    const busyLanes = [...runner.busy].filter((lane) => lane !== "mention");
    const lanesFull = busyLanes.length >= INTEREST_LANES;
    const ready = this.host.ready(key);
    const add = (job: Job, state: WakeSummary["state"], reason?: string) => {
      const wake = summary(job.trigger);
      // One its watch's change, removal or pause voided never runs.
      if (!wake || !this.current(runner, ready ?? agent, job)) return;
      wakes.push({
        id: this.wakeId(job),
        ...wake,
        state,
        ...(reason ? { reason } : {}),
      });
    };
    for (const { job, at } of runner.active.values()) {
      const wake = summary(job.trigger);
      if (wake)
        wakes.push({
          id: this.wakeId(job),
          ...wake,
          state: "running",
          started_at: at,
        });
    }
    for (const job of runner.queues.watch)
      add(
        job,
        "queued",
        runner.busy.has(`interest/${interestOf(job.trigger)}`)
          ? "Waits for its Interest's running wake."
          : lanesFull
            ? `Waits for one of the ${INTEREST_LANES} attention lanes.`
            : undefined,
      );
    for (const job of runner.later)
      add(job, "queued", "Waits for room in the agent's queue.");
    const timers = this.dueTimers(runner, agent);
    wakes.push(...timers.filter((wake) => wake.state === "queued"));
    // One whose run ended has its result discarded: it never runs.
    for (const [job, { live }] of runner.classifyingJobs)
      if (live()) add(job, "held", "Its watch's classifier is checking it.");
    for (const { jobs } of runner.waiting.values())
      for (const job of jobs)
        add(job, "held", "Waits for its watch to finish catching up.");
    wakes.push(...timers.filter((wake) => wake.state === "held"));
    const unmatched = runner.held.size + runner.backlog.length;
    return {
      ...(paused ? { paused } : {}),
      wakes: wakes.filter(
        (wake) =>
          (!filter.interest || wake.interest_id === filter.interest) &&
          (!filter.watch || wake.watch === filter.watch),
      ),
      ...(unmatched ? { unmatched } : {}),
    };
  }
  /** Each timer occurrence that is due and not running, with what it waits
   * for, as `dueTimer` would find it. */
  private dueTimers(runner: Runner, agent: Agent): WakeSummary[] {
    // Off, none runs, as in dueTimer; its objects may be a stale snapshot.
    if (!agent.attentionEnabled) return [];
    const now = seconds();
    const timers = this.host.timers(agent.key);
    const due: WakeSummary[] = [];
    for (const object of Object.values(agent.attention)) {
      const timer = object.value;
      if (timer.type !== "timer" || !timer.enabled) continue;
      const state = timerState(timer, timers[object.slug], now);
      if (now < state.nextDue || timerSpent(timer, state, now)) continue;
      const member = timer.channel
        ? this.host.member(agent, { tags: [["h", timer.channel]] })
        : true;
      const interest = timer.interest_id;
      const lanes = [...runner.busy].filter((lane) => lane !== "mention");
      // Held: waiting on something other than its turn in the lanes.
      const [waits, reason] = interestPaused(agent.attention, interest)
        ? ["held", "Its Interest is paused."]
        : this.host.changing(agent.key)
          ? ["held", "Waits for an attention change to save."]
          : member === false
            ? [
                "held",
                "Blocked: the agent is not a member of its delivery channel.",
              ]
            : member === undefined
              ? ["held", "Waits for confirmed destination membership."]
              : runner.busy.has(`interest/${interest}`) ||
                  runner.queues.watch.some(
                    (job) => interestOf(job.trigger) === interest,
                  )
                ? [
                    "queued",
                    "Waits for its Interest's running and queued wakes.",
                  ]
                : lanes.length >= INTEREST_LANES
                  ? [
                      "queued",
                      `Waits for one of the ${INTEREST_LANES} attention lanes.`,
                    ]
                  : ["queued", undefined];
      due.push({
        id: timerWakeId(object.slug, state.nextDue),
        watch: object.slug.replace(/^watch\//, ""),
        interest_id: interest,
        kind: "timer",
        state: waits as WakeSummary["state"],
        due_at: state.nextDue,
        ...(reason ? { reason } : {}),
      });
    }
    return due.sort((a, b) => (a.due_at ?? 0) - (b.due_at ?? 0));
  }
  /** The waiting job wake_list named `id`, with the list that holds it. */
  private findWake(runner: Runner, agent: Agent, id: string) {
    const lists: { list: Job[]; waiting?: string }[] = [
      { list: runner.queues.watch },
      { list: runner.later },
      ...[...runner.waiting].map(([waiting, { jobs }]) => ({
        list: jobs,
        waiting,
      })),
    ];
    for (const { list, waiting } of lists) {
      const index = list.findIndex((job) => job.wake === id);
      const job = list[index];
      if (job && this.current(runner, agent, job))
        return { list, index, job, waiting };
    }
    return undefined;
  }
  /** Takes the job `findWake` found out of its list, with the room it held. */
  private take(
    runner: Runner,
    found: NonNullable<ReturnType<AgentRunners["findWake"]>>,
  ) {
    found.list.splice(found.index, 1);
    if (found.list === runner.queues.watch) {
      // It was charged to the rate when it queued; a later window owes it
      // nothing.
      const rate = runner.rates.watch;
      if (
        this.charged.get(found.job) === rate.windowStart &&
        Date.now() - rate.windowStart < RATE_WINDOW_MS
      )
        rate.admitted = Math.max(0, rate.admitted - 1);
    }
    if (found.waiting === undefined) return;
    const waiting = runner.waiting.get(found.waiting);
    if (!waiting) return;
    waiting.bytes -= sizeOf((found.job.trigger as WatchTrigger).event);
    if (!waiting.jobs.length) runner.waiting.delete(found.waiting);
  }
  /** A wake's watch must be in `interest`, when one scopes the call. */
  private wakeScope(wake: WakeSummary | undefined, interest?: string) {
    if (interest && wake && wake.interest_id !== interest)
      throw new AttentionError(
        "wrong-scope",
        `wake ${wake.id} belongs to Interest ${wake.interest_id}`,
      );
  }
  /** Drops one queued or held event wake, or skips a due timer occurrence,
   * which then counts as used, as if it ran. A running wake is not stopped. */
  cancelWake(key: AgentKey, id: string, interest?: string): WakeSummary {
    const runner = this.runners.get(key);
    const agent = this.host.agent(key);
    if (!runner || !agent)
      throw new AttentionError("not-found", `no wake ${id}`);
    const listed = this.wakes(key).wakes.find((wake) => wake.id === id);
    this.wakeScope(listed, interest);
    if (listed?.state === "running")
      throw new AttentionError(
        "invalid-operation",
        `wake ${id} is running; it can't be cancelled`,
      );
    if (listed?.kind === "source")
      throw new AttentionError(
        "invalid-operation",
        `wake ${id} is a source wake; disable its watch instead`,
      );
    if (listed?.kind === "timer") {
      const slug = `watch/${listed.watch}`;
      const timer = agent.attention[slug]?.value;
      const saved = this.host.timers(key)[slug];
      if (timer?.type !== "timer")
        throw new AttentionError("not-found", `no wake ${id}`);
      // Its saved progress is only this copy's to spend while its
      // attention is live and it holds the agent.
      const paused = this.wakesPaused(runner, agent);
      if (paused)
        throw new AttentionError(
          "invalid-operation",
          `can't cancel wake ${id} now: ${paused}`,
        );
      // A pending change may rearm, restart or remove it, as in dueTimer.
      if (this.host.changing(key))
        throw new AttentionError(
          "invalid-operation",
          `an attention change is saving; try cancelling wake ${id} again`,
        );
      const now = seconds();
      const state = timerState(timer, saved, now);
      this.host.progress(key, {
        [slug]: {
          seen: saved,
          next: {
            ...state,
            used: state.used + 1,
            nextDue: nextOccurrence(timer, now),
          },
        },
      });
      void this.drain(runner);
      return listed;
    }
    const ready = this.host.ready(key);
    const found = ready && this.findWake(runner, ready, id);
    if (found) this.take(runner, found);
    else {
      const classifying = [...runner.classifyingJobs.keys()].find(
        (job) => job.wake === id,
      );
      // Listed, it still waits, but only a ready agent's can be taken out.
      if (!classifying && listed && !ready)
        throw new AttentionError(
          "invalid-operation",
          `can't cancel wake ${id} now: ${this.wakesPaused(runner, agent) ?? "this agent can't take wakes now."}`,
        );
      if (!classifying || !listed)
        throw new AttentionError("not-found", `no wake ${id}`);
      // Its classifier still settles in order; its result is then dropped.
      this.cancelled.add(classifying);
      runner.classifyingJobs.get(classifying)?.release();
    }
    if (!listed) throw new AttentionError("not-found", `no wake ${id}`);
    // Room it took may let held work, or a due timer behind it, in.
    this.admit(runner);
    void this.drain(runner);
    return listed;
  }
}
