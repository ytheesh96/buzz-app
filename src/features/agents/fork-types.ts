// Fork-only additions to the agent types in ./types.ts. Keeping them here,
// not inline in upstream's file, keeps upstream syncs from conflicting.
// ./types.ts re-exports everything below and joins the `Fork*Fields` blocks
// onto its own types with `&`.
import type { ComponentType } from "react";
import type { Contribution } from "../../plugins/contributions";
import type { AttentionObject, AttentionValue } from "./attention";
import type { AgentKey } from "./membership";
import type { Agent, AgentUpdateRequest, SessionPlace } from "./types";

/** Fields joined onto `AgentCreateProps`. */
export type ForkAgentCreateProps = {
  /** Local patch: the reviewed change when the owner reviews an agent's
   * proposed edit, so a hosted type shows what it will and won't change. */
  proposal?: AgentUpdateRequest;
};
/** Whom an agent answers: only its owner and `people`, or anyone in the
 * community. An empty `people` under "people" means only the owner. */
export type AgentShareAccessState = Readonly<{
  access: "people" | "anyone";
  people: readonly string[];
  /** One line the dialog shows under the list, such as a risk to know. */
  notice?: string;
}>;
export type AgentShareAccess<Config = unknown> = Readonly<{
  read(
    agent: Agent<Config>,
    signal: AbortSignal,
  ): Promise<AgentShareAccessState>;
  /** Rejects with a message the dialog shows; resolves once saved. */
  write(
    agent: Agent<Config>,
    next: Pick<AgentShareAccessState, "access" | "people">,
  ): Promise<void>;
  /** Shown beside Save when a change would interrupt the agent. */
  saveNote?: string;
}>;
/** A row a plugin adds to the actions menu of agent cards on the Agents page
 * (the "..." button and right-click), for every agent or those `appliesTo`
 * accepts. */
export type AgentCardAction = Readonly<{
  id: string;
  label: string;
  /** Drawn before the label. */
  icon?: ComponentType;
  /** Whether the row shows for this agent; absent, it shows for each. */
  appliesTo?: (agent: Agent) => boolean;
  /** Runs when the row is chosen. A rejection shows on the card. */
  run(agent: Agent): void | Promise<void>;
  /** Calls `listener` when `appliesTo` may answer differently. */
  subscribe?: (listener: () => void) => () => void;
}>;
export type RegisteredAgentCardAction = Contribution<AgentCardAction>;
/** A small mark a plugin draws on agent cards, such as a status dot. The
 * component decides from `agent` whether to draw anything; it renders nothing
 * to stay out of the way. Keep it small: the card gives it a line beside the
 * name. */
export type AgentCardStatus = Readonly<{
  id: string;
  component: ComponentType<{ agent: Agent }>;
}>;
export type RegisteredAgentCardStatus = Contribution<AgentCardStatus>;
/** Fields joined onto `Model`. */
export type ForkModelFields = Readonly<{
  /** Pickers list models with the same group in a submenu named by it, as a
   * hosted runtime with many providers names each model "<group> · <model>". */
  group?: string;
}>;
/** A runtime (or runtime profile) choice for a hosted agent's composer picker. */
export type RuntimeOption = Readonly<{
  id: string;
  label: string;
  /** Optional section heading for related runtime profiles (e.g. "Hermes"). */
  group?: string;
}>;
/** Fields joined onto `Models`. */
export type ForkModelsFields = Readonly<{
  /** Optional runtime/profile choices for hosted agents that switch runtimes per chat. */
  currentRuntime?: string;
  /** The runtime whose `models` and `current` are currently loaded. */
  modelsRuntime?: string;
  runtimes?: readonly RuntimeOption[];
  /** Picks for this conversation are saved as its own setting with the
   * type's `savePick`, not for the next run only. */
  savesPicks?: boolean;
  /** The conversation's saved picks, apart from the defaults in `current`. */
  saved?: Readonly<{ model?: string; effort?: string }>;
  /** A saved model or effort the conversation's runtime doesn't offer (one
   * saved on another runtime). Never shown as current; any pick replaces it,
   * and Reset clears it. */
  stale?: Readonly<{ model?: string; effort?: string }>;
}>;
/** A runtime, model and effort pick for one agent's run or conversation. */
export type ConversationPick = Readonly<{
  runtime?: string;
  model?: string;
  effort?: string;
}>;
/** Fields joined onto `AgentProvider`. */
export type ForkAgentProviderFields = Readonly<{
  /** The provider has its own page, so Harness defaults shows no row for it.
   * Its dialog still opens where a setup step needs it (Create agent's Set up). */
  hideInDefaults?: boolean;
}>;
/** Fields joined onto `AgentType`. Local patch: a hosted type (`remote`) may
 * also offer `models`, whose picks reach its provider as the message's model
 * and effort tags, and `sessionControls`, which act through its provider
 * rather than this app's runners; a provider may hold its agents' Interests
 * and timers itself (`remote.attention`). */
export type ForkAgentTypeFields<Config = unknown> = {
  /** Who in the community may talk to one of the owner's running agents.
   * With it, the agent's profile offers Share, a Share access dialog the
   * host draws; the type only reads and writes the choice. Not the
   * Marketplace share, which publishes a definition for others to copy. */
  shareAccess?: AgentShareAccess<Config>;
  /** Saves a composer pick as the conversation's own setting, so every later
   * run there uses it, whoever starts it, and `models` for that place lists it
   * in `saved`. Only the fields given change; null resets the conversation's
   * model and effort. Offered where `models` answers `savesPicks`. */
  savePick?(
    agent: Agent<Config>,
    place: SessionPlace,
    pick: ConversationPick | null,
  ): Promise<void>;
};
/** Fields joined onto `RemoteAgentType`. */
export type ForkRemoteAgentTypeFields = Readonly<{
  /** Reads and changes the Interests, watches and timers its provider holds
   * and runs for the agent, in this app's Attention shape, so a plugin can
   * add a check-in as it would to a local agent. `get` also says whether its
   * provider runs them now. `set` applies `attention` (slug to value, `null`
   * deletes) whole or not at all, and rejects it if any object in `expected`
   * (by slug, as last read; `null` when it was absent) changed since, or
   * what the provider refuses, such as a limit. A timer with a
   * `channel` wakes the agent in that conversation. Without it, a hosted
   * agent's attention can only be edited in the provider's own settings.
   * Both are optional: upstream's `attention.read` shares this field, and a
   * provider may offer either. */
  attention?: Readonly<{
    get?(
      input: Readonly<{
        pubkey: string;
        community: string;
        signal: AbortSignal;
      }>,
    ): Promise<HostedAttentionRecord>;
    set?(
      input: Readonly<{
        pubkey: string;
        community: string;
        attention: Readonly<Record<string, AttentionValue | null>>;
        expected: Readonly<Record<string, AttentionObject | null>>;
        signal: AbortSignal;
      }>,
    ): Promise<void>;
  }>;
}>;
/** A hosted agent's attention as its provider holds it: its objects by slug,
 * and whether its provider runs them now. */
export type HostedAttentionRecord = Readonly<{
  attention: Readonly<Record<string, AttentionObject>>;
  enabled: boolean;
}>;
/** A hosted agent's attention, read and changed through its provider. */
export type EditableHostedAttention = Readonly<{
  get(signal?: AbortSignal): Promise<HostedAttentionRecord>;
  /** Applies `attention` only while each slug in `expected` is still as
   * read (`null`: still absent); otherwise it rejects and changes nothing. */
  set(
    attention: Readonly<Record<string, AttentionValue | null>>,
    expected: Readonly<Record<string, AttentionObject | null>>,
    signal?: AbortSignal,
  ): Promise<void>;
}>;
/** Fields joined onto `Agents`. */
export type ForkAgentsFields = {
  /** Adds a row to agent cards' actions menu while the plugin is on. */
  registerAction(action: AgentCardAction): void;
  /** The card actions active plugins add now. */
  addedActions(): readonly RegisteredAgentCardAction[];
  /** Adds a small mark, such as a status dot, to agent cards while the plugin
   * is on. */
  registerCardStatus(status: AgentCardStatus): void;
  /** The card marks active plugins add now. */
  cardStatuses(): readonly RegisteredAgentCardStatus[];
  /** A hosted agent's attention, through its provider; undefined unless the
   * agent is hosted here and its provider offers it. Each call stops with
   * the agent's community connection. */
  editHostedAttention(agent: AgentKey): EditableHostedAttention | undefined;
  /** Saves a composer pick as the conversation's setting where the agent's
   * type offers `savePick`; false where it doesn't. */
  savePick?(
    agent: AgentKey,
    place: SessionPlace,
    pick: ConversationPick | null,
  ): Promise<boolean>;
};
