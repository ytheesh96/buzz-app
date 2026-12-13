import { agentUnavailable } from "../../agents/choices";
import { createChannelKit } from "../../channel-templates/capability";
import type { ReadOptions } from "../reader";
import { createChannelWrites } from "../channel-writes";
import type { ReadFilter } from "../events";
import { readErrorKind } from "../errors";
import { transportPartition } from "../partition";
import { createReminders } from "../reminders";
import { createScheduledSends, deviceScheduledSends } from "../scheduled-sends";
import { RelaySessionMentions } from "./mentions";

/** Channel writes, preferences, the channel kit, reminders, scheduled sends and
 * the main agent. */
export abstract class RelaySessionWrites extends RelaySessionMentions {
  /** Builds `channelWrites`; the constructor calls it in its original place. */
  protected createChannelWrites() {
    const {
      writes,
      channels,
      verified,
      lifetime,
      transport,
      requests,
      agentChoices,
      profiles,
      archives,
    } = this;
    return createChannelWrites(
      writes?.outbox,
      channels.queries,
      verified,
      lifetime.signal,
      writes?.local,
      async (id) => {
        if (!transport) return false;
        // Confirm only this viewer's exact creation receipt. Discovery may be
        // incomplete; this never admits the channel or grants content access.
        const events = await requests.reader.read(
          [
            {
              kinds: [9007],
              ids: [id],
              authors: [transport.viewer],
              limit: 1,
              consistency: "strong",
            },
          ],
          { signal: lifetime.signal, fresh: true },
        );
        return events.some(
          (event) =>
            event.id === id &&
            event.kind === 9007 &&
            event.pubkey === transport.viewer,
        );
      },
      {
        selectable: () =>
          agentChoices.snapshot().selectable.map((agent) => agent.pubkey),
        profiles: profiles.queries,
        viewer: transport?.viewer ?? "",
        archived: (pubkey) =>
          agentUnavailable(
            {
              agentChoices,
              archives: archives.queries,
              viewer: transport?.viewer,
            },
            pubkey,
          ),
      },
      transport?.relayAuthor,
      {
        read: (filters, settings) =>
          this.readVerified(filters, settings, false),
      },
      transport?.channelIdentity === true,
      transport?.memberAdministration,
    );
  }

  /** Builds `preferenceReader`; the constructor calls it in its original place. */
  protected createPreferenceReader() {
    const { verified, lifetime, transport } = this;
    const store = this;
    return {
      async read(filters: readonly ReadFilter[], settings?: ReadOptions) {
        const epoch = store.accessEpoch;
        const cleared = store.cacheClearEpoch;
        try {
          return await verified.read(filters, settings);
        } catch (error) {
          if (
            readErrorKind(error) !== "cancelled" ||
            lifetime.signal.aborted ||
            settings?.signal?.aborted ||
            epoch === store.accessEpoch ||
            cleared !== store.cacheClearEpoch ||
            !filters.every(
              (filter) =>
                filter.kinds?.length === 1 &&
                filter.kinds[0] === 30078 &&
                filter.authors?.length === 1 &&
                filter.authors[0] === transport?.viewer,
            )
          )
            throw error;
          return verified.read(filters, settings);
        }
      },
    };
  }

  /** Builds `channelKit`; the constructor calls it in its original place. */
  protected createChannelKit() {
    const {
      transport,
      preferenceReader,
      writes,
      lifetime,
      channels,
      channelWrites,
    } = this;
    return createChannelKit({
      host: transport?.channelKit,
      reader: preferenceReader,
      outbox: writes?.outbox,
      local: writes?.local,
      ready: writes?.ready,
      viewer: transport?.viewer ?? "",
      community: transport?.scope ?? "",
      signal: lifetime.signal,
      canWrite: (id) => !this.closed && channels.canWrite(id),
      canRead: (id) => !this.closed && channels.canParticipate(id),
      delivered: channelWrites.delivered,
    });
  }

  /** Builds `reminders`; the constructor calls it in its original place. */
  protected createReminders() {
    const { transport, writer, lifetime } = this;
    return transport?.reminders && writer
      ? createReminders({
          viewer: transport.viewer,
          host: transport.reminders,
          query: (filters, signal) => transport.query(filters, signal),
          publish: (event, signal) => writer.publish(event, signal),
          signal: lifetime.signal,
        })
      : undefined;
  }

  /** Builds `scheduledSends`; the constructor calls it in its original place. */
  protected createScheduledSends() {
    const { transport, writer, lifetime } = this;
    return transport?.scheduledSends && writer
      ? createScheduledSends({
          viewer: transport.viewer,
          limits: transport.scheduledSends.limits,
          ...(transport.scheduledSends.readLimits
            ? { readLimits: transport.scheduledSends.readLimits }
            : {}),
          // A scheduled message gets the outbox's pre-sign checks; the relay
          // checks again at release.
          sign: async (template, signal) => {
            if (template.kind === 9) {
              this.validateChannelWrite(template);
              this.validateNewRecipients(template);
              await this.preflightMentions(
                { ...template, id: "", pubkey: transport.viewer },
                signal,
              );
            }
            return writer.sign(template, signal);
          },
          query: (filters, signal) => transport.query(filters, signal),
          follow: (filters, sink) => this.traffic?.followOwn?.(filters, sink),
          publish: (event, signal) => writer.publish(event, signal),
          saved: deviceScheduledSends(transportPartition(transport)),
          signal: lifetime.signal,
        })
      : undefined;
  }

  /** Builds `mainAgent`; the constructor calls it in its original place. */
  protected createMainAgent() {
    const { transport, lifetime } = this;
    return (() => {
      const read = transport?.readMainAgent;
      const write = transport?.writeMainAgent;
      const clear = transport?.clearMainAgent;
      const bounded = (ms: number) =>
        AbortSignal.any([lifetime.signal, AbortSignal.timeout(ms)]);
      // One change at a time, so the last choice is the one confirmed.
      let writes = Promise.resolve();
      const queue = <T>(change: () => Promise<T>) => {
        const next = writes.then(change);
        writes = next.then(
          () => {},
          () => {},
        );
        return next;
      };
      return read && write
        ? Object.freeze({
            read: () => read(bounded(10_000)),
            write: (agent: string | null) =>
              queue(() => write(agent, bounded(20_000))),
            ...(clear
              ? {
                  clear: (expected: string) =>
                    queue(() => clear(expected, bounded(20_000))),
                }
              : {}),
          })
        : undefined;
    })();
  }
}
