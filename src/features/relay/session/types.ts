import type { LocalAgentSource } from "../../agents/local-activity";
import type { LocalAgents } from "../../agents/local";
import type { PresenceActivity } from "../../presence/activity";
import type { IdentityNames } from "../../identity-names/service";
import type { ReadPublisherLock } from "../read-state";
import type { ReadStateStorage } from "../read-state-storage";
import type { ChannelStoreOptions } from "../store";
import type { LiveSnapshot } from "../live";
import type { OutboxStorage } from "../outbox";
import type { ThreadFollowStorage } from "../thread-follows";
import type { createOwnerMentionStore } from "../owner-mentions";
import type { VisibleEvent } from "../projection";
import type { RelaySessionCore } from "./core";

// Types the relay session's modules share.

export type EventViewSnapshot = Readonly<{
  status: "idle" | "loading" | "ready" | "error";
  events: readonly VisibleEvent[];
  error?: string | undefined;
}>;
/** `createRelaySession`'s options. */
export type RelaySessionOptions = ChannelStoreOptions & {
  identityNames?: IdentityNames | undefined;
  agentChoices?: LocalAgents | undefined;
  localAgents?: LocalAgentSource | undefined;
  presenceActivity?: PresenceActivity;
  outboxStorage?: OutboxStorage;
  ownerMentionStore?: ReturnType<typeof createOwnerMentionStore>;
  readStateStorage?: ReadStateStorage;
  /** The device-local follow choices imported once into sync. */
  threadFollows?: ThreadFollowStorage;
  readPublisherLock?: ReadPublisherLock;
  /** Overrides the 30-day read floor, for fixtures on a toy clock. */
  readStateFloor?: () => number;
  deliveryTimeoutMs?: number;
  /** Live evidence for conversations that are not shown reaches subscribers
   * at a fixed rate (`BACKGROUND_MS`) instead of once per event. */
  backgroundLane?: boolean;
};
export type Catchup = {
  generation: number;
  state: "pending" | "verified" | "deferred" | "error";
  error?: string | undefined;
  transient?: boolean;
  retryAt?: number;
};
export type LiveView = LiveSnapshot &
  Readonly<{
    roster: ReturnType<RelaySessionCore["channels"]["roster"]>;
    heads: readonly Readonly<{
      channelId: string;
      state: "pending" | "verified" | "deferred" | "error";
      error?: string;
      transient?: true;
    }>[];
    /** Public previews closed by the relay, awaiting a metadata recheck. A
     * failed recheck keeps them suspended; recovery retries it. */
    previews?: "checking" | "suspended";
  }>;
export type SetupNotice = Readonly<{ id: string; name: string; error: string }>;
