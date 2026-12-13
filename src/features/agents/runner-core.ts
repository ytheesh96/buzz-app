// The agent runners' state: every field, the constructor and the methods
// the layers share. runner.ts lists the layers; each adds a group of methods.
import type { RelayEvent } from "../relay/events";
import type { AttentionObject } from "./attention";
import type { AgentKey } from "./membership";
import type { Checkpoint } from "./catch-up";
import type { Interrupted } from "./interrupted";
import type {
  Job,
  Runner,
  Pass,
  LiveCommunity,
  Connection,
  RunnerHost,
} from "./runner-types";
import type { AgentRunnersWake } from "./runner-wake";
import type { AgentRunnersLifecycle } from "./runner-lifecycle";
import type { AgentRunnersControl } from "./runner-control";
import type { AgentRunnersQueue } from "./runner-queue";
import type { AgentRunnersStart } from "./runner-start";
import type { AgentRunnersDelivery } from "./runner-delivery";
import type { AgentRunnersMatching } from "./runner-matching";
import type { AgentRunnersMissed } from "./runner-missed";
import type { AgentRunnersCatchUp } from "./runner-catch-up";

export abstract class AgentRunnersCore {
  /** Whether each event catch-up read may address its agent, as `unattended`
   * said when it was read: one waiting for room keeps what it arrived as. */
  protected readonly readAddressable = new WeakMap<RelayEvent, boolean>();
  protected readonly sourceJobs = new Map<Job, string>();
  protected readonly failedSources = new WeakSet<AttentionObject>();
  /** Wakes whose failure to start was reported, until one of their turns
   * starts again, so a failing repeat reports once. */
  protected readonly reportedWakes = new Set<string>();
  /** Jobs wake_cancel dropped while their classifier ran. */
  protected readonly cancelled = new WeakSet<Job>();
  /** The rate window each queued watch job was charged to. */
  protected readonly charged = new WeakMap<Job, number>();

  protected readonly runners = new Map<string, Runner>();
  /** Holds newly joined memberships while their global provider/policy changes. */
  protected readonly transitions = new Set<string>();
  /** Voice seats opening or live, by agent key. */
  protected readonly seats = new Map<string, number>();
  /** Each agent's last claim or release, which its next waits for. */
  protected readonly custody = new Map<string, Promise<void>>();
  /** Agents whose community was live at the last resume. */
  protected connected = new Set<string>();
  /** Runners whose custody a reload in place holds, as of `resume`. */
  protected reloads = new Set<string>();
  /** Catch-up progress of each watch stream, as saved. */
  protected checkpoints: Readonly<Record<string, Checkpoint>>;
  /** Whether `checkpoints` is the record the host read or was given, which it
   * keeps as what is saved and compares with the next: the first change after
   * that copies it, and the rest change the copy. */
  protected checkpointsShared = true;
  protected batchingCheckpoints = false;
  protected heardCheckpointDirty = false;
  protected checkpointFlushQueued = false;
  /** By agent, its catch-up running or last run. */
  protected passes = new Map<string, Pass>();
  /** By community, for its connect, when each channel's route was first seen
   * live since it last was not. A route that comes back covers only what is
   * sent after that, not what it missed while down. */
  protected liveSince = new WeakMap<
    LiveCommunity,
    { epoch: number; channels: Map<string, number> }
  >();
  /** Streams seen off (their watch disabled or the agent's attention off)
   * since the host started. One turned on starts from then, so it wakes
   * nothing from the time it was off; across a restart, its saved
   * checkpoint, moved while it was off, does the same. */
  protected quiet = new Set<string>();
  /** When each stream started in this copy: turned on, added, or shown. A
   * route its watch's channel then gets replays a few minutes from before
   * that, which must not wake it. */
  protected started = new Map<string, number>();
  /** Whether startup is over for Attention: plugins have finished starting,
   * or Attention has been shown, since this copy started. */
  private settled = false;
  /** Whether Attention is still waiting for startup, so neither its checkpoints
   * nor the live events it would hear can be decided yet. */
  protected starting() {
    this.settled ||= this.host.attentionShown() || this.host.pluginsSettled();
    return !this.settled;
  }
  /** Whether live events are held until startup ends. */
  protected heldForStartup = false;
  /** The agents holding live events until their attention on the relay is
   * read. */
  protected heldPending = new Set<AgentKey>();
  /** Mention turns working now, which closing or reloading the app would
   * stop, and those the app left working last time until they are given
   * again or forgotten, as saved. */
  protected turns: Interrupted;
  /** The turns the app left working last time, by agent, until the owner
   * forgets them, or resumes them and each agent's are read again. */
  protected left: Interrupted;
  /** When each agent's turns a failed read left are read again while the same
   * session stays connected, backing off as catch-up does; a reconnect or a
   * replacement session tries now. */
  protected readonly resumeRetries = new Map<
    AgentKey,
    { delay: number; at: number; connection: Connection; epoch: number }
  >();
  /** The turns the app left working last time, as this page started: only
   * Resume gives them again, never a replay or live delivery. */
  protected readonly stopped: Interrupted;
  /** The agents whose `left` the owner chose to resume. */
  protected resuming = new Set<string>();
  protected workingNow = false;
  protected readonly workingListeners = new Set<() => void>();
  constructor(protected readonly host: RunnerHost) {
    this.checkpoints = host.checkpoints.read();
    this.turns = this.left = this.stopped = host.interrupted.read();
  }

  // Defined in later layers.
  protected abstract noteWorking(
    ...args: Parameters<AgentRunnersLifecycle["noteWorking"]>
  ): ReturnType<AgentRunnersLifecycle["noteWorking"]>;
  abstract runs(
    ...args: Parameters<AgentRunnersWake["runs"]>
  ): ReturnType<AgentRunnersWake["runs"]>;
  protected abstract runner(
    ...args: Parameters<AgentRunnersControl["runner"]>
  ): ReturnType<AgentRunnersControl["runner"]>;
  protected abstract retire(
    ...args: Parameters<AgentRunnersMatching["retire"]>
  ): ReturnType<AgentRunnersMatching["retire"]>;
  protected abstract watches(
    ...args: Parameters<AgentRunnersMatching["watches"]>
  ): ReturnType<AgentRunnersMatching["watches"]>;
  protected abstract hasSeen(
    ...args: Parameters<AgentRunnersMatching["hasSeen"]>
  ): ReturnType<AgentRunnersMatching["hasSeen"]>;
  protected abstract markSeen(
    ...args: Parameters<AgentRunnersMatching["markSeen"]>
  ): ReturnType<AgentRunnersMatching["markSeen"]>;
  protected abstract fits(
    ...args: Parameters<AgentRunnersMatching["fits"]>
  ): ReturnType<AgentRunnersMatching["fits"]>;
  protected abstract admit(
    ...args: Parameters<AgentRunnersMatching["admit"]>
  ): ReturnType<AgentRunnersMatching["admit"]>;
  protected abstract heardLive(
    ...args: Parameters<AgentRunnersMatching["heardLive"]>
  ): ReturnType<AgentRunnersMatching["heardLive"]>;
  protected abstract changeCheckpoints(
    ...args: Parameters<AgentRunnersCatchUp["changeCheckpoints"]>
  ): ReturnType<AgentRunnersCatchUp["changeCheckpoints"]>;
  protected abstract setCheckpoint(
    ...args: Parameters<AgentRunnersCatchUp["setCheckpoint"]>
  ): ReturnType<AgentRunnersCatchUp["setCheckpoint"]>;
  protected abstract batchCheckpoints(
    ...args: Parameters<AgentRunnersMissed["batchCheckpoints"]>
  ): ReturnType<AgentRunnersMissed["batchCheckpoints"]>;
  protected abstract saveCheckpoints(
    ...args: Parameters<AgentRunnersMissed["saveCheckpoints"]>
  ): ReturnType<AgentRunnersMissed["saveCheckpoints"]>;
  protected abstract dropWatchWork(
    ...args: Parameters<AgentRunnersDelivery["dropWatchWork"]>
  ): ReturnType<AgentRunnersDelivery["dropWatchWork"]>;
  protected abstract classified(
    ...args: Parameters<AgentRunnersDelivery["classified"]>
  ): ReturnType<AgentRunnersDelivery["classified"]>;
  protected abstract current(
    ...args: Parameters<AgentRunnersDelivery["current"]>
  ): ReturnType<AgentRunnersDelivery["current"]>;
  protected abstract stillCurrent(
    ...args: Parameters<AgentRunnersDelivery["stillCurrent"]>
  ): ReturnType<AgentRunnersDelivery["stillCurrent"]>;
  protected abstract enqueue(
    ...args: Parameters<AgentRunnersQueue["enqueue"]>
  ): ReturnType<AgentRunnersQueue["enqueue"]>;
  protected abstract drain(
    ...args: Parameters<AgentRunnersQueue["drain"]>
  ): ReturnType<AgentRunnersQueue["drain"]>;
  protected abstract start(
    ...args: Parameters<AgentRunnersStart["start"]>
  ): ReturnType<AgentRunnersStart["start"]>;
  protected abstract handleFor(
    ...args: Parameters<AgentRunnersStart["handleFor"]>
  ): ReturnType<AgentRunnersStart["handleFor"]>;
}
