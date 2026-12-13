// Types the Codex runtime (runtime.ts) keeps its requests, turns and
// bindings in.
import type {
  ProjectSource,
  Project,
} from "../../features/agent-harness/project";
import type { AgentProtection } from "../../features/agent-protection/service";
import type { ConversationWake } from "../../features/agent-harness/plugin-wake";
import type { StartedSections } from "../../features/agent-harness/sections/compose";
import type { AgentKey } from "../../features/agents/membership";
import type {
  AgentHandle,
  Delivery,
  StandaloneTurn,
} from "../../features/agents/service";
import type { EventData } from "../../features/relay/events";
import type { ChannelLabel } from "../../features/channels/channel-icon";
import type { Config } from "./config";
import type { Conversation } from "./prompt";
import type { AppServer } from "./rpc";
import type { GatewayBinding } from "../../features/agents/gateway/contract";
import type { CodexGateway } from "./gateway";
import type { CodexRuntime } from "./runtime";

export type Request = {
  current?: () => boolean;
  /** Settles once Codex accepts or refuses this request's steer. */
  steering?: Promise<void>;
  unaddressed?: Pick<StandaloneTurn, "prompt" | "signal">;
  /** The agent's community and owner, as `origin:viewer`. */
  scope: string;
  event?: EventData;
  /** Publish/activity root; unlike toolRoot, retained in DMs. */
  replyRoot?: string;
  sourceRoot?: string;
  agent: AgentHandle;
  settings: Config;
  conversation: Conversation;
  /** Presentation scope, independent of the harness session and reply routing. */
  activityScope: string;
  /** A plugin's wake, for which `event` is its local anchor. */
  wake?: ConversationWake;
  wakeText?: Delivery["wakeText"];
  /** Latest request's thread, independent of session scope; absent in DMs. */
  toolRoot?: string;
  /** The agent's team sections, if it is on a team. */
  team: string;
  session?: Delivery["session"];
  sessionContext?: string;
  invocationContext?: string;
  /** The Solo chat's workspace Canvas section, if it has one. */
  project?: string;
  /** `project` for a turn that works where `worksElsewhere` says. */
  projectAt?: (elsewhere: boolean) => string | undefined;
  canvas?: Project;
  solo?: boolean;
  /** The model and effort the owner picked for this turn. */
  model?: string;
  effort?: string;
  /** Chooses them as the turn this request starts begins
   * (`Delivery.route`); one that steers asks nothing. */
  route?: Delivery["route"];
  /** The synced settings in `settings`. */
  synced?: Delivery["synced"];
  /** Called once a final send answers this request, or one steered after it
   * (in its conversation, for a community session), a steering rejection is
   * posted in its place, or the turn ends normally.
   * `stopped` is that the owner's interrupt ended the turn. */
  answered: (stopped?: boolean) => void;
  /** A failed final delivery stays pending until this request gets a reply. */
  finalDelivery?: Error | true;
  step?: (tool: string, target?: string, origin?: "buzz") => void;
  action?: Delivery["action"];
  acknowledged?: (input?: Readonly<{ steering?: true }>) => void;
  accepted?: () => void;
  superseded?: () => void;
  /** Takes a title for a new Solo chat; see `Delivery.named`. */
  named?: (title: string) => void;
  failActivity(reason: string): void;
  /** Given again after a reload stopped its turn partway. */
  resumed?: true;
  /** Notes plugins left for this turn, taken when its input is first built:
   * one that fails or is cancelled before then leaves them for the next. */
  notes?: readonly string[];
  /** The membership's gateway route and this delivery's context, frozen at
   * dispatch; used when Codex's own configuration routes to the gateway. */
  gateway?: CodexGateway;
  /** Why a wake ran without the gateway, for its Activity status. */
  gatewayFallback?: Delivery["gatewayFallback"];
};
export type TextRequest = Request & { event: EventData; adopted?: never };
/** `at` is when the binding last took in a message or ended a turn; bindings
 * saved before it existed have none. `tools` is the `addedKey` of the
 * thread's tools, absent when plugins added none. `protection` is the
 * `stateKey` of the protection the thread ran under, absent when unprotected;
 * only a run under the same state resumes it. */
export type Saved = {
  threadId: string;
  workspace: string;
  at?: number;
  tools?: string;
  /** A lost first-turn response must not be treated as an empty session. */
  pending?: true;
  protection?: string;
  /** The base sections the thread started with, which it keeps: a turn is
   * sent the ones that differ now. `shown` is the `key` of the sections its
   * saved prompt last showed. A thread from before they were kept has none. */
  sections?: StartedSections & { shown?: string };
  /** The Buzz session of a thread that has run through the agent gateway;
   * a later gateway turn of the thread continues it. A thread resumes in
   * either mode: each resume sets, or drops, the Buzz headers. */
  gateway?: GatewayBinding;
};
export type Active = {
  /** The server this turn runs on; steering must reach the same process. */
  rpc: AppServer;
  threadId?: string;
  turnId?: string;
  ready: Promise<void>;
  released: Promise<void>;
  nativeCompleted?: Promise<string>;
  /** A native spoken turn keeps the room as its default tool destination. */
  adoptedVoice?: true;
  steeredVoice?: true;
  restoringVoicePolicy?: Promise<void>;
  voiceRetirement?: Promise<void>;
  rejectedSpeech?: Promise<void>;
  steering: Promise<void>;
  reply: Request;
  finished: boolean;
  /** The owner stopped it, so its interruption is not reported. */
  stopped?: boolean;
  /** The one interrupt every Stop of this turn shares. */
  stopping?: Promise<void>;
  /** What the turn runs on, once resolved; a differing pick queues a turn. */
  model?: string;
  effort?: string;
  workspace: string;
  /** Whether it works elsewhere, which its Canvas states the rule from. */
  elsewhere?: boolean;
  signal: AbortSignal;
  tools: AbortController;
  /** Every request this turn has taken in, the first and each steered one. */
  requests: Request[];
  /** Latest acknowledged mention per Buzz thread; independent of session scope. */
  activity: Map<string, Request>;
  /** Steered input may not have been consumed by the running inference yet. */
  actionAmbiguous?: boolean;
  /** Gateway compatibility for steering under the turn's frozen headers. */
  gateway?: string | undefined;
};
/** A watch or timer turn on an ephemeral thread of its own. Its tools have
 * no default destination and it answers no request. */
export type Once = {
  threadId?: string;
  turnId?: string;
  finished: boolean;
  signal: AbortSignal;
  workspace: string;
  agent: AgentHandle;
  scope: string;
  /** Settles once the turn has ended and let go of its thread. */
  released: Promise<void>;
};
/** A queued turn that later messages join once it starts. */
export type Next = {
  request: TextRequest;
  began: Promise<Active | undefined>;
  active?: Active;
  steering: Promise<void>;
  begin: (active?: Active) => void;
};
export type Lane = {
  tail: Promise<void>;
  /** Turns waiting on `tail` to start. */
  queued: Next[];
  /** Messages behind a turn, each steered or queued in arrival order. */
  steering: Promise<void>;
  /** How many of them are still being placed. */
  behind: number;
  active?: Active;
  voice?: {
    loaded: Loaded;
    signal: AbortSignal;
    restore(): Promise<void>;
    rejectedSpeechClosing?: Promise<void>;
    /** Set by `end` to the seat's close: typed work queued before it takes
     * no seat, and a new seat opens after it. */
    ending?: Promise<void>;
    /** Ends the seat, and tells its owner why. */
    end(error: Error): void;
  };
  voiceOpening?: true;
};
export type Entry = {
  project: ProjectSource;
  storageKey: string;
  abort: AbortController;
  /** Settles once the same agent's previous run has let go of its threads. */
  after: Promise<void>;
  lanes: Map<string, Lane>;
  saved: Record<string, Saved>;
  /** Standalone turns now running, for their tool calls to find. */
  onces: Set<Once>;
  /** Requests delivered and not yet taken into a turn, nor ended. */
  waiting: Set<Request>;
};

export type Place = { channel?: string; thread?: string };

export type Loaded = Awaited<ReturnType<CodexRuntime["loadThread"]>>;
export type Server = {
  protection?: AgentProtection;
  /** On the shared server: the agents it was chosen for, each once, when it
   * started their work. An agent stays on it until it retires or it exits. */
  routed?: Set<AgentKey>;
  rpc: AppServer;
  opening: Promise<AppServer>;
  /** Threads this process has loaded, and the agent, by key, each belongs to. */
  threads: Map<string, AgentKey>;
  /** Starts a turn of a thread. What it returns takes why the provider refused
   * that turn's model input, if it said. */
  explainer?(threadId: string): () => string | undefined;
};
export type SessionView = { key: string; status: string; detail: string };
/** A saved binding, newest first, for the owner's transcript list, with the
 * channel's name and kind when this community lists it. */
export type SavedConversation = Partial<ChannelLabel> & {
  key: string;
  channelId: string;
  community?: true;
  root?: string;
  threadId: string;
  at?: number;
};
/** A failed turn's error as Codex reports it on `turn/completed`. */
export type TurnError = { message?: string; codexErrorInfo?: unknown };
/** A started or completed item, as the app-server reports it. */
export type Item = {
  id?: string;
  type: string;
  text?: string;
  phase?: string;
  command?: string;
  aggregatedOutput?: string;
};
