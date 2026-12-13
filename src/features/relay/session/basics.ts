import { isWorkflowOperation } from "../../workflows/protocol";
import { createRelayReader, type ReadOptions } from "../reader";
import { createTyping } from "../typing";
import { PRODUCT_FEEDBACK_KIND } from "../product-feedback";
import type { ReadFilter } from "../events";
import { browserOutboxStorage, createOutbox } from "../outbox";
import { transportPartition } from "../partition";
import { createOwnerMentionStore } from "../owner-mentions";
import { retryRead } from "../read-retry";
import { createRelayProfiler } from "../profiling";
import { quietListeners } from "../background-lane";
import { RelaySessionCore } from "./core";

/** Uploads, finite reads and their backoffs, notification batching, and the
 * session's writes (outbox). */
export abstract class RelaySessionBasics extends RelaySessionCore {
  protected cancelUploads() {
    this.uploadLifetime.abort();
    this.uploadLifetime = new AbortController();
  }

  /** Builds `profiling`; the constructor calls it in its original place. */
  protected createProfiling() {
    const { options, transport } = this;
    return options.profiling ?? transport?.profiling ?? createRelayProfiler();
  }

  /** Builds `requests`; the constructor calls it in its original place. */
  protected createRequests() {
    const { transport, profiling } = this;
    return createRelayReader(transport, { profiling });
  }

  protected finiteRead<T>(
    filters: readonly ReadFilter[] | undefined,
    settings: ReadOptions | undefined,
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const { lifetime, transport, options, channels, backoffs } = this;

    const controller = new AbortController();
    const signal = AbortSignal.any([
      lifetime.signal,
      controller.signal,
      ...(settings?.signal ? [settings.signal] : []),
    ]);
    // Offline and cached-membership reads cannot recover by retrying.
    if (
      !transport ||
      options.cachedOnly ||
      filters?.some((filter) =>
        filter["#h"]?.some((id) => channels.queries.get?.(id)?.cached),
      )
    )
      return work(signal);
    return retryRead(async (signal) => {
      backoffs.delete(controller);
      try {
        return await work(signal);
      } catch (error) {
        backoffs.set(controller, filters);
        throw error;
      }
    }, signal).finally(() => backoffs.delete(controller));
  }

  /** Without `retired`, every backoff ends; filterless reads ignore `retired`. */
  protected retireBackoffs(
    retired?: (filters: readonly ReadFilter[]) => boolean,
  ) {
    const { backoffs } = this;

    for (const [controller, filters] of backoffs)
      if (!retired || (filters && retired(filters))) controller.abort();
  }

  /** Builds `quiet`; the constructor calls it in its original place. */
  protected createQuiet() {
    const { lanes } = this;
    return quietListeners(lanes.clock, (listener) => this.notify(listener));
  }

  /** For listeners that act on what they hear (plugin views, artifact syncs):
   * they are told at once even while a background batch folds. */
  protected notifyNow(listener: () => void) {
    const { quiet } = this;
    return quiet.immediately(() => this.notify(listener));
  }

  protected notify(listener: () => void) {
    const { notifications } = this;

    if (this.revoking) notifications.add(listener);
    else if (this.quiet.active()) this.quiet.owe(listener);
    else {
      // A subscriber can open or close retained windows or admit a new batch.
      this.batchLocal = undefined;
      listener();
    }
  }

  /** Builds `typing`; the constructor calls it in its original place. */
  protected createTyping() {
    const { transport, lanes } = this;
    return createTyping(
      transport?.viewer ?? "",
      (id) =>
        !this.closed &&
        this.channels.canParticipate(id) &&
        this.channels.queries
          .list()
          .channels.some((channel) => channel.id === id),
      this.notify.bind(this),
      lanes,
    );
  }

  /** Builds `ownerMentionStore`; the constructor calls it in its original place. */
  protected createOwnerMentionStore() {
    const { transport, writer, options } = this;
    return transport && writer
      ? (options.ownerMentionStore ?? createOwnerMentionStore(transport.viewer))
      : undefined;
  }

  /** Builds `writes`; the constructor calls it in its original place. */
  protected createWrites() {
    const { transport, writer, options, profiling, clock, ownerMentionStore } =
      this;
    const store = this;
    return transport && writer
      ? createOutbox(
          transport.viewer,
          {
            ...writer,
            async sign(template, signal) {
              store.validateChannelWrite(template);
              store.validateMentionEvent(template);
              store.validateNewRecipients(template);
              store.validateCanvasWrite(template);
              store.workflows.validate({
                ...template,
                id: "",
                pubkey: transport.viewer,
              });
              return writer.sign(template, signal);
            },
          },
          options.outboxStorage ??
            browserOutboxStorage(transportPartition(transport)),
          {
            ...(options.deliveryTimeoutMs
              ? { timeoutMs: options.deliveryTimeoutMs }
              : {}),
            profiling,
            clock,
            notifyListener: this.notify.bind(this),
            onAccepted: (event, acknowledged) => {
              // Product feedback is accepted into a private sidecar, not queryable history.
              if (event.kind !== PRODUCT_FEEDBACK_KIND) this.confirm(event);
              // An `unknown` attempt waits for confirm() to read it back.
              if (acknowledged) {
                ownerMentionStore?.confirm(
                  event,
                  this.canConfirmOwnerMentions.bind(this),
                );
                this.acceptOwnActivity(event);
              }
            },
            needsReceipt: isWorkflowOperation,
            onReceipt: (event, message) =>
              this.workflows.receipt(event, message),
            // A chat this device is starting takes its events once the relay
            // has its create; its local agents hear its owner's messages now.
            // The start's own create and member adds never wait.
            holdPublish: (event) => {
              if (event.kind === 9007 || event.kind === 9000) return;
              const id = event.tags.find(([name]) => name === "h")?.[1];
              if (!id) return;
              // Opening agents receive admin before either local wake or publication.
              const opening =
                event.kind === 9
                  ? this.channelWrites.prepareOpening(id)
                  : undefined;
              if (opening) return opening;
              const ready = this.channelWrites.starting(id);
              if (ready && event.kind === 9) this.hearStarting(event, id);
              return ready;
            },
            preparePublish: async (event, signal) => {
              this.validateChannelWrite(event);
              this.workflows.validate(event);
              if (event.kind === 40100) {
                const id = event.tags.find((t) => t[0] === "h")?.[1];
                if (!id) throw new Error("Canvas has no channel");
                await this.channelWrites.refreshMembership(id, signal);
                signal.throwIfAborted();
                this.validateCanvasWrite(event);
              }
              const checkMentions = await this.prepareMentionPublication(
                event,
                signal,
              );
              return () => {
                this.validateChannelWrite(event);
                this.workflows.validate(event);
                this.validateCanvasWrite(event);
                checkMentions?.();
              };
            },
          },
        )
      : undefined;
  }
}
