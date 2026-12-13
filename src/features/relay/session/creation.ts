import { createMemberAdditions } from "../../channel-members/operations";
import {
  addChannelMember,
  addChannelMembersAtOnce,
} from "../../channel-members/members";
import { channelTemplates } from "../../channel-templates/local";
import type { ChannelCreationNames } from "../../channel-templates/named";
import {
  setupWork,
  type ChannelCreationInput,
} from "../../channel-templates/setup";
import { canonicalDetailsName } from "../channel-details-protocol";
import { channelIdentityUnsupported } from "../channel-labels";
import {
  createRecovery,
  loadState,
  type RecoverySource,
  type RecoveryStatus,
} from "../recovery";
import { freezeArray } from "../../../shared/freeze-array.ts";
import { RelaySessionSetup } from "./setup";

/** Channel creation, member additions and recovery. */
export abstract class RelaySessionCreation extends RelaySessionSetup {
  /** Builds `channelCreation`; the constructor calls it in its original place. */
  protected createChannelCreation() {
    const {
      channelWrites,
      channelSetup,
      setupListeners,
      transport,
      writes,
      lifetime,
    } = this;
    const store = this;
    return Object.freeze({
      available: channelWrites.available,
      /** Whether `create` takes `section` and `template`. */
      ...(channelSetup ? { supportsSectionAndTemplate: true as const } : {}),
      /** The owner's channel templates on this device, for choosing one. */
      templates: () => {
        const saved = channelTemplates.snapshot();
        if (this.templateNames.from !== saved)
          this.templateNames = {
            from: saved,
            // biome-ignore lint/plugin: callers share this list, so it stays frozen in production
            value: Object.freeze(
              saved.map(({ id, name }) => Object.freeze({ id, name })),
            ),
          };
        return this.templateNames.value;
      },
      /** Calls `listener` when templates are added, renamed or deleted. */
      subscribeTemplates: channelTemplates.subscribe,
      subscribe: (listener: () => void) => {
        setupListeners.add(listener);
        return () => {
          setupListeners.delete(listener);
        };
      },
      notices: () => this.setupNotices,
      dismissNotice(id: string) {
        store.setupNotices = store.setupNotices.filter(
          (item) => item.id !== id,
        );
        store.notifySetup();
      },
      /** Drops an unconfirmed attempt once its form closes. */
      forget() {
        channelSetup?.forget();
        store.abandon();
      },
      async create(
        input: ChannelCreationInput & ChannelCreationNames,
      ): Promise<string> {
        if (input.section !== undefined || input.template !== undefined)
          return store.createNamed(input);
        input = { ...input, name: canonicalDetailsName(input.name) };
        if (!transport) throw new Error("The community connection changed.");
        // A relay without NIP-CL drops label tags and refuses system channels:
        // refuse before any new write. An identical attempt that was already
        // signed may still be retried below.
        const unsupported =
          (!!input.labels?.length || input.system === true) &&
          !transport.channelIdentity;
        await writes?.ready;
        if (channelSetup) {
          if (unsupported) throw channelIdentityUnsupported();
          const run = channelSetup.run(input, transport.viewer);
          let opened: string | undefined;
          void run.completion.catch((error) => {
            if (!opened || lifetime.signal.aborted) return;
            store.setupNotices = [
              ...store.setupNotices,
              { id: opened, name: input.name, error: String(error) },
            ];
            store.notifySetup();
          });
          opened = await run.admission;
          return opened;
        }
        if (setupWork(input.setup))
          throw new Error("Template setup is unavailable on this host");
        const normalized: ChannelCreationInput = {
          name: input.name,
          visibility: input.visibility,
          ...(input.description?.trim()
            ? { description: input.description.trim() }
            : {}),
          ...(input.ttlSeconds !== undefined
            ? { ttlSeconds: input.ttlSeconds }
            : {}),
          ...(input.labels?.length
            ? { labels: freezeArray([...new Set(input.labels)]) }
            : {}),
          ...(input.system ? { system: true as const } : {}),
          migration: input.migration,
        };
        const signature = JSON.stringify(normalized);
        if (store.unconfirmed?.signature !== signature) {
          store.abandon();
          if (unsupported) throw channelIdentityUnsupported();
          const id = crypto.randomUUID();
          store.unconfirmed = {
            signature,
            id,
            input: Object.freeze(normalized),
            operation: channelWrites.createChannel(
              id,
              normalized.name,
              normalized.visibility,
              normalized.description,
              normalized.ttlSeconds,
              undefined,
              {
                labels: normalized.labels,
                system: normalized.system,
                migration: normalized.migration,
              },
            ),
          };
        }
        const pending = store.unconfirmed;
        try {
          await channelWrites.delivered(
            pending.operation,
            () => !lifetime.signal.aborted,
            false,
            !channelWrites.failed(pending.operation),
          );
          await channelWrites.refresh(
            pending.id,
            { member: transport.viewer, system: pending.input.system },
            false,
          );
          await writes?.outbox.dismiss(pending.operation);
          if (store.unconfirmed === pending) store.unconfirmed = undefined;
          return pending.id;
        } catch (error) {
          if (channelWrites.failed(pending.operation)) {
            await channelWrites.discardFailed(pending.operation);
            if (store.unconfirmed === pending) store.unconfirmed = undefined;
          }
          throw error;
        }
      },
    });
  }

  // A Solo chat admits people under its share rule; agents join by mention.
  protected solo(channelId: string) {
    return (
      (
        this.session.channels
          .list()
          .channels.find((item) => item.id === channelId) ??
        this.session.channels.get?.(channelId)
      )?.channelType === "solo"
    );
  }

  /** Builds `memberAdditions`; the constructor calls it in its original place. */
  protected createMemberAdditions() {
    const { lifetime, writes } = this;
    return createMemberAdditions(
      lifetime.signal,
      async (channelId, pubkey, intent): Promise<void> => {
        await addChannelMember(
          this.session,
          channelId,
          pubkey,
          lifetime.signal,
          intent,
          writes?.local,
          this.solo(channelId),
        );
      },
      writes?.local,
      (channelId, pubkeys, intents) =>
        addChannelMembersAtOnce(
          this.session,
          channelId,
          pubkeys,
          intents,
          lifetime.signal,
          this.solo(channelId),
          writes?.local,
        ),
    );
  }

  protected recoverable(
    subscribe: (listener: () => void) => () => void,
    status: () => RecoveryStatus,
    retry: (background?: boolean) => void,
    reauthorize?: () => void,
  ): RecoverySource {
    return Object.freeze({
      subscribe,
      status,
      retry,
      ...(reauthorize ? { reauthorize } : {}),
    });
  }

  /** Builds `recovery`; the constructor calls it in its original place. */
  protected createRecovery() {
    const {
      transport,
      liveRecovery,
      archives,
      channelKit,
      sidebarPreferences,
      channelActivity,
      threads,
      lifecycle,
    } = this;
    return transport
      ? createRecovery([
          liveRecovery,
          this.recoverable(
            archives.queries.subscribe,
            () => loadState(archives.queries.snapshot()),
            () => {
              const state = archives.queries.snapshot();
              if (
                state.status !== "idle" &&
                state.status !== "unavailable" &&
                Date.now() >= (state.retryAt ?? 0)
              )
                void archives.retry(this.liveSnapshot.status === "connected");
            },
          ),
          this.recoverable(
            channelKit.capability.subscribe,
            () => loadState(channelKit.capability.snapshot()),
            () => void channelKit.capability.refresh(),
            // A ready catalog may be revalidating under the old credentials.
            () => void channelKit.capability.refresh({ after: true }),
          ),
          this.recoverable(
            sidebarPreferences.queries.subscribe,
            () => loadState(sidebarPreferences.queries.snapshot()),
            () => void sidebarPreferences.queries.refresh(),
          ),
          // Recent sorting's activity read.
          this.recoverable(
            channelActivity.subscribe,
            () =>
              loadState({
                status: channelActivity.status(),
                transient: channelActivity.transient() || undefined,
              }),
            () => {
              this.activityRosterKey = undefined;
              this.refreshChannelActivity();
            },
          ),
          // Threads a person reads; see createThreadView's `recover`.
          this.recoverable(
            (listener) => {
              this.threadRecovery = listener;
              return () => {
                this.threadRecovery = () => {};
              };
            },
            () => {
              const states = [...threads].map((thread) => thread.recovery());
              return states.includes("failed")
                ? "failed"
                : states.includes("busy")
                  ? "busy"
                  : "settled";
            },
            (timed) => {
              for (const thread of threads)
                thread.retry(timed, this.liveSnapshot.status === "connected");
            },
            () => {
              for (const thread of threads) thread.reauthorize();
            },
          ),
          // Visibility owns its quiet retries and exhausts without `transient`,
          // so this source only reports `busy`; its retry is not reached.
          this.recoverable(
            lifecycle.capability.subscribe,
            () => loadState(lifecycle.capability.snapshot()),
            () => void lifecycle.capability.refreshVisibility(),
          ),
        ])
      : undefined;
  }
}
