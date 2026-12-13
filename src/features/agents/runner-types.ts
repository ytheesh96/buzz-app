// Types the agent runner (runner.ts) keeps its jobs, runners and catch-up
// passes in, and what it needs of its host.
import type {
  AgentSessionAssociation,
  AgentSessionSource,
} from "./session-admission";
import type {
  Agent,
  WatchReadFailure,
  RegisteredAgentType,
  SessionPlace,
  Trigger,
  Agents,
} from "./types";
import type { RunnerHandleHost } from "./runner-handle";
import type { RoutedPick } from "./model-routes";
import type { LocalAgentActivity } from "./local-activity";
import type { ReadFilter, RelayEvent } from "../relay/events";
import type { RelaySession } from "../relay/session";
import type { AttentionObject, TimerState } from "./attention";
import type { ClassifierContext } from "./classifier";
import type { Decisions } from "../decisions/service";
import type { AgentsNative, Membership } from "./native";
import type { AgentKey } from "./membership";
import type { AgentRecord, TimerProgress } from "./store";
import type { Start } from "./agent-start";
import type { Pulses } from "./typing";
import type { Checkpoint } from "./catch-up";
import type {
  Interrupted,
  InterruptedMention,
  InterruptedTurns,
} from "./interrupted";

export type TurnNote = { text: string; startup?: symbol };
export type StartupContext = { taken?: symbol };

export type WakeOutcome = Awaited<ReturnType<Agents["wake"]>>;
export type MentionDelivery =
  | Readonly<{ status: "delivered" }>
  | Readonly<{
      status: "dropped";
      reason: "unavailable" | "not-owner" | "tagged" | "delivered" | "busy";
    }>;
export type WakeDropReason = Extract<
  WakeOutcome,
  { status: "dropped" }
>["reason"];
export type Job = {
  work?: ReturnType<LocalAgentActivity["begin"]>;
  trigger: Trigger;
  channelId?: string;
  /** Shared across in-memory retries. A resumed request has no startup context. */
  startupContext?: StartupContext | null | undefined;
  /** This request already has native placement. */
  nativePlacement?: true;
  /** Private text a plugin added to a mention it delivered
   * (`Agents.deliverMention`), for that turn. */
  note?: string;
  /** A resumed mention's place and notes, as its first turn was given
   * them; the placer is not asked again. */
  placed?: InterruptedMention;
  /** For a watch or timer: the object and attention epoch it was matched or
   * found due under. It runs only while both are still current, so a watch or
   * timer edited, disabled, rearmed, replaced or turned off and on again since
   * then does not run it. `revision` is the relay head it was found under,
   * when its attention is on the relay: a runtime removal applies only to it. */
  matched?: {
    object: AttentionObject;
    epoch: number;
    revision?: string | undefined;
  };
  sourceCurrent?: () => boolean;
  /** The id wake_list gave it; its copies keep it, from queue to turn. */
  wake?: string;
  guardedWake?: {
    current(): boolean;
    accepted(): void;
    drop(reason?: WakeDropReason): void;
  };
};
export type WatchTrigger = Extract<Trigger, { type: "watch" }>;
export type CatchUpTrigger = Extract<Trigger, { type: "catch-up" }>;
export type SourceTrigger = Extract<Trigger, { type: "source" }>;
/** Mentions and watch work queue and are rate limited apart; a plugin's wake
 * goes with mentions. */
export type Lane = "mention" | "watch";
export type CompiledWatch = Omit<WatchTrigger, "type" | "event">;
export type PendingEvent = {
  event: RelayEvent;
  channelId?: string;
  done?: ReadonlySet<string>;
  /** Whether it arrived as it would have with no watch keeping channels live
   * (`unattended`), kept from arrival so a channel closed while it waits does
   * not change what it wakes. */
  addressable: boolean;
  /** Replayed history: it wakes no watch whose stream starts after it. */
  replay?: true;
};
export type Heard = { triggers: Trigger[]; held?: true; discarded?: string[] };

/** One agent's runtime in one of its communities, for as long as it is a
 * member there. Edits do not replace it: each job reads the agent as it is
 * when the job starts, and the watches are recompiled only when its attention
 * changes. */
export type Runner = {
  /** Its membership's key. */
  readonly key: AgentKey;
  /** The agent there, as custody signs and reads in that community. */
  readonly member: Membership;
  /** The partition its community's activity is kept under. */
  readonly scope: string;
  /** The registration whose `run` it calls; a new one aborts the in-flight run. */
  type: RegisteredAgentType | undefined;
  protectionRevision: number;
  /** Its type or protection changed since its community was last ready, so
   * a reload in place no longer holds its custody. */
  changed?: true;
  controller: AbortController;
  /** Events waiting to run in each lane, mentions first; due timers are found
   * when a run starts instead. */
  readonly queues: Record<Lane, Job[]>;
  running: boolean;
  /** Each lane's runs in the current minute. */
  readonly rates: Record<Lane, { windowStart: number; admitted: number }>;
  /** Watches catching up now, whose live events wait in `waiting` until they
   * have, so the older events come first. */
  catching: ReadonlySet<string>;
  readonly waiting: Map<string, { jobs: Job[]; bytes: number }>;
  /** Failed history streams keep their deadlines across reconnects. */
  readonly readRetries: Map<
    string,
    { object: AttentionObject; delay: number; failure: WatchReadFailure }
  >;
  /** Watch jobs released from `waiting`, oldest first, going into the queue
   * as it has room. */
  readonly later: Job[];
  /** Events seen. */
  readonly seen: Set<string>;
  /** Events seen in each channel, as many as a reconnect replays of it, so
   * other channels' traffic cannot push out one a replay sends again. Only the
   * `SEEN_CHANNELS` most recently active channels are kept. */
  readonly seenIn: Map<string, Set<string>>;
  /** Mentions it was given, with their times, kept while a read can find
   * them again, and seen as long. Any traffic pushes ids out of the seen
   * sets, which only hold a count, and one pass can read a mention another
   * gave. */
  readonly mentioned: Map<string, number>;
  /** Owner messages plugins delivered as mentions (`deliverMention`), so
   * each reaches the agent once, and never also as a watch. */
  readonly delivered: Set<string>;
  /** Replayed events waiting, oldest first, until the agent has room for the
   * jobs each makes. */
  readonly backlog: PendingEvent[];
  /** A missed event catch-up is still giving out, with delivered and rejected
   * matches retained while its other watches wait. */
  fanning?: { id: string; done: ReadonlySet<string> };
  /** Turns still counted as working, which a change of type waits out. */
  working: number;
  /** Its typing pulses, one per conversation it is working in. */
  readonly typing: Pulses;
  /** A provider/config transition owns the idle runner and pauses its queue. */
  transitioning: boolean;
  /** Watched events whose channel roster is not confirmed yet, by id: they are
   * matched again once it is (see `RunnerHost.member`). */
  readonly held: Map<string, PendingEvent>;
  /** Notes plugins left for its next turn, grouped by channel and targeted root. */
  readonly notes: Map<
    string,
    readonly { text: string; root: string | undefined }[]
  >;
  /** Whether native may hold the agent for this copy; true at first, since
   * native outlives a page reload. */
  mayHold: boolean;
  activityClaimed?: boolean;
  /** Advances each time attention is seen off, which voids queued watch work. */
  epoch: number;
  /** Whether a claim has been answered, so `mayHold` is known rather than
   * assumed. */
  asked?: boolean;
  /** Classified watch events not yet queued or dropped, against
   * CLASSIFY_LIMIT. */
  classifying: number;
  /** Classified jobs not yet queued or dropped, by the Interest they go to.
   * Each holds the queue, rate and Interest room it will take when it
   * passes, so work admitted later cannot drop it. */
  readonly classifyingIn: Map<string, number>;
  /** Lanes running a job now: "mention", or an attention job's Interest. */
  readonly busy: Set<string>;
  /** The job each attention lane in `busy` runs, and when it started. */
  readonly active: Map<string, { job: Job; at: number }>;
  /** Jobs waiting on their classifier, counted in `classifyingIn`: whether
   * its result can still queue, and how to give back the queue and Interest
   * room it holds when it is cancelled. */
  readonly classifyingJobs: Map<Job, { live(): boolean; release(): void }>;
  /** The last classified event's release: results queue in arrival order. */
  classified: Promise<void>;
  compiled?: {
    attention: Agent["attention"];
    watches: readonly CompiledWatch[];
  };
};

/** The session's live connection: `since` is when it last connected, and is
 * absent while it is down; `epoch` counts its connects; `start` is when its
 * listener started, from which live events, replay included, are heard. */
export type Connection = {
  epoch: number;
  start: number;
  since?: number | undefined;
};
/** An agent's community while it is live: one object for as long as its
 * session lasts. */
export type LiveCommunity = {
  readonly session: Pick<RelaySession, "readRemote" | "live" | "attendPending">;
  /** Aborts when the session is replaced, so no work outlives it. */
  readonly controller: AbortController;
  readonly connection: Connection;
};
/** One agent's catch-up, for the community and connect it started under, and
 * for its watches, the attention; any of them changing starts another. The
 * mention pass has no attention: an edit does not change what it reads. */
export type Pass = {
  attention?: Agent["attention"];
  community: LiveCommunity;
  epoch: number;
  controller: AbortController;
  done?: boolean;
  /** When it was done, so a stream live does not cover is read again. */
  doneAt?: number;
  failedAt?: number;
};

/** An agent's membership in a community, which has a runner of its own. */
export type RunnerMember = Readonly<{
  key: AgentKey;
  pubkey: string;
  relay: string;
  type: string;
  protectionRevision?: number | undefined;
  /** The partition its community's activity is kept under. */
  scope: string;
}>;

/** What the runner needs of its host. Each agent it names is a membership,
 * by its key. */
export type RunnerHost = RunnerHandleHost & {
  /** Session controls refresh when this copy gains or loses native custody. */
  ownershipChanged?(): void;
  /** A failed watch read set or cleared its retry status. */
  watchReadFailuresChanged(): void;
  transitionChanged?(): void;
  /** The agent, while its community is live to run it in. */
  ready(key: AgentKey): Agent | undefined;
  /** Whether the agent's community is reloading in place: it starts nothing
   * new until ready, but keeps custody and its turn meanwhile. */
  reloading?(key: AgentKey): boolean;
  /** The membership's saved Attention, even while it is disconnected. */
  savedAttention(key: AgentKey): Agent["attention"];
  /** Whether the agent's own read of DMs its owner cannot read is due: false
   * while it backs off, undefined when it has none here. */
  privateMentionsDue?(agent: Agent): boolean | undefined;
  /** Reads the agent's mentions as itself, failing while any DM they are in
   * is only partly known. */
  readPrivateMentions?(
    agent: Agent,
    filter: ReadFilter,
    signal: AbortSignal,
  ): Promise<readonly RelayEvent[]>;
  /** Reads as the agent itself what the owner's session cannot, resolving
   * the channels of what it returns, or undefined when the agent has no read
   * of its own here. */
  readAsAgent?(
    agent: Agent,
    filter: ReadFilter,
    signal: AbortSignal,
  ): Promise<readonly RelayEvent[]> | undefined;
  /** Whether the event is in a DM only the agent, not its owner, can read. */
  ownerHidden?(agent: Agent, event: RelayEvent): boolean;
  /** A profile the agent's community has already read, with no new read. */
  profile?(agent: Agent, pubkey: string): RelayEvent | undefined;
  /** Whether the event's channel is a DM between the agent and one other. */
  dm(agent: Agent, event: RelayEvent): boolean;
  /** Whether the event came as it would have with no watch keeping channels
   * live or looking them up; one heard `live`, or read by catch-up. */
  unattended(agent: Agent, event: RelayEvent, live: boolean): boolean;
  /** Whether the channel is flat, with no threads: a DM of any size or a
   * Solo chat. */
  flat(agent: Agent, channelId: string): boolean;
  /** Its community, while live. */
  community(agent: Agent): LiveCommunity | undefined;
  /** Arms saved composer follow-ups behind these exact interrupted requests. */
  resumeFollowUps?(agent: Agent, turns: Readonly<Record<string, string>>): void;
  abandonFollowUps?(
    agent: Agent,
    turns: Readonly<Record<string, string>>,
  ): void;
  /** Every saved record, whose watches' catch-up progress is kept. */
  records(): readonly AgentRecord[];
  /** Catch-up progress, as saved. */
  checkpoints: {
    read(): Readonly<Record<string, Checkpoint>>;
    /** Throws when storage refuses it. */
    write(checkpoints: Readonly<Record<string, Checkpoint>>): void;
  };
  /** Mention turns working when the page went away, as saved. */
  interrupted: {
    read(): Interrupted;
    /** Saves the agent's turns. Rejects when storage refuses it. */
    write(key: AgentKey, turns: InterruptedTurns): Promise<void>;
    /** This copy began or stopped holding an agent with saved turns. */
    changed(): void;
  };
  /** The partition its community's activity is kept under, while live. */
  scope(agent: Agent): string | undefined;
  /** Whether plugins have finished starting. */
  pluginsSettled(): boolean;
  /** The relay head of `slug` in its attention set, when its attention is on
   * the relay. */
  revision?(key: AgentKey, slug: string): string | undefined;
  /** Whether a change other than timer progress is waiting or saving. Its
   * timers wait for it, since it may rearm, restart or remove one. */
  changing(key: AgentKey): boolean;
  /** Its timers' run state, with progress still being saved. */
  timers(key: AgentKey): Readonly<Record<string, TimerState>>;
  /** Saves a timer pass's progress. Its timers see it at once, and it stays
   * in memory even if the save fails, so a timer does not run again at once. */
  progress(key: AgentKey, progress: TimerProgress): void;
  /** The team sections of its prompt; empty without a team. */
  team(key: AgentKey): string;
  /** When the agent runs on a model route for this turn, given the owner's
   * `pick` for it: what chooses the model and effort of a turn it starts. */
  route?(
    agent: Agent,
    type: RegisteredAgentType,
    trigger: Trigger,
    place: SessionPlace | undefined,
    pick: Readonly<{ model?: string; effort?: string }>,
    signal: AbortSignal,
  ): Promise<((signal: AbortSignal) => Promise<RoutedPick>) | undefined>;
  /** What its next run starts with, from this device's storage only. */
  start(agent: Agent): Start<unknown> | Promise<Start<unknown>>;
  prepareSession?(
    agent: Agent,
    type: RegisteredAgentType,
    trigger: Trigger,
    placement: Readonly<{
      source: AgentSessionSource;
      conversation: AgentSessionSource;
    }>,
    signal: AbortSignal,
  ): Promise<
    | Readonly<{
        session: AgentSessionAssociation;
        context?: string;
        acknowledged(): void;
      }>
    | undefined
  >;
  /** Where a plugin places this top-level mention's reply; see
   * `Agents.registerMentionPlacement`. */
  placeMention?(
    agent: Agent,
    channel: string,
    event: RelayEvent,
    signal: AbortSignal,
  ): Promise<import("./mention-placement").PlacedMention>;
  mentionContext?(
    agent: Agent,
    channel: string,
    event: RelayEvent,
  ): string | undefined;
  routeConversation?(
    agent: Agent,
    type: RegisteredAgentType,
    trigger: Extract<Trigger, { type: "mention" | "plugin" | "attention" }>,
    placement: Readonly<{
      source: AgentSessionSource;
      conversation: AgentSessionSource;
    }>,
    signal: AbortSignal,
    nativePlacement?: true,
    pinNativePlacement?: () => Promise<void> | undefined,
  ): ReturnType<NonNullable<import("./types").Delivery["routeConversation"]>>;
  /** The decisions service that runs classifiers, where there is one. */
  decisions(): Decisions | undefined;
  /** The event's surroundings for the classifier. */
  context(agent: Agent, event: RelayEvent): Promise<ClassifierContext>;
  /** A person's name as the agent's community shows it. */
  displayName(agent: Agent, pubkey: string): string | null;
  /** Signs, reads and claims as each agent; absent where agents cannot run. */
  custody:
    | (NonNullable<RunnerHandleHost["custody"]> &
        Pick<AgentsNative, "claim" | "release">)
    | undefined;
  /** This device's view of each agent's work. */
  activity: LocalAgentActivity;
  /** Whether a mention in `channel` continues the agent's owner's Solo chat,
   * so its turn answers, and shows typing, at channel top level. */
  soloChat(
    agent: Agent,
    channel: string,
    signal: AbortSignal,
  ): Promise<boolean>;
  /** Whether the channel's turns are at its top level (a Solo chat), when
   * its community knows the channel's kind now; undefined when it doesn't. */
  flatChannel?(agent: Agent, channel: string): boolean | undefined;
  woke?(
    key: AgentKey,
    object: AttentionObject,
    events?: readonly RelayEvent[],
  ): void;
  /** A run of the agent ended, with everything it handed to `workingUntil`. */
  finished(key: AgentKey): void;
  /** A harness's title for the conversation a mention started; may name a Solo chat. */
  named(agent: Agent, event: RelayEvent, title: string): void;
};
