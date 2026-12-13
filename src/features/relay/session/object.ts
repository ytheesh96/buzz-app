import type { GitRead } from "../../repos/git";
import type { Priority, ReadOptions, RelayReader } from "../reader";
import { createAgentControl } from "../../agents/agent-control";
import { createDirectMessages } from "../direct-messages";
import type { ProfileSearchOptions } from "../profile-search";
import { validTypingTemplate } from "../typing-protocol";
import type { SnapshotRead } from "../../agents/agent-config-artifacts";
import type { IncomingListener, LiveListener } from "../incoming";
import {
  UploadError,
  type UploadedAttachment,
  type UploadProgress,
} from "../attachments";
import { PRODUCT_FEEDBACK_KIND } from "../product-feedback";
import type { ReadFilter, RelayEvent, EventData } from "../events";
import { usesTargetVisibility } from "../event-access";
import { ReadError, readErrorKind } from "../errors";
import { communityGifs } from "../gifs";
import { createMessages } from "../messages";
import { createThreadView, resumeAfter } from "../threads";
import {
  ARTIFACT_REVISION_KIND,
  ARTIFACT_SYNC_MAX_VIEWS,
  type ArtifactSyncView,
  createArtifactSyncView,
} from "../artifact-sync";
import {
  retainEvents,
  matchesEvent,
  projectEvents,
  type VisibleEvent,
} from "../projection";
import type { EventViewSnapshot } from "./types";
import { RelaySessionCreation } from "./creation";

/** The session object `createRelaySession` returns as `session`. */
export abstract class RelaySessionObject extends RelaySessionCreation {
  protected ownsMessages(messages: object): boolean {
    return messages === this.session.messages;
  }

  /** Builds `session`; the constructor calls it in its original place. */
  protected createSession() {
    const {
      lifetime,
      transport,
      readArtifactSummaries,
      memberAdditions,
      presence,
      readScope,
      writes,
      ownerMentionStore,
      channels,
      foregroundHolds,
      incomingListeners,
      attendChecked,
      ATTEND_RETRY_MS,
      attended,
      controlListeners,
      learnedForAgents,
      replayListeners,
      liveEventListeners,
      typing,
      writer,
      channelCreation,
      channelKit,
      channelWrites,
      verified,
      requests,
      nameSearch,
      searchProfiles,
      profiles,
      identityNames,
      unread,
      sidebarPreferences,
      mainAgent,
      reminders,
      scheduledSends,
      live,
      recovery,
      profiling,
      uploadAttachment,
      recent,
      emoji,
      views,
      resumes,
      localViews,
      clock,
      storeNow,
      storeCachedOnly,
      threads,
      threadChannels,
      observations,
      channelQueries,
      statuses,
      agentLibrary,
      agentChoices,
      inboxFeed,
      workflows,
      repositories,
      lifecycle,
      details,
      memberAdministration,
      activity,
      memories,
      archives,
      artifactSyncs,
      followed,
      followRevocations,
      observedRechecks,
      refreshers,
    } = this;
    const store = this;
    return Object.freeze({
      lifetimeSignal: lifetime.signal,
      artifactIncremental: transport?.artifactIncremental,
      artifactSummaries: readArtifactSummaries
        ? ((async (filter, signal, priority) => {
            const epoch = this.accessEpoch;
            const active = AbortSignal.any([signal, lifetime.signal]);
            active.throwIfAborted();
            const rows = await readArtifactSummaries(filter, active, priority);
            active.throwIfAborted();
            if (this.closed || epoch !== this.accessEpoch)
              throw new DOMException(
                "Stale artifact summary read",
                "AbortError",
              );
            return rows;
          }) satisfies import("../artifact-summaries").ArtifactSummaryReader)
        : undefined,
      supportsMigrationWrites: true as const,
      memberAdditions,
      presence,
      viewer: transport?.viewer,
      relayAuthor: transport?.relayAuthor,
      /** NIP-AP config artifacts: the relay's own verified answer, never merged
       * with live or local outgoing events or fed to any projection, and a
       * kind-45010 writer when the host has one. Each read starts fresh. */
      snapshotRead: transport
        ? (((filters, { signal, priority }) =>
            this.relayRead(filters, {
              ...(signal ? { signal } : {}),
              ...(priority ? { priority } : {}),
              fresh: true,
            })) satisfies SnapshotRead)
        : undefined,
      configArtifactWriter: transport?.configArtifacts,
      workflowAuthority: transport?.archiveAuthority,
      authorizeAgentLog: transport?.authorizeAgentLog,
      authorizeGit: transport?.authorizeGit,
      scope: readScope,
      gifs: transport ? communityGifs(readScope) : undefined,
      ownerMentions:
        writes &&
        ownerMentionStore?.bind(
          writes.outbox,
          this.canReadOwnerMentions.bind(this),
          lifetime.signal,
          channels.queries.subscribeList,
          this.ownsMessages.bind(this),
        ),
      /** Holds a conversation, or every conversation without `channelId`, in
       * the foreground: its live evidence reaches subscribers at once, as for a
       * shown conversation. For work that acts on what it hears (queued sends)
       * and pages that show every conversation (Inbox). Returns the release. */
      foreground(channelId = "*") {
        foregroundHolds.set(
          channelId,
          (foregroundHolds.get(channelId) ?? 0) + 1,
        );
        let held = true;
        return () => {
          if (!held) return;
          held = false;
          const holds = (foregroundHolds.get(channelId) ?? 1) - 1;
          if (holds) foregroundHolds.set(channelId, holds);
          else foregroundHolds.delete(channelId);
        };
      },
      /** Verified new live-route messages, after reconciliation. Never history or local intent. */
      subscribeIncoming(listener: IncomingListener) {
        if (store.closed) return () => {};
        incomingListeners.add(listener);
        return () => {
          incomingListeners.delete(listener);
        };
      },
      /** Keeps `channelIds` in the live routes while attended, for agents'
       * watches: a readable public channel the viewer has not joined too, whose
       * metadata is read first when unknown. It is not joined, listed or counted
       * unread, as an opened preview is not. Its events reach `subscribeLive`.
       * The live owner admits it after joined and opened channels; past its
       * capacity, it gets finite reads only. */
      attend(channelIds: readonly string[]): () => void {
        if (store.closed) return () => {};
        const ids = [
          ...new Set(
            channelIds.filter((id) => /^[a-zA-Z0-9_-]{1,128}$/.test(id)),
          ),
        ];
        // Unread or refused before, it is read again, and soon; one read in
        // flight now answers for it.
        for (const id of ids) attendChecked.delete(id);
        store.attendDelay = ATTEND_RETRY_MS;
        attended.add(ids);
        store.updateInterests();
        return () => {
          if (attended.delete(ids)) store.updateInterests();
        };
      },
      /** Listens, live only, for NIP-AO control frames sent to `agents`, the
       * agents whose turns this copy of the app runs here, and hands each to
       * `listener` as it arrives, still encrypted to its agent. A relay that
       * does not let the owner listen for them sends none. */
      controlAgents(
        agents: readonly string[],
        listener: (event: RelayEvent) => void,
      ): () => void {
        if (store.closed) return () => {};
        const entry = Object.freeze({ agents: new Set(agents), listener });
        controlListeners.add(entry);
        store.listenForControl();
        return () => {
          if (controlListeners.delete(entry)) store.listenForControl();
        };
      },
      /** Whether the session does not know `channelId`: a read of the channel
       * returns none of its events. True of a channel not attended yet, so a
       * read that runs before its `attend` waits for it as well, and of one
       * whose metadata read found nothing the viewer may read, until a later
       * read finds it. */
      attendPending(channelId: string): boolean {
        const channel = channels.queries.get?.(channelId);
        return !channel || !!channel.pending;
      },
      /** Whether an event of `channelId` reaches agents as it would with no
       * `attend` and no `resolveChannels` read: not from a channel the session
       * knows only from agents' lookups, nor, heard `live`, one the live routes
       * carry only because it is attended. */
      unattended(channelId: string, live: boolean): boolean {
        if (store.viewerLive.has(channelId)) return true;
        if (learnedForAgents.has(channelId)) return false;
        return !live || ![...attended].some((ids) => ids.includes(channelId));
      },
      /** Verified, access-filtered live-phase events of any kind, after reconciliation.
       * Never finite reads or local intent, except the viewer's own messages in
       * a Solo chat this device is starting: those arrive here before the relay
       * has them, and their echo follows (see `hearStarting`). Replay only with
       * `replay`: the
       * recent history each subscription sends again before it goes live, as after
       * a reconnect, marked `replay` on its batch. Includes the viewer's own echoes.
       * Overlapping routes and replays can deliver one event more than once;
       * listeners dedupe by id. */
      subscribeLive(listener: LiveListener, options?: { replay?: boolean }) {
        if (store.closed) return () => {};
        const listeners = options?.replay
          ? replayListeners
          : liveEventListeners;
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      typing: {
        ...typing.capability,
        async send(
          channelId: string,
          threadRootId: string | undefined,
          signal: AbortSignal,
        ) {
          const available = () =>
            !store.closed &&
            !signal.aborted &&
            store.liveSnapshot.status === "connected" &&
            channels.canWrite(channelId) &&
            channels.queries
              .list()
              .channels.some(
                (channel) =>
                  channel.id === channelId &&
                  !channel.readOnly &&
                  !channel.archived &&
                  !channel.cached,
              );
          const publish =
            store.traffic?.publishTyping ?? store.traffic?.publish;
          if (!writer || !publish || !available()) return;
          const template = {
            kind: 20002,
            content: "",
            created_at: Math.floor(Date.now() / 1000),
            tags: [
              ["h", channelId],
              ...(threadRootId !== undefined
                ? [["e", threadRootId, "", "reply"]]
                : []),
            ],
          };
          if (!validTypingTemplate(template)) return;
          const epoch = store.accessEpoch,
            generation = store.liveGeneration;
          // A pulse waiting for signing or socket admission quickly becomes stale.
          const bounded = AbortSignal.any([
            signal,
            lifetime.signal,
            AbortSignal.timeout(1_000),
          ]);
          const event = await writer.sign(template, bounded);
          if (
            bounded.aborted ||
            !available() ||
            epoch !== store.accessEpoch ||
            generation !== store.liveGeneration
          )
            return;
          if (
            !validTypingTemplate(event) ||
            event.pubkey !== transport?.viewer ||
            event.created_at !== template.created_at ||
            JSON.stringify(event.tags) !== JSON.stringify(template.tags)
          )
            return;
          await publish(event, bounded);
        },
      },
      /** Says the viewer's `agents` are online or offline, on the live socket:
       * ephemeral, so nothing is queued or retried. The relay keeps only the
       * agents the viewer owns. False when this session can never send it. */
      async publishAgentPresence(
        status: "online" | "offline",
        agents: readonly string[],
        signal: AbortSignal,
      ) {
        if (!writer || !store.traffic?.publish) return false;
        if (store.closed)
          throw new Error("Agent presence needs a live connection");
        const event = await writer.sign(
          {
            kind: 20003,
            content: status,
            tags: agents.map((agent) => ["p", agent]),
            created_at: Math.floor(Date.now() / 1000),
          },
          signal,
        );
        await store.traffic.publish(event, signal);
        return true;
      },
      channelCreation,
      channelKit: channelKit.capability,
      canvas: channelKit.canvas,
      channelWrites,
      directMessages: createDirectMessages(
        transport,
        verified,
        channels.queries,
        writes?.outbox,
        writes?.local,
        lifetime.signal,
        {
          read: (filters, settings) =>
            this.directoryRead(settings, () =>
              requests.reader.read(filters, settings),
            ),
          ...(nameSearch
            ? {
                searchProfiles: (query, limit, page, settings) =>
                  this.directoryRead(settings, () =>
                    nameSearch(query, limit, page, settings),
                  ),
              }
            : {}),
        },
        searchProfiles,
        () => profiles.queries.verifiedAuthority?.(),
        profiles.queries,
        identityNames,
      ),
      unread: unread.capability,
      sidebarPreferences: sidebarPreferences.queries,
      /** The account's saved main agent, shared by every install. */
      mainAgent,
      reminders: reminders?.capability,
      scheduledSends,
      live,
      /** Wake, network and focus hint that the live socket, which may still look
       * open, could have died unseen: it must answer a probe or be replaced. */
      checkLive(network = false) {
        store.traffic?.check?.(network);
      },
      /** The one automatic retry owner for background reads. Undefined offline. */
      recovery,
      profiling,
      attachments:
        uploadAttachment && writes?.outbox.supports(9)
          ? Object.freeze({
              async upload(
                file: File,
                channelId: string,
                signal: AbortSignal,
                progress?: UploadProgress,
              ) {
                const combined = AbortSignal.any([
                  signal,
                  lifetime.signal,
                  store.uploadLifetime.signal,
                ]);
                combined.throwIfAborted();
                if (!channelId || store.closed || !channels.canWrite(channelId))
                  throw new UploadError("denied");
                const result = await uploadAttachment(file, combined, progress);
                combined.throwIfAborted();
                if (!channels.canWrite(channelId))
                  throw new UploadError("denied");
                return result;
              },
              // A chat being started has no channel to check yet. Media access is
              // community-wide, not channel-scoped; its first send stays guarded.
              ...(writes.outbox.supports(9007)
                ? {
                    async uploadForNewChat(
                      file: File,
                      signal: AbortSignal,
                      progress?: UploadProgress,
                    ) {
                      const combined = AbortSignal.any([
                        signal,
                        lifetime.signal,
                        store.uploadLifetime.signal,
                      ]);
                      combined.throwIfAborted();
                      if (store.closed) throw new UploadError("denied");
                      const result = await uploadAttachment(
                        file,
                        combined,
                        progress,
                      );
                      combined.throwIfAborted();
                      if (store.closed) throw new UploadError("denied");
                      return result;
                    },
                  }
                : {}),
            })
          : undefined,
      // Feedback text is private to the operator inbox; uploaded files retain
      // ordinary community-media access, matching Desktop's attachment path.
      feedbackUpload:
        uploadAttachment &&
        writes?.outbox.supports(PRODUCT_FEEDBACK_KIND) &&
        transport?.scope
          ? Object.freeze({
              origin: transport.scope,
              async upload(
                file: File,
                signal: AbortSignal,
              ): Promise<UploadedAttachment> {
                const combined = AbortSignal.any([signal, lifetime.signal]);
                combined.throwIfAborted();
                if (store.closed) throw new UploadError("denied");
                const result = await uploadAttachment(file, combined);
                combined.throwIfAborted();
                if (store.closed) throw new UploadError("denied");
                return result;
              },
            })
          : undefined,
      messages: Object.freeze({
        ...createMessages(
          writes?.outbox,
          transport?.viewer,
          (id) => {
            const outgoing = this.local().find((item) => item.event.id === id);
            // The optimistic projection is unsigned even after publication. Use
            // its admitted signed record when an operation needs source evidence.
            return (
              outgoing?.signed ??
              recent.peek(id)?.event ??
              this.retainedEvent(id) ??
              outgoing?.event
            );
          },
          emoji.tags,
          this.validateMentions.bind(this),
          (id, owner) =>
            !this.closed &&
            (channels.canWrite(id) ||
              // editOwnedAgent and messages.remove supply owner evidence;
              // validateChannelWrite rechecks it before signing and publication.
              (!!owner && channels.canParticipate(id))),
          transport?.scope,
          writer && (!writer.kinds || writer.kinds.includes(1984))
            ? async (template) => {
                if (this.closed) throw new Error("Relay session closed");
                const signal = AbortSignal.any([
                  lifetime.signal,
                  AbortSignal.timeout(10_000),
                ]);
                // Race each step so the deadline holds even if the writer ignores `signal`.
                const aborted = new Promise<never>((_, reject) => {
                  const fail = () => reject(signal.reason);
                  if (signal.aborted) fail();
                  else signal.addEventListener("abort", fail, { once: true });
                });
                const signed = await Promise.race([
                  writer.sign(template, signal),
                  aborted,
                ]);
                signal.throwIfAborted();
                await Promise.race([writer.publish(signed, signal), aborted]);
              }
            : undefined,
          transport?.archiveAuthority,
          profiles.queries,
          this.dmPartners.bind(this),
          (id) => [
            ...new Map(
              [
                ...this.local().map((item) => item.event),
                ...recent.entries().map(([, item]) => item.event),
                ...this.retainedThreadEvents(),
                ...this.retainedChannelEvents(),
              ]
                .filter((event) =>
                  event.tags.some(
                    ([name, value]) => name === "buzz:copy-of" && value === id,
                  ),
                )
                .map((event) => [event.id, event]),
            ).values(),
          ],
          this.invocationScope.bind(this),
        ),
        /** UI eligibility only; signing/publication recheck the same role proof. */
        canRetry(event: Pick<EventData, "kind" | "tags">) {
          const id = event.tags.find(([key]) => key === "h")?.[1];
          const channel = channels.queries
            .list()
            .channels.find((item) => item.id === id);
          if (
            store.closed ||
            !channel ||
            channel.archived ||
            channel.cached ||
            !channels.canParticipate(channel.id)
          )
            return false;
          try {
            store.validateChannelWrite(event);
            return true;
          } catch {
            return false;
          }
        },
      }),
      /** An owned bounded thread reader. Dispose on close; the session retains access/lifetime authority. */
      thread(
        channelId: string,
        messageId: string,
        options?: {
          exact?: boolean;
          /** See createThreadView's `openedRoot`. */
          openedRoot?: string | undefined;
          priority?: Priority;
          subthread?: boolean;
          /** A person reads this view: see createThreadView's `recover`. */
          reading?: boolean;
        },
      ) {
        if (store.closed || views.size >= 64)
          throw new Error("Relay view capacity unavailable");
        if (!/^[0-9a-f]{64}$/.test(messageId))
          throw new Error("Thread needs a valid message ID");
        // Exact selection is available to an existing ordinary thread too; its
        // raw evidence keeps the same access, cap and atomic-admission checks.
        const targetReader: RelayReader = {
          async read(filters, settings) {
            if (!store.canReadRemote(channelId))
              throw new ReadError(
                "unavailable",
                "Reconnect to refresh conversation access.",
              );
            const epoch = store.accessEpoch;
            let events: readonly RelayEvent[];
            try {
              events = await requests.reader.read(filters, settings);
            } catch (error) {
              if (
                !store.closed &&
                epoch === store.accessEpoch &&
                readErrorKind(error) === "denied"
              )
                channels.denyChannel(channelId, error);
              throw error;
            }
            if (
              store.closed ||
              epoch !== store.accessEpoch ||
              !store.canReadRemote(channelId)
            )
              throw new DOMException("Stale thread target", "AbortError");
            settings?.signal?.throwIfAborted();
            // A capped raw target/overlay read cannot establish a safe fold.
            if (
              !filters.some((filter) => filter.depth_limit) &&
              events.length >= 500
            )
              throw new Error("Selected message exceeded its evidence limit");
            // The thread owner admits the complete target fold atomically.
            return events.filter(
              (event) => event.kind !== PRODUCT_FEEDBACK_KIND,
            );
          },
        };
        const seed =
          recent.peek(messageId)?.event ?? store.retainedEvent(messageId);
        const retained = recent.entries().map(([, item]) => item.event);
        const saved = options?.exact
          ? undefined
          : resumes.get(`${channelId}:${messageId}`);
        const resume = saved && resumeAfter(saved, retained);
        const thread = createThreadView({
          channelId,
          messageId,
          relayAuthor: transport?.relayAuthor ?? "",
          signingAuthority: transport?.archiveAuthority,
          agentOwner: profiles.queries.owner,
          reader: options?.exact ? targetReader : verified,
          targetReader,
          admitTarget: (events) => store.accept(events, false),
          exact: options?.exact ?? false,
          openedRoot: options?.openedRoot,
          subthread: options?.subthread ?? false,
          priority: options?.priority,
          admit: options?.exact
            ? (events) => store.accept(events, false)
            : undefined,
          seed,
          resume,
          local: localViews,
          clock,
          canAccess: () => !store.closed && store.canAccess(channelId),
          canRefresh: () => !store.closed && store.canReadRemote(channelId),
          visible: (events) => events.filter(store.visibility(events)),
          notify: store.notify.bind(store),
          dropped: store.streamDropped,
          now: storeNow,
          recover:
            options?.reading && recovery && !storeCachedOnly
              ? () => store.threadRecovery()
              : undefined,
        });
        threads.add(thread);
        threadChannels.set(channelId, (threadChannels.get(channelId) ?? 0) + 1);
        // Without its root retained, a first open admits none of these; a view
        // shown from a resume must not either, or a reply the relay no longer
        // returns would outlive its refresh.
        if (seed || !resume) thread.receive(retained);
        const receive = (events: readonly RelayEvent[]) => {
          thread.receive(events);
          // Retained thread evidence can change without a snapshot notification.
          store.batchLocal = undefined;
        };
        observations.add(receive);
        const unsubscribe = localViews?.subscribe(thread.localChanged);
        const unsubscribeOwner = profiles.queries.subscribe(
          thread.ownersChanged,
        );
        let disposed = false;
        const dispose = () => {
          // Navigation cancellation and effect cleanup may both dispose.
          if (disposed) return;
          disposed = true;
          // Exact views neither use nor replace an ordinary thread's resume.
          if (!options?.exact) {
            const key = `${channelId}:${messageId}`;
            const resume =
              !store.closed &&
              !store.cacheClearing &&
              store.canAccess(channelId)
                ? thread.resume()
                : undefined;
            if (typeof resume === "object") resumes.set(key, resume);
            else if (!resume) resumes.delete(key);
          }
          thread.view.dispose();
          unsubscribe?.();
          unsubscribeOwner();
          observations.delete(receive);
          threads.delete(thread);
          const open = (threadChannels.get(channelId) ?? 1) - 1;
          if (open) threadChannels.set(channelId, open);
          else threadChannels.delete(channelId);
          views.delete(dispose);
          store.threadRecovery();
        };
        views.set(dispose, thread.purge);
        return { ...thread.view, dispose };
      },
      channels: channelQueries,
      names: identityNames,
      profiles: profiles.queries,
      emoji: emoji.queries,
      statuses: statuses.queries,
      agentLibrary: agentLibrary.queries,
      agentChoices,
      inboxFeed,
      workflows: workflows.capability,
      repositories,
      projectGit: transport?.projectGit
        ? {
            async read(input: GitRead, signal: AbortSignal) {
              const bound = AbortSignal.any([signal, lifetime.signal]);
              bound.throwIfAborted();
              const host = transport.projectGit;
              if (!host) throw new Error("Repository reads unavailable");
              const result = await host.read(input, bound);
              bound.throwIfAborted();
              return result;
            },
          }
        : undefined,
      channelLifecycle: lifecycle.capability,
      channelDetails: details.capability,
      memberAdministration: memberAdministration.capability,
      agentActivity: activity.queries,
      /** Asks one of the viewer's agents on another device to stop a turn;
       * only where the host signs control frames and the live socket sends. */
      agentControl:
        transport?.signAgentControl && transport.agentActivity
          ? createAgentControl({
              sign: transport.signAgentControl,
              publish(event, signal) {
                if (!store.traffic?.publish)
                  return Promise.reject(
                    new Error("Agent control needs a live connection"),
                  );
                return store.traffic.publish(event, signal, {
                  observing: true,
                });
              },
              activity: {
                activate: activity.queries.activate,
                listening: () =>
                  activity.queries.snapshot().status === "listening",
                subscribe: (listener) => activity.queries.subscribe(listener),
                controlResults: activity.queries.controlResults,
              },
            })
          : undefined,
      agentMemories: memories.capability,
      archives: archives.queries,
      media: (url: string, size?: "small", channel?: string | null) =>
        transport?.media(url, size, channel),
      /** A plugin may request writes from this same interface when the host supports them. */
      outbox: writes?.outbox,
      /** People by profile name only; see `createProfileSearch`. */
      searchProfiles: (query: string, settings: ProfileSearchOptions) =>
        this.finiteRead(undefined, settings, (signal) =>
          searchProfiles(query, { ...settings, signal }),
        ),
      /** A fresh verified remote page under the normal access guards, without
       * merging live observations or local outbox intent into paging evidence. */
      async readRemote(filters: readonly ReadFilter[], settings?: ReadOptions) {
        const epoch = store.accessEpoch;
        const signal = settings?.signal
          ? AbortSignal.any([settings.signal, lifetime.signal])
          : lifetime.signal;
        signal.throwIfAborted();
        const result = await store.finiteRead(
          filters,
          { ...settings, signal },
          (signal) =>
            store.readVerified(filters, { ...settings, signal, fresh: true }),
        );
        signal.throwIfAborted();
        // Applying discovery can revoke access itself. As with read(), let
        // authority-only reads finish; mixed/content reads must remain fenced.
        const discoveryOnly =
          filters.length > 0 &&
          filters.every(
            (filter) =>
              !!filter.kinds?.length &&
              filter.kinds.every((kind) => [39000, 39002].includes(kind)),
          );
        if (store.closed || (epoch !== store.accessEpoch && !discoveryOnly))
          throw new DOMException("Stale relay read", "AbortError");
        return result;
      },
      async read(filters: readonly ReadFilter[], settings?: ReadOptions) {
        return (await store.session.readPage(filters, settings)).events;
      },
      /** Transport-page count precedes visibility filtering and local/live projection. */
      async readPage(
        filters: readonly ReadFilter[],
        settings?: ReadOptions,
      ): Promise<{ events: readonly VisibleEvent[]; relayCount: number }> {
        const began = store.revision;
        const epoch = store.accessEpoch;
        const cleared = store.cacheClearEpoch;
        const { events: result, relayCount } = await store.finiteRead(
          filters,
          settings,
          (signal) =>
            store.readVerified(
              filters,
              { ...settings, signal },
              true,
              undefined,
              {
                withRelayCount: true,
              },
            ),
        );
        // Applying discovery can itself revoke access. Let that authority-only
        // read, or a profile read, finish under current visibility;
        // content/search completions must still be fenced, including mixed
        // discovery + content requests.
        const discoveryOnly =
          filters.length > 0 &&
          filters.every(
            (filter) =>
              !!filter.kinds?.length &&
              filter.kinds.every((kind) => [39000, 39002].includes(kind)),
          );
        if (
          store.closed ||
          (epoch !== store.accessEpoch &&
            !discoveryOnly &&
            !store.profileReadSurvives(filters, cleared))
        )
          throw new DOMException("Stale relay read", "AbortError");
        const merged = new Map(result.map((event) => [event.id, event]));
        for (const [id, observation] of recent.entries()) {
          if (
            observation.revision > began &&
            filters.some((filter) => matchesEvent(observation.event, filter))
          )
            merged.set(id, observation.event);
        }
        const events = [...merged.values()];
        return {
          events: projectEvents(
            events.filter(store.visibility(events)),
            store.local(),
            filters,
          ),
          relayCount,
        };
      },
      /** Whether read() search filters may ask for `search_sort: "newest"`. */
      searchSort: transport?.searchSort === true,
      /** Whether read() search filters may ask for `search_from: "people" | "agents"`. */
      searchFrom: transport?.searchFrom === true,
      /** The relay advertises NIP-AR sync: `artifacts.sync` can give a complete
       * set. */
      artifactSync: transport?.artifactSync === true,
      /** NIP-AR sync: an exact, kept-current set of current artifacts for a
       * filter that names its channels with `#h`. Status `unsupported` means
       * this relay has no sync; use read() with `artifact: "current"` instead.
       * Dispose with the plugin's scope. */
      artifacts: {
        sync(filter: unknown): ArtifactSyncView {
          if (store.closed || artifactSyncs.size >= ARTIFACT_SYNC_MAX_VIEWS)
            throw new Error("Artifact sync capacity unavailable");
          const view = createArtifactSyncView(
            filter,
            transport?.artifactSync && transport.subscribe
              ? (input, sink) => {
                  // Live traffic can start after the plugin asks; retry until it does.
                  if (store.traffic?.syncArtifacts)
                    return store.traffic.syncArtifacts(input, sink);
                  queueMicrotask(() =>
                    sink.closed(
                      store.closed
                        ? "unsupported: relay session disposed"
                        : "disconnected: live connection not started",
                    ),
                  );
                  return () => {};
                }
              : undefined,
            Math.random,
            store.notifyNow.bind(store),
          );
          artifactSyncs.add(view);
          return {
            snapshot: view.snapshot,
            subscribe: view.subscribe,
            dispose() {
              artifactSyncs.delete(view);
              view.dispose();
            },
          };
        },
        /** Where there is no sync: each revision (45010) in `channelIds`, and
         * their relay-signed metadata and roster, which stay in the live routes
         * while followed, system channels too.
         * Replay included, so one saved while a route comes up still arrives.
         * Never a complete set; finite reads own catch-up. `revoked` hears the
         * followed channels an accepted access change took away, including a
         * pending chat that loses access when its start fails. */
        follow(
          channelIds: readonly string[],
          listener: (events: readonly RelayEvent[]) => void,
          revoked?: (channelIds: readonly string[]) => void,
        ): () => void {
          if (store.closed) return () => {};
          const ids = [...new Set(channelIds)];
          const wanted = new Set(ids);
          const live: LiveListener = ({ events }) => {
            const matching = events.filter((event) =>
              // Its relay-signed metadata and roster too: an archive or a
              // removal ends what its config may be used for.
              event.kind === 39000 || event.kind === 39002
                ? event.pubkey === transport?.relayAuthor &&
                  event.tags.some(
                    ([name, value]) => name === "d" && wanted.has(value ?? ""),
                  )
                : event.kind === ARTIFACT_REVISION_KIND &&
                  event.tags.some(
                    ([name, value]) => name === "h" && wanted.has(value ?? ""),
                  ),
            );
            if (matching.length) listener(matching);
          };
          const lost = () => {
            const gone = ids.filter((id) => !store.canAccess(id));
            if (!gone.length) return;
            try {
              revoked?.(gone);
            } catch (error) {
              console.error("Follow revocation listener failed", error);
            }
          };
          followed.add(ids);
          replayListeners.add(live);
          followRevocations.add(lost);
          store.updateInterests();
          return () => {
            followed.delete(ids);
            replayListeners.delete(live);
            followRevocations.delete(lost);
            store.updateInterests();
          };
        },
      },
      /** An owned retained event view, not a replacement query snapshot. Limits bound
       * requests, not retained results. Ranked search/feed filters require read().
       * Subscribe, refresh and dispose with the plugin's scope. A `passive` view
       * only holds what the session receives anyway: connecting doesn't read it. */
      observe(
        input: readonly ReadFilter[],
        options?: Readonly<{ passive?: boolean }>,
      ) {
        if (
          input.some(
            (filter) =>
              filter.search !== undefined || filter.feed_types !== undefined,
          )
        )
          throw new Error(
            "Observed views do not support ranked search/feed filters; use session.read() instead",
          );
        if (store.closed || views.size >= 64)
          throw new Error("Relay view capacity unavailable");
        const filters: readonly ReadFilter[] = JSON.parse(
          JSON.stringify(input),
        );
        let remote: readonly RelayEvent[] = retainEvents(
          recent.entries().flatMap(([, { event }]) => {
            return filters.some((filter) => matchesEvent(event, filter))
              ? [event]
              : [];
          }),
        );
        remote = remote.filter(store.visibility(remote));
        let remoteUsesTargets = remote.some(({ kind }) =>
          usesTargetVisibility(kind),
        );
        /** The local writes the snapshot was projected from. */
        let projected = store.local();
        let snapshot: EventViewSnapshot = Object.freeze({
          status: "idle",
          events: projectEvents(remote, projected, filters),
        });
        let controller: AbortController | undefined;
        let disposed = false;
        const listeners = new Set<() => void>();
        const update = (
          patch: Partial<EventViewSnapshot> = {},
          nextLocal = store.local(),
        ) => {
          if (disposed) return;
          remote = remote.filter(store.visibility(remote));
          remoteUsesTargets = remote.some(({ kind }) =>
            usesTargetVisibility(kind),
          );
          projected = nextLocal;
          const events = projectEvents(
            remote,
            projected,
            filters,
            snapshot.events,
          );
          const next = { ...snapshot, ...patch, events };
          if (
            next.events === snapshot.events &&
            next.status === snapshot.status &&
            next.error === snapshot.error
          )
            return;
          snapshot = Object.freeze(next);
          for (const listener of listeners) store.notifyNow(listener);
        };
        const receive = (incoming: readonly RelayEvent[]) => {
          const matching = incoming.filter((event) =>
            filters.some((filter) => matchesEvent(event, filter)),
          );
          store.batchLocal ??= store.local();
          const nextLocal = store.batchLocal;
          if (!matching.length) {
            // An unmatched batch can change local eligibility or evict a target
            // that a retained reaction or edit needs. Revocation purges all views.
            if (remoteUsesTargets || nextLocal !== projected)
              update({}, nextLocal);
            return;
          }
          const merged = new Map(remote.map((event) => [event.id, event]));
          for (const event of matching) merged.set(event.id, event);
          // Each owned view retains its own bounded evidence, independently of shared-cache eviction.
          remote = retainEvents([...merged.values()]);
          update({}, nextLocal);
        };
        observations.add(receive);
        observedRechecks.add(update);
        const unsubscribe = writes?.local.subscribe(() => update());
        const dispose = () => {
          disposed = true;
          controller?.abort();
          unsubscribe?.();
          observations.delete(receive);
          observedRechecks.delete(update);
          listeners.clear();
          views.delete(dispose);
          refreshers.delete(view.refresh);
        };
        views.set(dispose, (clear = false) => {
          controller?.abort();
          controller = undefined;
          const visible = store.visibility(remote);
          remote = clear ? [] : remote.filter(visible);
          update({ status: "idle", error: undefined });
        });
        const view = {
          snapshot: () => snapshot,
          subscribe(listener: () => void) {
            listeners.add(listener);
            return () => {
              listeners.delete(listener);
            };
          },
          async refresh() {
            if (disposed || store.closed || controller) return;
            const owned = new AbortController();
            controller = owned;
            update({ status: "loading", error: undefined });
            try {
              const events = await store.finiteRead(
                filters,
                { signal: owned.signal },
                (signal) => verified.read(filters, { signal }),
              );
              if (disposed || owned.signal.aborted) return;
              remote = retainEvents([...events, ...remote]);
              update({ status: "ready" });
            } catch (error) {
              if (!disposed && !owned.signal.aborted)
                update({ status: "error", error: String(error) });
            } finally {
              if (controller === owned) controller = undefined;
            }
          },
          dispose,
        };
        if (!options?.passive) refreshers.add(view.refresh);
        return view;
      },
    });
  }
}
