// AgentRunners methods: resume. A layer of the class in runner.ts.
import { channelOf } from "./runner-handle";
import { hasEventProof, type RelayEvent } from "../relay/events";
import type { AgentKey } from "./membership";
import {
  interruptedChannels,
  type Interrupted,
  type InterruptedTurns,
  interruptedMentionOf,
  interruptedNative,
} from "./interrupted";
import type { Runner } from "./runner-types";
import { CATCH_UP_RETRY_MS, CATCH_UP_RETRY_BASE_MAX_MS } from "./runner-limits";
import { AgentRunnersCore } from "./runner-core";

export abstract class AgentRunnersResume extends AgentRunnersCore {
  /** Once the owner chose to resume them, gives the agent again the mention
   * turns the app left it working on, when its community is connected: each
   * read again from the relay, as only its id was saved. Each stays saved
   * until its new turn ends, so closing the app again first loses none; one
   * the relay no longer has, or that was given meanwhile, is forgotten. A
   * failed read leaves them for the next try. */
  protected resumeTurns(runner: Runner) {
    const left = this.left[runner.key];
    const agent = this.host.ready(runner.key);
    const community = agent && this.host.community(agent);
    const retry = this.resumeRetries.get(runner.key);
    if (
      !this.resuming.has(runner.key) ||
      !left ||
      !agent ||
      !runner.type ||
      community?.connection.since === undefined ||
      (retry?.connection === community.connection &&
        retry.epoch === community.connection.epoch &&
        retry.at > Date.now())
    )
      return;
    const { [runner.key]: _, ...rest } = this.left;
    this.left = rest;
    const channels = interruptedChannels(left);
    const ids = Object.keys(channels);
    if (!runner.type.resumes) {
      this.host.abandonFollowUps?.(agent, channels);
      return this.unmark(runner.key, ids);
    }
    this.host.resumeFollowUps?.(agent, channels);
    const { signal } = community.controller;
    const { connection } = community;
    const { epoch } = connection;
    // Not read(): it returns the owner's own mentions as unproven outbox copies.
    const read = async () => {
      // Each read failing leaves its turns for the next try; the other still
      // resumes what it finds.
      let retry: readonly string[] = [];
      const owned = await community.session
        .readRemote([{ ids, limit: ids.length }], { signal, fresh: true })
        .catch((error) => {
          if (signal.aborted) throw error;
          console.warn(`Agent ${agent.name} could not resume its turns`, error);
          retry = ids;
          return [] as RelayEvent[];
        });
      const found = new Set(owned.filter(hasEventProof).map(({ id }) => id));
      const hidden = ids.filter((id) => !found.has(id));
      let agents: readonly RelayEvent[] | undefined;
      if (hidden.length)
        try {
          agents = await this.host.readAsAgent?.(
            agent,
            { ids: hidden, limit: hidden.length },
            signal,
          );
        } catch (error) {
          if (signal.aborted) throw error;
          retry = [...new Set([...retry, ...hidden])];
          console.warn(
            `Agent ${agent.name} could not resume its private turns`,
            error,
          );
        }
      const recovered = new Set(
        (agents ?? []).filter(hasEventProof).map(({ id }) => id),
      );
      return {
        events: [...owned, ...(agents ?? [])],
        retry: retry.filter((id) => !recovered.has(id)),
      };
    };
    void read().then(
      ({ events, retry }) => {
        // Turns a failed read left back off until a try finds them all.
        if (!retry.length) this.resumeRetries.delete(runner.key);
        else {
          const delay = Math.min(
            (this.resumeRetries.get(runner.key)?.delay ??
              CATCH_UP_RETRY_MS / 2) * 2,
            CATCH_UP_RETRY_BASE_MAX_MS,
          );
          this.resumeRetries.set(runner.key, {
            delay,
            at: Date.now() + delay + Math.floor((delay * Math.random()) / 4),
            connection,
            epoch,
          });
        }
        if (retry.length)
          this.left = {
            ...this.left,
            [runner.key]: Object.fromEntries(
              retry.map((id) => [id, left[id] ?? ""]),
            ),
          };
        // A turn's own run forgets it when it settles.
        const kept = new Set<string>();
        // Oldest first, as they were sent: a later correction stays last.
        const proven = (events.filter(hasEventProof) as RelayEvent[]).sort(
          (a, b) =>
            a.created_at - b.created_at ||
            (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
        );
        for (const event of proven) {
          const channel = channels[event.id];
          if (channel === undefined) continue;
          if (!this.hasSeen(runner, event.id, channelOf(event)))
            this.markSeen(runner, event.id, channelOf(event));
          const mention = interruptedMentionOf(left[event.id]);
          const queued = this.enqueue(runner, {
            trigger: { type: "mention", event, resumed: true },
            ...(channel ? { channelId: channel } : {}),
            ...(interruptedNative(left[event.id])
              ? { nativePlacement: true }
              : {}),
            ...(mention ? { placed: mention } : {}),
          });
          if (queued) kept.add(event.id);
        }
        const forgotten = Object.fromEntries(
          Object.entries(channels).filter(
            ([id]) => !kept.has(id) && !retry.includes(id),
          ),
        );
        this.host.abandonFollowUps?.(agent, forgotten);
        this.unmark(runner.key, Object.keys(forgotten));
      },
      (error) => {
        this.left = { ...this.left, [runner.key]: left };
        if (!community.controller.signal.aborted)
          console.warn(`Agent ${agent.name} could not resume its turns`, error);
      },
    );
  }
  protected mark(key: AgentKey, id: string, entry: InterruptedTurns[string]) {
    return this.saveTurns(key, {
      ...this.turns,
      [key]: { ...this.turns[key], [id]: entry },
    });
  }
  protected unmark(key: AgentKey, ids: readonly string[]) {
    const { [key]: turns = {}, ...rest } = this.turns;
    const kept = Object.fromEntries(
      Object.entries(turns).filter(([id]) => !ids.includes(id)),
    );
    this.saveTurns(
      key,
      Object.keys(kept).length ? { ...rest, [key]: kept } : rest,
    );
  }
  /** Saves `key`'s turns only: another program may run the others. */
  private saveTurns(key: AgentKey, turns: Interrupted) {
    this.turns = turns;
    const saved = this.host.interrupted.write(key, turns[key] ?? {});
    void saved.catch((error) =>
      console.warn("Agent turns in progress were not saved", error),
    );
    return saved;
  }
}
