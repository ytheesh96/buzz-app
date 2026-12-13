// AgentRunners methods: lifecycle. A layer of the class in runner.ts.
import type { RegisteredAgentType } from "./types";
import type { AgentKey } from "./membership";
import { interruptedChannels } from "./interrupted";
import type { Runner, RunnerMember } from "./runner-types";
import { AgentRunnersWake } from "./runner-wake";

export abstract class AgentRunnersLifecycle extends AgentRunnersWake {
  /** Whether any agent has a job in a lane or a turn still working. */
  isWorking() {
    return this.workingNow;
  }
  subscribeWorking(listener: () => void) {
    this.workingListeners.add(listener);
    return () => void this.workingListeners.delete(listener);
  }
  protected noteWorking() {
    const working = [...this.runners.values()].some(
      (runner) => runner.busy.size > 0 || runner.working > 0,
    );
    if (working === this.workingNow) return;
    this.workingNow = working;
    for (const listener of this.workingListeners) listener();
  }

  /** Agents with turns the app left working last time, until the owner
   * resumes or forgets them. */
  interrupted(): ReadonlySet<string> {
    return new Set(
      Object.keys(this.left).filter((key) => !this.resuming.has(key)),
    );
  }
  /** The mentions the app left `key` working on, each with its channel or
   * "" without one. */
  interruptedTurns(key: AgentKey): Readonly<Record<string, string>> {
    return interruptedChannels(this.left[key]);
  }
  /** Gives each of `keys` again the turns it was left working on, once
   * its community is connected. */
  resumeInterrupted(keys: readonly AgentKey[]) {
    for (const key of keys) {
      this.resuming.add(key);
      const agent = this.host.agent(key);
      const turns = this.left[key];
      if (agent && turns && this.runners.get(key)?.type?.resumes)
        this.host.resumeFollowUps?.(agent, interruptedChannels(turns));
    }
    for (const runner of this.runners.values()) this.resumeTurns(runner);
  }
  /** Forgets the turns the app left `keys` working on last time. */
  dismissInterrupted(keys: readonly AgentKey[]) {
    for (const key of keys) {
      const { [key]: turns, ...rest } = this.left;
      if (!turns || !this.runs(key)) continue;
      const agent = this.host.agent(key);
      if (agent)
        this.host.abandonFollowUps?.(agent, interruptedChannels(turns));
      this.unmark(key, Object.keys(turns));
      this.left = rest;
    }
  }

  /** Keeps one runner for each saved agent: a deleted one's is retired, and a
   * replaced type aborts its run. Hiding Attention voids the watch work it
   * queued, even if it is shown again before that work would run. */
  reconcile(
    identities: readonly RunnerMember[],
    types: ReadonlyMap<string, RegisteredAgentType>,
  ) {
    for (const [key, runner] of this.runners)
      if (!identities.some((identity) => identity.key === key)) {
        this.retire(runner);
        this.runners.delete(key);
      }
    for (const identity of identities) {
      const type = types.get(identity.type);
      const runner = this.runners.get(identity.key);
      if (runner && !this.host.attentionShown()) {
        runner.epoch++;
        this.dropWatchWork(runner);
      }
      if (!runner) this.runners.set(identity.key, this.runner(identity, type));
      else if (
        runner.type !== type ||
        runner.protectionRevision !== (identity.protectionRevision ?? 0)
      ) {
        runner.protectionRevision = identity.protectionRevision ?? 0;
        if (!this.host.ready(identity.key)) runner.changed = true;
        runner.controller.abort();
        runner.controller = new AbortController();
        runner.type = type;
        void this.drain(runner);
      }
    }
  }
  /** Resumes runners whose queue paused while their community was not live,
   * and claims or releases each agent as its community goes live or not, so
   * another host takes over without waiting for an event or tick. `ready` is
   * the agents whose community is live now. */
  resume(ready: ReadonlySet<string>) {
    const connected = new Set<string>();
    const reloads = new Set<string>();
    for (const runner of this.runners.values()) {
      const retained =
        ready.has(runner.key) &&
        !this.host.ready(runner.key) &&
        this.retained(runner);
      const live =
        ready.has(runner.key) && (!!this.host.ready(runner.key) || retained);
      if (live) connected.add(runner.key);
      if (retained) reloads.add(runner.key);
      else if (!live && this.reloads.has(runner.key)) {
        // A reload that settles without its community ends the turns it kept
        // before custody goes, so no other copy takes over one still running.
        runner.controller.abort();
        runner.controller = new AbortController();
      }
      if (
        runner.queues.mention.length ||
        runner.queues.watch.length ||
        live !== this.connected.has(runner.key)
      )
        void this.drain(runner);
    }
    this.connected = connected;
    this.reloads = reloads;
  }
  /** Whether a reload in place holds the runner's custody: only while its
   * type and protection are those it had when its community was last ready. */
  protected retained(runner: Runner) {
    return !runner.changed && !!this.host.reloading?.(runner.key);
  }
  /** Wakes each runner, which starts any timer that is due. */
  tick() {
    for (const key of this.runners.keys()) this.wake(key);
  }
}
