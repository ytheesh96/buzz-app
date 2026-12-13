import { hasMember } from "../membership";
import { agentUnavailable, deletingAgent } from "../../agents/choices";
import {
  isWorkflowOperation,
  workflowReference,
} from "../../workflows/protocol";
import { hasTag, type RelayEvent, type EventData } from "../events";
import { PublishRejected } from "../outbox";
import { replyInvocationIntents } from "../messages";
import { messageAuthor } from "../fold";
import { freezeArray } from "../../../shared/freeze-array.ts";
import { RelaySessionAttend } from "./attend";

/** Starting channels, mention validation and preflight, and write validation. */
export abstract class RelaySessionMentions extends RelaySessionAttend {
  /** Hands the owner's signed message in a chat still starting to live
   * listeners (local agents) before the relay can echo it. Listeners drop the
   * later echo of the same event. */
  protected hearStarting(event: RelayEvent, channelId: string) {
    const { liveEventListeners, replayListeners } = this;

    if (this.closed) return;
    const batch = Object.freeze({ events: freezeArray([event]), channelId });
    for (const listener of [...liveEventListeners, ...replayListeners]) {
      try {
        listener(batch);
      } catch (error) {
        console.error("Live listener failed", error);
      }
    }
  }

  /** Who a message in the channel addresses without a mention: a one-to-one
   * DM's other member. */
  protected dmPartners(channelId: string): readonly string[] {
    const { transport } = this;

    const channel = this.channels.queries
      .list()
      .channels.find((item) => item.id === channelId);
    return channel?.channelType === "dm" &&
      channel.members?.length === 2 &&
      transport?.viewer &&
      channel.members.includes(transport.viewer)
      ? channel.members.filter((key) => key !== transport.viewer)
      : [];
  }

  protected validateMentions(channelId: string, pubkeys: readonly string[]) {
    const { transport } = this;

    if (!pubkeys.length) return;
    const channel = this.channels.queries
      .list()
      .channels.find((item) => item.id === channelId);
    // A one-to-one DM's partner is addressed by every message there, so a
    // plain message must still queue while the live stream reconnects.
    // Publication still reads the roster fresh (preflightMentions).
    const partners = this.dmPartners(channelId);
    const addressesPartnerOnly = pubkeys.every((key) => partners.includes(key));
    if (
      transport?.subscribe &&
      this.liveSnapshot.status !== "connected" &&
      !addressesPartnerOnly
    )
      throw new Error(
        "Buzz is reconnecting, so it can’t check who is in this channel yet. Your message is kept; try again in a moment.",
      );
    if (
      this.closed ||
      !this.channels.canWrite(channelId) ||
      !channel?.members ||
      channel.archived
    )
      throw new Error("Couldn’t check who is in this channel. Try again.");
    if (pubkeys.some((key) => !hasMember(channel.members, key)))
      throw new Error(
        "A selected recipient is no longer a channel member; remove them or refresh membership",
      );
  }

  protected invocationScope(
    channelId: string,
    root: string,
  ): ((agentPubkey: string) => boolean) | undefined {
    const { transport, channels, agentChoices, archives, profiles } = this;

    const optIn = replyInvocationIntents.get(this.session);
    const owner = transport?.viewer;
    const communityOrigin = transport?.scope;
    if (!optIn || !owner || !communityOrigin) return;
    const channel = channels.queries.get?.(channelId);
    if (
      !channel ||
      channel.cached ||
      channel.metadataCached ||
      channel.metadataPending ||
      channel.pending ||
      channel.archived ||
      channel.huddle ||
      (channel.channelType !== "stream" && channel.channelType !== "forum")
    )
      return;
    const scope = { agentChoices, archives: archives.queries, viewer: owner };
    const { selectable } = agentChoices.snapshot();
    return (agentPubkey) =>
      !agentUnavailable(scope, agentPubkey) &&
      (profiles.queries.owner?.(agentPubkey) === owner ||
        selectable.some(
          (agent) => agent.managed && agent.pubkey === agentPubkey,
        )) &&
      optIn({
        communityOrigin,
        owner,
        source: { channelId, root },
        agentPubkey,
      });
  }

  protected validateCanvasWrite(event: Pick<EventData, "kind" | "tags">) {
    if (event.kind !== 40100) return;
    const id = event.tags.find((t) => t[0] === "h")?.[1];
    if (!id || this.closed || !this.channels.canWrite(id))
      throw new Error("Canvas access changed; your draft is kept");
  }

  /** Guest admission is rechecked for signed retries and after async preparation. */
  protected validateChannelWrite(event: Pick<EventData, "kind" | "tags">) {
    const { transport, recent } = this;

    // Membership commands have their own relay authorization, including a
    // Guest removing an owned agent. They are not channel contributions.
    if ([9000, 9001, 9022].includes(event.kind)) return;
    const id = event.tags.find(([key]) => key === "h")?.[1];
    if (!id || this.channels.queries.get?.(id)?.viewerRole !== "guest") return;
    // Workflow-coordinate deletion is an ownership action, not a contribution.
    // Full command validation still runs before signing and publication.
    if (event.kind === 5 && isWorkflowOperation(event)) {
      const workflow = workflowReference({
        ...event,
        pubkey: transport?.viewer ?? "",
      });
      if (this.workflows.capability.permissions.canDelete(workflow)) return;
    }
    // The relay permits a verified owner to edit/delete their agent's messages.
    const targets = event.tags.filter(([key]) => key === "e");
    if (
      (event.kind === 40003 || event.kind === 5) &&
      targets.length &&
      targets.every(([, target]) => {
        const original =
          this.local().find((item) => item.event.id === target)?.event ??
          recent.peek(target ?? "")?.event ??
          this.retainedEvent(target ?? "");
        return (
          original &&
          [9, 40002].includes(original.kind) &&
          original.tags.some(([key, value]) => key === "h" && value === id) &&
          this.profiles.queries.owner?.(
            messageAuthor(original, transport?.archiveAuthority),
          ) === transport?.viewer
        );
      })
    )
      return;
    throw new Error("You have read-only access to this channel.");
  }

  /** Only a new publication is signed, so a retry that confirms an event
   * already published is never refused here. Admission owns the archive half
   * of the rule: bringing an agent back takes it out of its archive. */
  protected validateNewRecipients(event: Pick<EventData, "kind" | "tags">) {
    if (event.kind !== 9) return;
    const choices = this.agentChoices.snapshot();
    if (
      event.tags.some(
        ([name, key]) => name === "p" && deletingAgent(choices, key ?? ""),
      )
    )
      throw new Error(
        "A selected agent is being deleted. Remove it before sending.",
      );
  }

  protected validateMentionEvent(event: Pick<EventData, "kind" | "tags">) {
    if (event.kind !== 9) return;
    const recipients = event.tags.filter(([name]) => name === "p");
    if (!recipients.length) return;
    if (
      recipients.length > 32 ||
      recipients.some(
        (tag) => tag.length !== 2 || !/^[0-9a-f]{64}$/.test(tag[1] ?? ""),
      )
    )
      throw new Error("Invalid mention recipients");
    const destinations = event.tags.filter(([name]) => name === "h");
    if (destinations.length !== 1 || !destinations[0]?.[1])
      throw new Error("A channel is required");
    this.validateMentions(
      destinations[0][1],
      recipients.map((tag) => tag[1] ?? ""),
    );
  }

  protected async prepareMentionPublication(
    event: RelayEvent,
    signal: AbortSignal,
  ) {
    if (event.kind !== 9 || !event.tags.some(([name]) => name === "p")) return;
    // A stream may have missed membership changes. Neither AUTH nor a cached
    // roster proves freshness; each attempt prepares outside the dispatch phase.
    const generation = this.liveGeneration;
    const epoch = this.accessEpoch;
    const cleared = this.cacheClearEpoch;
    try {
      await this.preflightMentions(event, signal);
    } catch (error) {
      throw new PublishRejected(
        error instanceof Error
          ? error.message
          : "Mention rejected before dispatch",
      );
    }
    return () => {
      if (
        this.closed ||
        generation !== this.liveGeneration ||
        epoch !== this.accessEpoch ||
        cleared !== this.cacheClearEpoch
      )
        throw new PublishRejected(
          "Channel membership changed during mention verification; retry",
        );
      try {
        this.validateMentionEvent(event);
      } catch (error) {
        throw new PublishRejected(
          error instanceof Error
            ? error.message
            : "Mention rejected before dispatch",
        );
      }
    };
  }

  protected async preflightMentions(event: EventData, signal?: AbortSignal) {
    const { transport, requests } = this;

    this.validateMentionEvent(event);
    if (event.kind !== 9 || !event.tags.some(([name]) => name === "p")) return;
    if (!transport) throw new Error("Relay is unavailable");
    const channelId = event.tags.find(([name]) => name === "h")?.[1];
    if (!channelId) throw new Error("A channel is required");
    const epoch = this.accessEpoch;
    const generation = this.liveGeneration;
    const cleared = this.cacheClearEpoch;
    const events = await requests.reader.read(
      [
        {
          kinds: [39002],
          consistency: "strong",
          authors: [transport.relayAuthor],
          "#d": [channelId],
          limit: 1,
        },
      ],
      { ...(signal ? { signal } : {}), priority: "foreground", fresh: true },
    );
    signal?.throwIfAborted();
    if (
      this.closed ||
      epoch !== this.accessEpoch ||
      generation !== this.liveGeneration ||
      cleared !== this.cacheClearEpoch
    )
      throw new Error(
        "Channel membership changed during mention verification; retry",
      );
    // Transport verifies signatures. Require positive evidence at this exact
    // authority/coordinate; an empty or failed read is unknown, never permission.
    const roster = events[0];
    const coordinates = roster?.tags.filter(([name]) => name === "d");
    if (
      events.length !== 1 ||
      !roster ||
      roster.kind !== 39002 ||
      roster.pubkey !== transport.relayAuthor ||
      !hasTag(roster, "d", channelId) ||
      coordinates?.length !== 1 ||
      coordinates[0]?.length !== 2
    )
      throw new Error(
        "Could not verify current channel membership; refresh and retry",
      );
    this.accept([roster]);
    this.validateMentionEvent(event); // A newer live removal beats an older read result.
    if (
      !hasTag(roster, "p", transport.viewer) ||
      event.tags.some(
        ([name, key]) => name === "p" && !hasTag(roster, "p", key ?? ""),
      )
    )
      throw new Error(
        "A selected recipient is no longer a channel member; remove them or refresh membership",
      );
  }
}
