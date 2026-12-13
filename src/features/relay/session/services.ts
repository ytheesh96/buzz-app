import { repoDestinations } from "../../repos/destinations";
import { createAgentChoices } from "../../agents/choices";
import { createPresence } from "../../presence/presence";
import { createHostedAgents, withHostedAgents } from "../../presence/hosted";
import { createAgentMemories } from "../../agents/memory";
import { createMemberAdministration } from "../../channel-members/administration";
import { createChannelLifecycle } from "../channel-lifecycle";
import { createWorkflows } from "../../workflows/capability";
import { createAgentActivity } from "../../agents/activity";
import { inventoryReader } from "../../agents/inventory";
import { readRelayLibrary } from "../../agents/relay-library";
import { createAgentLibrary } from "../../agents/library";
import { readSharedAgents } from "../../agents/shared-library";
import { createIdentityArchives } from "../identity-archives";
import { createChannelActivity } from "../channel-activity";
import { createUserStatuses } from "../user-status";
import { createEmojiDirectory } from "../emoji-directory";
import { EMOJI_SET_KIND } from "../emoji";
import { createProfileDirectory } from "../profile-directory";
import { createChannelStore } from "../store";
import { UploadError } from "../attachments";
import { transportPartition } from "../partition";
import { retryRead } from "../read-retry";
import { RelaySessionAccept } from "./accept";

/** The session's services: presence, profiles, emoji, statuses, memories,
 * agents, channels and channel details. */
export abstract class RelaySessionServices extends RelaySessionAccept {
  /** Builds `observedPresence`; the constructor calls it in its original place. */
  protected createObservedPresence() {
    const { transport, options } = this;
    return createPresence(
      transport,
      options.presenceActivity,
      (status, signal) =>
        this.traffic?.publishPresence?.(status, signal) ??
        Promise.resolve(false),
      this.notify.bind(this),
    );
  }

  /** Builds `archives`; the constructor calls it in its original place. */
  protected createArchives() {
    const { requests, transport } = this;
    return createIdentityArchives(
      requests.reader,
      transport?.archiveAuthority,
      this.notify.bind(this),
      { writer: transport?.identityArchive, viewer: transport?.viewer },
    );
  }

  /** Builds `profiles`; the constructor calls it in its original place. */
  protected createProfiles() {
    const { verified, localViews, transport, archives } = this;
    return createProfileDirectory(
      verified,
      localViews,
      this.notify.bind(this),
      transport &&
        (transport.verifiedProfiles || transport.readVerifiedProfileAuthority)
        ? {
            authority: transport.verifiedProfiles,
            refresh: transport.readVerifiedProfileAuthority?.bind(transport),
            subscribe: (filter, sink) =>
              this.traffic?.syncVerifiedProfiles?.(filter, sink),
          }
        : undefined,
      archives.queries,
      // Created below; only reads after construction use it.
      { prefetch: (authors) => this.statuses.prefetch(authors) },
    );
  }

  /** Builds `presence`; the constructor calls it in its original place. */
  protected createPresence() {
    const { observedPresence, profiles, options } = this;
    return withHostedAgents(
      observedPresence,
      createHostedAgents({
        owner: (pubkey) => profiles.queries.owner?.(pubkey),
        subscribeOwners: profiles.queries.subscribe,
        limited: observedPresence.limited,
        subscribeSelection: observedPresence.subscribeSelection,
        activity: options.presenceActivity,
        read: (filters, signal) =>
          this.readVerified(filters, { signal }, false),
        notify: this.notify.bind(this),
      }),
    );
  }

  /** Builds `emoji`; the constructor calls it in its original place. */
  protected createEmoji() {
    const { verified, transport, writer, uploadAttachment, lifetime } = this;
    const store = this;
    return createEmojiDirectory(
      verified,
      this.notify.bind(this),
      transport?.viewer,
      transport &&
        writer &&
        (!writer.kinds || writer.kinds.includes(EMOJI_SET_KIND))
        ? {
            writer,
            ...(uploadAttachment
              ? {
                  async upload(file: File, signal: AbortSignal) {
                    const combined = AbortSignal.any([
                      signal,
                      lifetime.signal,
                      store.uploadLifetime.signal,
                    ]);
                    combined.throwIfAborted();
                    if (store.closed) throw new UploadError("denied");
                    const result = await uploadAttachment(file, combined);
                    combined.throwIfAborted();
                    if (store.closed) throw new UploadError("denied");
                    return result;
                  },
                }
              : {}),
          }
        : undefined,
    );
  }

  /** Builds `statuses`; the constructor calls it in its original place. */
  protected createStatuses() {
    const { verified, transport, writer, emoji } = this;
    return createUserStatuses(
      verified,
      transport?.viewer,
      writer,
      this.notify.bind(this),
      emoji.tags,
    );
  }

  /** Builds `memories`; the constructor calls it in its original place. */
  protected createMemories() {
    const { transport } = this;
    return createAgentMemories(
      transport?.readAgentMemories,
      transport?.viewer ?? "",
      () =>
        !this.closed &&
        !this.revoking &&
        !this.cacheClearing &&
        this.memoryConnected,
      this.notify.bind(this),
    );
  }

  /** Builds `agentLibrary`; the constructor calls it in its original place. */
  protected createAgentLibrary() {
    const { transport, requests } = this;
    return createAgentLibrary(
      transport
        ? inventoryReader(
            transport.readAgentLibrary ? requests.readAgentLibrary : undefined,
            (signal) =>
              readRelayLibrary(requests.reader, transport.viewer, signal),
          )
        : undefined,
      this.notify.bind(this),
    );
  }

  /** Builds `sharedAgents`; the constructor calls it in its original place. */
  protected createSharedAgents() {
    const { transport, requests } = this;
    return createAgentLibrary(
      transport
        ? async (signal) => ({
            definitions: [],
            identities: await readSharedAgents(
              requests.reader,
              transport.viewer,
              signal,
            ),
          })
        : undefined,
      this.notify.bind(this),
    );
  }

  /** Builds `agentChoices`; the constructor calls it in its original place. */
  protected createAgentChoices() {
    const {
      transport,
      agentLibrary,
      sharedAgents,
      options,
      archives,
      lifetime,
    } = this;
    return createAgentChoices({
      // Offline sessions keep their historical, never-matching agent scope.
      scope: transport ? transportPartition(transport) : "undefined:undefined",
      library: agentLibrary.queries,
      shared: sharedAgents.queries,
      native: options.agentChoices,
      archives: archives.queries,
      signal: lifetime.signal,
    });
  }

  /** Builds `nameSource`; the constructor calls it in its original place. */
  protected createNameSource() {
    const { transport, profiles, agentLibrary } = this;
    return {
      viewer: transport?.viewer,
      profiles: profiles.queries,
      agentLibrary: agentLibrary.queries,
      relayUrl: transport?.scope,
    };
  }

  /** Builds `activity`; the constructor calls it in its original place. */
  protected createActivity() {
    const { transport, recent, options, lanes } = this;
    return createAgentActivity(
      !!transport?.agentActivity && !!transport.subscribe,
      (generation) => this.traffic?.observe?.(generation),
      (channel) => this.canAccess(channel),
      this.notify.bind(this),
      (id) => recent.peek(id)?.event ?? this.retainedEvent(id),
      options.localAgents && transport
        ? { source: options.localAgents, scope: transportPartition(transport) }
        : undefined,
      lanes,
    );
  }

  /** Builds `channelActivity`; the constructor calls it in its original place. */
  protected createChannelActivity() {
    const { transport } = this;
    return createChannelActivity(
      transport?.channelActivity
        ? // A transient failure retries quietly before Recent shows its notice.
          (ids, signal) =>
            retryRead(
              (retrySignal) =>
                transport.channelActivity?.(ids, retrySignal) ??
                Promise.resolve([]),
              signal,
            )
        : undefined,
      this.notify.bind(this),
    );
  }

  /** Builds `channels`; the constructor calls it in its original place. */
  protected createChannels() {
    const {
      transport,
      statuses,
      activity,
      profiles,
      options,
      profiling,
      clock,
      localViews,
    } = this;
    return createChannelStore(
      transport
        ? {
            read: (filters, settings) =>
              this.readVerified(filters, settings, false),
            viewer: transport.viewer,
            relayAuthor: transport.relayAuthor,
            archiveAuthority: transport.archiveAuthority,
            channelIdentity: transport.channelIdentity,
            ...(transport.liveLag !== undefined
              ? { liveLag: transport.liveLag }
              : {}),
            media: (url, size) => transport.media(url, size),
            statuses: {
              image: (author) => {
                const url = statuses.queries.snapshot().get(author)?.emojiUrl;
                return url && transport.media(url);
              },
              saved: () => statuses.saved(),
              restore: (events) => statuses.restore(events),
              subscribe: (listener) => statuses.queries.subscribe(listener),
            },
            revokeAccess: this.revokeAccess.bind(this),
            abandonAccess: this.abandonAccess.bind(this),
            previewAccessRestored: activity.refreshLocal,
            rosterComplete: this.dropStrandedSends.bind(this),
            // The viewer's own lookups make a channel known to the viewer's
            // traffic, as without any `attend`; rechecks do not.
            resolved: (ids) => {
              for (const id of ids) this.knownToViewer(id);
            },
            visible: (events) => events.filter(this.visibility(events)),
            restored: (events) => this.unread.accept(events),
            verifyStored: transport.verifyStored?.bind(transport),
            demand: (channelId) => this.demandChannel(channelId),
            rosterChanged: (strong) => {
              if (this.channels.roster().state === "verified")
                this.rosterReadAt = Date.now();
              this.settleHintConfirmations(strong);
              this.publishLive();
            },
          }
        : null,
      profiles,
      {
        ...options,
        profiling,
        clock,
        notifyListener: this.notify.bind(this),
        ...(localViews ? { local: localViews } : {}),
      },
    );
  }

  /** Builds `repositories`; the constructor calls it in its original place. */
  protected createRepositories() {
    const { lifetime, requests } = this;
    return repoDestinations(async (filters, signal) => {
      const bound = AbortSignal.any([signal, lifetime.signal]);
      bound.throwIfAborted();
      const events = await this.finiteRead(
        filters,
        { signal: bound },
        (signal) => requests.reader.read(filters, { signal }),
      );
      bound.throwIfAborted();
      // NIP-34/NIP-MP metadata is global; channel tags are associations, not ACLs.
      return events;
    });
  }

  /** Builds `lifecycle`; the constructor calls it in its original place. */
  protected createLifecycle() {
    const { transport, options, requests, channels } = this;
    return createChannelLifecycle({
      reader: transport && !options.cachedOnly ? requests.reader : undefined,
      writer: transport?.channelLifecycle,
      viewer: transport?.viewer ?? "",
      relayAuthor: transport?.relayAuthor ?? "",
      canAccess: (id) => !this.closed && channels.canParticipate(id),
      acceptDiscovery: (events) => channels.acceptDiscovery(events),
      removed: (id) => {
        channels.denyChannel(id, new Error("Channel is no longer available"));
        this.dropStrandedSends();
      },
      deleted: this.forgetDeletedFiling.bind(this),
    });
  }

  /** Builds `memberAdministration`; the constructor calls it in its original place. */
  protected createMemberAdministration() {
    const { transport, options, requests, channels } = this;
    return createMemberAdministration({
      reader: transport && !options.cachedOnly ? requests.reader : undefined,
      writer: transport?.memberAdministration,
      viewer: transport?.viewer ?? "",
      relayAuthor: transport?.relayAuthor ?? "",
      canAccess: (id) =>
        !this.closed &&
        !this.revoking &&
        !this.cacheClearing &&
        this.canReadRemote(id),
      acceptDiscovery: (events) => channels.acceptDiscovery(events),
    });
  }

  /** Builds `workflows`; the constructor calls it in its original place. */
  protected createWorkflows() {
    const { profiles, transport, writes, localViews, channels } = this;
    return createWorkflows({
      profiles: profiles.queries,
      reader: transport
        ? {
            read: (filters, settings) =>
              this.finiteRead(filters, settings, (signal) =>
                this.readVerified(filters, { ...settings, signal }),
              ),
          }
        : undefined,
      viewer: transport?.viewer ?? "",
      outbox: writes?.outbox,
      local: localViews,
      host: transport?.workflows,
      relayHttpUrl: transport?.relayHttpUrl,
      canAccess: (channelId) => channels.canParticipate(channelId),
      notify: this.notify.bind(this),
    });
  }
}
