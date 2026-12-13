// AgentRunners methods: control. A layer of the class in runner.ts.
import type {
  Agent,
  AgentVoicePipe,
  AgentType,
  AgentHandle,
  RegisteredAgentType,
} from "./types";
import { guarded } from "./runner-handle";
import type { AgentKey } from "./membership";
import type { Runner, RunnerMember } from "./runner-types";
import { AgentRunnersLifecycle } from "./runner-lifecycle";

export abstract class AgentRunnersControl extends AgentRunnersLifecycle {
  protected assertProtected(
    agent: Agent,
    type: RegisteredAgentType,
    handle: AgentHandle,
  ) {
    if (!agent.protection) return;
    if (!type.protection || !handle.protection)
      throw new Error(
        type.protectionUnavailable ??
          "This runtime does not support the agent's protection policy",
      );
    handle.protection.assertAvailable();
  }
  /** Resolve voice exactly as a text launch; the owning plugin retains its handle. */
  async openVoice(
    seat: AgentVoicePipe,
    voice: NonNullable<AgentType["voice"]>,
    pluginId?: string,
  ) {
    const end = this.reserveVoice(seat.agent.key);
    // The host aborts the seat's signal when its call ends.
    seat.signal.addEventListener("abort", end, { once: true });
    try {
      return await this.connectVoice(seat, voice, pluginId);
    } catch (error) {
      end();
      throw error;
    }
  }
  /** Counts a voice seat from before its call opens, so a restart refuses
   * it; refused while the agent restarts or changes type. Returns its end. */
  reserveVoice(key: AgentKey) {
    const pubkey = this.runners.get(key)?.member.pubkey;
    if (pubkey && this.transitions.has(pubkey))
      throw new Error("This agent is restarting or changing provider");
    this.seats.set(key, (this.seats.get(key) ?? 0) + 1);
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      const left = (this.seats.get(key) ?? 1) - 1;
      if (left) this.seats.set(key, left);
      else this.seats.delete(key);
    };
  }
  private async connectVoice(
    seat: AgentVoicePipe,
    voice: NonNullable<AgentType["voice"]>,
    pluginId?: string,
  ) {
    const agent = this.host.ready(seat.agent.key);
    const handle = agent && this.handle(agent.key, pluginId);
    const type = this.runners.get(seat.agent.key)?.type;
    if (!agent || !handle || !type)
      throw new Error("This agent is no longer running");
    // Huddle seats close on protectionRevision changes, so this gate is reapplied.
    this.assertProtected(agent, type, handle);
    const start = await this.host.start(agent);
    if (!start.ok) throw new Error(start.reason);
    const team = this.host.team(agent.key);
    seat.signal.throwIfAborted();
    const ownerName = this.host.displayName(agent, agent.owner) ?? agent.owner;
    return voice({
      ...seat,
      agent,
      config: start.config,
      revisions: start.revisions,
      ...(start.synced && { synced: start.synced }),
      ...(team && { team }),
      async transcript(speaker, text) {
        if (seat.signal.aborted || !text.trim()) return;
        const name = speaker === "owner" ? ownerName : agent.name;
        await handle.publish(
          {
            kind: 9,
            content: `${name} (transcribed by ${agent.name}): ${text}`,
            tags: [["h", seat.conversation.channelId]],
          },
          () => seat.signal.throwIfAborted(),
        );
      },
    });
  }
  /** The agent's handle outside any run, while this copy runs it with a
   * type of `pluginId` when specified, not changing it, and its community is live. Each
   * call through the handle checks that again, so a kept handle stops
   * working while it no longer holds, and for good once the agent's type
   * or its plugin is replaced. `run` adds what only the agent itself gets,
   * such as device settings, for a connection that acts as the agent. */
  handle(key: AgentKey, pluginId?: string, run = false) {
    const held = () => {
      const runner = this.runners.get(key);
      // A reload in place keeps the handle; its calls wait for the session.
      const agent =
        this.host.ready(key) ??
        (runner && this.retained(runner) ? this.host.agent(key) : undefined);
      return runner?.type &&
        (pluginId === undefined || runner.type.pluginId === pluginId) &&
        !runner.transitioning &&
        agent &&
        this.runs(key)
        ? { runner, agent }
        : undefined;
    };
    const now = held();
    if (!now) return;
    const { runner, agent } = now;
    const { signal } = runner.controller;
    return guarded(this.handleFor(runner, agent, run), () => {
      if (signal.aborted || held()?.runner !== runner)
        throw new Error(
          `${agent.name} no longer runs here as this plugin's agent; ask for its handle again`,
        );
    });
  }
  /** Process liveness is independent of the temporary pause on handle calls
   * during a harness switch. The runner signal still retires the command when
   * the saved type, plugin, or protection changes. */
  attentionCommandCurrent(key: AgentKey) {
    const runner = this.runners.get(key);
    const signal = runner?.controller.signal;
    return () =>
      signal?.aborted === false &&
      this.runners.get(key) === runner &&
      this.runs(key) &&
      !!this.host.ready(key) &&
      this.host.attentionShown();
  }
  /** Whether another copy of the app runs an agent this one could. */
  yielded(key: AgentKey) {
    const runner = this.runners.get(key);
    return !!runner?.type?.run && !runner.mayHold && !!this.host.ready(key);
  }
  /** Whether a turn of the agent is working now, in any community it is in. */
  answering(key: AgentKey) {
    const pubkey = this.runners.get(key)?.member.pubkey;
    return [...this.runners.values()].some(
      (runner) => runner.member.pubkey === pubkey && runner.working,
    );
  }
  /** Whether a change of type holds the agent's runner now. */
  transitioning(key: AgentKey) {
    return this.runners.get(key)?.transitioning === true;
  }
  /** Session mutations require a current, successful native custody check. */
  async control<T>(key: AgentKey, change: () => Promise<T>): Promise<T> {
    const runner = this.runners.get(key);
    if (
      !runner ||
      !(await this.claimForRetype(runner)) ||
      this.runners.get(key) !== runner ||
      runner.transitioning ||
      !this.host.ready(key)
    )
      throw new Error(
        "Use session controls in the Buzz app that runs this agent.",
      );
    return change();
  }
  /** Runs `change` while a change of type holds the agent's idle runners, in
   * every community it is in, as its type is theirs: no turn starts
   * meanwhile, and their queues resume after. Refused while a turn is
   * working, and unless this copy of the app holds the agent. */
  retype<T>(key: AgentKey, name: string, change: () => Promise<T>) {
    return this.hold(key, change, {
      busy: () => `${name} is answering; change its type when it finishes`,
      absent:
        "This agent is not running in this copy of Buzz. Change its provider in the Buzz app that runs it.",
      changing: `${name}'s provider is already changing`,
      elsewhere:
        "Another copy of Buzz is running this agent. Change its provider there, or quit that copy of Buzz and try again.",
    });
  }
  /** Runs `change`, which stops the agent's processes, as `retype` holds it,
   * and also refused while it has a voice seat opening or live. */
  restart<T>(key: AgentKey, name: string, change: () => Promise<T>) {
    return this.hold(key, change, {
      busy: (pubkey) =>
        this.inCall(pubkey)
          ? `${name} is in a call; restart it when the call ends`
          : `${name} is answering; restart it when it finishes`,
      absent:
        "This agent is not running in this copy of Buzz. Restart it in the Buzz app that runs it.",
      changing: `${name} is already restarting or changing provider`,
      elsewhere:
        "Another copy of Buzz is running this agent. Restart it there, or quit that copy of Buzz and try again.",
      call: true,
    });
  }
  private inCall(pubkey: string) {
    return [...this.runners.values()].some(
      (runner) => runner.member.pubkey === pubkey && this.seats.has(runner.key),
    );
  }
  private async hold<T>(
    key: AgentKey,
    change: () => Promise<T>,
    refusals: Readonly<{
      busy: (pubkey: string) => string;
      absent: string;
      changing: string;
      elsewhere: string;
      call?: boolean;
    }>,
  ): Promise<T> {
    const runner = this.runners.get(key);
    const held = [...this.runners.values()].filter(
      (other) => other.member.pubkey === runner?.member.pubkey,
    );
    const busy = () =>
      held.some((other) => other.working) ||
      (!!refusals.call && !!runner && this.inCall(runner.member.pubkey));
    if (busy()) throw new Error(refusals.busy(runner?.member.pubkey ?? ""));
    if (!runner) throw new Error(refusals.absent);
    const pubkey = runner.member.pubkey;
    if (
      this.transitions.has(pubkey) ||
      held.some((other) => other.transitioning)
    )
      throw new Error(refusals.changing);
    this.transitions.add(pubkey);
    for (const other of held) other.transitioning = true;
    try {
      if (!(await this.claimForRetype(runner)))
        throw new Error(refusals.elsewhere);
      if (busy()) throw new Error(refusals.busy(pubkey));
      return await change();
    } finally {
      this.transitions.delete(pubkey);
      for (const other of this.runners.values()) {
        if (other.member.pubkey !== pubkey) continue;
        other.transitioning = false;
        void this.drain(other);
      }
      this.host.transitionChanged?.();
    }
  }
  /** Retires every runner, as when the host stops. */
  clear() {
    if (this.heardCheckpointDirty) this.saveCheckpoints();
    for (const runner of this.runners.values()) this.retire(runner);
    this.runners.clear();
  }

  protected runner(
    { key, pubkey, relay, scope, protectionRevision }: RunnerMember,
    type: RegisteredAgentType | undefined,
  ): Runner {
    return {
      key,
      member: { pubkey, relay },
      scope,
      type,
      protectionRevision: protectionRevision ?? 0,
      controller: new AbortController(),
      queues: { mention: [], watch: [] },
      running: false,
      rates: {
        mention: { windowStart: 0, admitted: 0 },
        watch: { windowStart: 0, admitted: 0 },
      },
      catching: new Set(),
      waiting: new Map(),
      readRetries: new Map(),
      later: [],
      seen: new Set(),
      seenIn: new Map(),
      mentioned: new Map(),
      delivered: new Set(),
      backlog: [],
      working: 0,
      typing: new Map(),
      transitioning: this.transitions.has(pubkey),
      held: new Map(),
      notes: new Map(),
      mayHold: true,
      epoch: 0,
      classifying: 0,
      classifyingIn: new Map(),
      busy: new Set(),
      active: new Map(),
      classifyingJobs: new Map(),
      classified: Promise.resolve(),
    };
  }
}
