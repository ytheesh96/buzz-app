// AgentsService methods: listing. A layer of the class in service.ts.
import { removeSessionPrompts } from "./session-prompts";
import { removeStandaloneSessions } from "./standalone-sessions";
import { removeAttentionWakes } from "./attention-spend";
import type { Revision } from "./runner";
import { publishAgentRecord } from "./relay-removal";
import { pubkeyOf, type AgentKey } from "./membership";
import {
  recordKey,
  setAttention,
  removeRecord,
  writeRecord,
  withProgress,
  type AgentRecord,
  type TimerProgress,
} from "./store";
import {
  addWritten,
  attentionChanges,
  mirrored,
  publishChanges,
} from "./attention-relay";
import type { Agent } from "./types";
import { freezeArray } from "../../shared/freeze-array.ts";
import {
  runnersOf,
  type Listing,
  type Binding,
  EMPTY,
  originOf,
  recordPicture,
  wssOf,
  WRITTEN_MS,
  ownRecord,
} from "./service-helpers";
import { AgentsServiceCore } from "./service-core";

export abstract class AgentsServiceListing extends AgentsServiceCore {
  /** Lists each agent here in the community whose record is missing or shows
   * another name, picture or type. Waits for the first read, so it never
   * replaces a record it has not seen. */
  protected list(origin: string, binding: Binding) {
    if (!this.listings.has(origin)) return;
    for (const identity of this.identities) {
      if (
        identity.deleted ||
        identity.deleting ||
        identity.owner !== binding.viewer ||
        originOf(identity.relay) !== origin ||
        this.listing.has(identity.key)
      )
        continue;
      const picture = recordPicture(identity.picture);
      const row = this.rowOf(origin, identity.pubkey);
      if (
        row?.name === identity.name &&
        row.picture === picture &&
        row.runtime === identity.type
      )
        continue;
      const { key, pubkey } = identity;
      this.listing.add(key);
      this.writeListing(origin, binding, {
        pubkey,
        name: identity.name,
        ...(picture ? { picture } : {}),
        runtime: identity.type,
        prior: row?.prior,
      }).then(
        () => {
          this.listing.delete(key);
          // Lists a rename or new picture made while this write was under way.
          if (this.bound.get(origin)?.binding === binding)
            this.list(origin, binding);
        },
        (error) => {
          this.listing.delete(key);
          if (!binding.controller.signal.aborted)
            console.warn(`Agent ${identity.name} was not listed`, error);
        },
      );
    }
  }
  /** Writes the agent's record and lists it so, without reading it back.
   * Never relists an agent being deleted: its record may already be gone. */
  protected async writeListing(
    origin: string,
    binding: Binding,
    entry: Listing & { runtime: string },
  ) {
    if (this.isDeleting(origin, entry.pubkey)) return;
    const prior = await publishAgentRecord(
      binding.session,
      entry,
      binding.controller.signal,
    );
    if (this.bound.get(origin)?.binding !== binding) return;
    this.setRow(origin, entry.pubkey, Object.freeze({ ...entry, prior }));
    this.update();
  }
  /** Whether its Delete, or its leaving the community at `origin`, started
   * there; in its other communities it is still listed. */
  private isDeleting(origin: string, pubkey: string) {
    return this.identities.some(
      (identity) =>
        identity.pubkey === pubkey &&
        originOf(identity.relay) === origin &&
        identity.deleting,
    );
  }
  protected unlist(origin: string, pubkey: string) {
    this.setRow(origin, pubkey, null);
  }
  /** Replaces or removes the agent's listing, and keeps the change until the
   * community's records are first read. */
  private setRow(origin: string, pubkey: string, row: Listing | null) {
    const listings = this.listings.get(origin);
    if (!listings) {
      const edits = this.edits.get(origin) ?? new Map<string, Listing | null>();
      this.edits.set(origin, edits.set(pubkey, row));
      return;
    }
    const rest = listings.filter((entry) => entry.pubkey !== pubkey);
    if (row || rest.length !== listings.length)
      this.listings.set(origin, freezeArray(row ? [...rest, row] : rest));
  }
  /** The selected community's agents that are not here: hosted ones, set up
   * or not, and ones on the viewer's other devices. */
  protected listedAgents(
    origin: string | undefined,
    here = new Set(this.identities.map((identity) => identity.pubkey)),
  ) {
    const binding = origin ? this.bound.get(origin)?.binding : undefined;
    if (!origin || !binding) return [];
    const listings = this.rowsOf(origin);
    const types = new Map(this.types().map((type) => [type.key, type]));
    const relay = wssOf(binding.origin);
    const shown: Agent[] = [];
    for (const row of listings)
      if (row.runtime && row.name && !here.has(row.pubkey))
        shown.push(
          this.show({
            pubkey: row.pubkey,
            name: row.name,
            ...(row.picture ? { picture: row.picture } : {}),
            type: row.runtime,
            owner: binding.viewer,
            relay,
            place: types.get(row.runtime)?.remote ? "hosted" : "elsewhere",
          }),
        );
    for (const setup of this.unfinished)
      if (
        originOf(setup.relay) === origin &&
        setup.owner === binding.viewer &&
        !here.has(setup.pubkey) &&
        !listings.some((row) => row.runtime && row.pubkey === setup.pubkey)
      )
        shown.push(
          this.show({
            pubkey: setup.pubkey,
            name: setup.name,
            ...(setup.picture ? { picture: setup.picture } : {}),
            type: setup.type,
            owner: setup.owner,
            relay: setup.relay,
            place: "hosted",
            unfinished: true,
          }),
        );
    return shown;
  }
  /** The agent as shown, the same object while nothing about it changed. */
  private show(
    fields: Pick<
      Agent,
      | "pubkey"
      | "name"
      | "picture"
      | "type"
      | "owner"
      | "relay"
      | "place"
      | "unfinished"
      | "protection"
      | "protectionRevision"
    >,
  ): Agent {
    const origin = originOf(fields.relay);
    const scope = origin && this.bound.get(origin)?.binding?.scope;
    const strandedError =
      fields.place === "hosted" && scope
        ? this.stranded.get(scope)?.get(fields.pubkey)
        : undefined;
    const prior = this.shown.get(fields.pubkey);
    if (
      prior &&
      prior.name === fields.name &&
      prior.picture === fields.picture &&
      prior.type === fields.type &&
      prior.owner === fields.owner &&
      prior.relay === fields.relay &&
      prior.place === fields.place &&
      prior.unfinished === fields.unfinished &&
      prior.protectionRevision === fields.protectionRevision &&
      prior.protection === fields.protection &&
      prior.strandedError === strandedError
    )
      return prior;
    const agent: Agent = Object.freeze({
      ...fields,
      ...(strandedError ? { strandedError } : {}),
      // One not run here is keyed by its pubkey alone.
      key: fields.pubkey,
      attention: EMPTY,
      skipped: EMPTY,
      timers: EMPTY,
      attentionEnabled: false,
      config: undefined,
    });
    this.shown.set(fields.pubkey, agent);
    return agent;
  }

  /** Changes one agent's record. This is the only way a record changes:
   * owner settings, the agent's attention tools, timer progress, a provider
   * change and removal all send a change here. One agent's changes run in
   * the order they are sent, each after the one before it is saved or has
   * failed, so each one applies to the newest saved record, never to a copy
   * another change replaces. `apply` gets that record (or undefined) and
   * returns the next one, or null to remove it; it may throw to change
   * nothing. The owner and the agent see a change once it is saved, and the
   * promise settles then. When the save fails, the promise rejects and they
   * keep the saved record, so a form keeps its unsaved changes. `saved`
   * runs as the change is shown, before anyone is told. `writer` signs an
   * attention change of an agent whose attention is on the relay: the change
   * applies to a fresh read of it, and is saved there before here. A
   * `checked` change, an explicit write, reads fresh even when it changes no
   * object, so its checks never pass against an old mirror; run state alone
   * saves here, even offline. */
  protected change(
    key: AgentKey,
    apply: (
      record: AgentRecord | undefined,
    ) => AgentRecord | null | Promise<AgentRecord | null>,
    saved?: (record: AgentRecord | null) => void,
    writer?: "agent" | "owner",
    checked?: boolean,
    revision?: Revision,
  ): Promise<AgentRecord | null> {
    // An unreadable record is removed only at the revision shown when the
    // change was asked for, never at one that replaced it since, even while
    // an earlier change holds the queue (Writing attention).
    const shown = this.relayAttention.get(key)?.relay.current()?.heads;
    this.changing.set(key, (this.changing.get(key) ?? 0) + 1);
    return this.queued(key, async () => {
      try {
        let base = this.records[key];
        const onRelay = !!writer && base?.attentionStorage === "relay";
        const skipped = base?.skipped ?? {};
        /** Reads the set fresh (Writing attention, steps 1 and 2): what it
         * found shows, even when the change then fails. */
        const read = async (from: AgentRecord) => {
          const relay = this.relayWriter(key, writer as "agent" | "owner");
          const set = await relay.attention.read();
          const fresh = mirrored(from, set);
          if (fresh !== from) {
            await this.commit(key, from, fresh);
            this.update();
          }
          return { relay, set, fresh };
        };
        // An explicit write is checked against the fresh set, never the
        // mirror, so it runs once, on that set.
        let early: Awaited<ReturnType<typeof read>> | undefined;
        if (onRelay && checked && base) {
          early = await read(base);
          base = early.fresh;
        }
        let next = await apply(base);
        // Only a change to its objects goes to the relay; run state stays
        // here, so it saves even when the relay can't be reached.
        if (
          onRelay &&
          base &&
          next &&
          (checked || attentionChanges(base, next).length)
        ) {
          let fresh = early;
          if (!fresh) {
            fresh = await read(base);
            if (fresh.fresh !== base) {
              base = fresh.fresh;
              next = await apply(base);
            }
          }
          const { relay, set } = fresh;
          // Only one still there when read: a record deleted elsewhere
          // since is not this change's removal.
          const removed = Object.keys(skipped).filter(
            (slug) =>
              (base?.skipped?.[slug] || base?.attention[slug]) &&
              !next?.skipped?.[slug] &&
              !next?.attention[slug],
          );
          if (removed.some((slug) => set.heads[slug]?.id !== shown?.[slug]?.id))
            throw new Error(
              "This record changed in its community. Review it and try again.",
            );
          // A runtime removal applies only to the revision its run started
          // from. Another head is a new registration, even with the same
          // value: it keeps none of the old one's run state.
          const head = revision && set.heads[revision.slug]?.id;
          if (revision && head !== revision.head) {
            const object = base.attention[revision.slug];
            next =
              object && head && revision.head
                ? setAttention(base, revision.slug, object.value)
                : base;
          }
          const changes = next ? attentionChanges(base, next) : [];
          const replaced = await publishChanges(relay.io, set, changes);
          // Kept with earlier writes: the live view can be behind this read.
          if (replaced.size) {
            const at = Date.now();
            this.attentionWritten.set(
              key,
              addWritten(this.attentionWritten.get(key), replaced, at),
            );
            // With the channel idle no new set comes, so the current one is
            // applied again when the minute ends: a write another member
            // undid meanwhile stops showing and running here.
            const entry = relay.attention;
            setTimeout(() => {
              if (this.relayAttention.get(key)?.relay !== entry) return;
              const written = this.attentionWritten.get(key);
              // Its minute is over, even when the timer fires a little early;
              // a later write of a slug keeps its own minute.
              const left = new Map(written);
              for (const [slug, { at: when }] of left)
                if (when === at) left.delete(slug);
              if (!written || left.size === written.size) return;
              if (left.size) this.attentionWritten.set(key, left);
              else this.attentionWritten.delete(key);
              const current = entry.current();
              if (current)
                void this.applyRelaySet(key, current).catch((error) =>
                  console.warn(`Agent ${key} attention not applied`, error),
                );
            }, WRITTEN_MS);
          }
        }
        await this.commit(key, base, next);
        saved?.(next);
        this.update();
        return next;
      } finally {
        const left = (this.changing.get(key) ?? 1) - 1;
        if (left) this.changing.set(key, left);
        else {
          this.changing.delete(key);
          // Its timers waited for this change, saved or failed.
          runnersOf(this).wake(key);
        }
      }
    });
  }
  /** Records that timers ran or started counting, as a change to their run
   * state only. It applies to whatever the record is when its turn comes, so
   * it never undoes a change sent before it: when a timer was rearmed or
   * restarted meanwhile, its new deadline stays and only the occurrences it
   * used are added. Timers see it at once (`timersOf`), and memory keeps it
   * even when its save fails, so a timer does not run again at once. */
  protected progress(key: AgentKey, ran: TimerProgress) {
    const pending = this.progressing.get(key) ?? [];
    this.progressing.set(key, [...pending, ran]);
    void this.queued(key, async () => {
      try {
        const base = this.records[key];
        const next = base && withProgress(base, ran);
        if (!base || !next) return;
        await this.commit(key, base, next).catch((error) => {
          console.warn(`Agent ${key} timer state was not saved`, error);
          this.records = { ...this.records, [key]: next };
        });
        this.update();
      } finally {
        const left = (this.progressing.get(key) ?? []).filter(
          (entry) => entry !== ran,
        );
        if (left.length) this.progressing.set(key, left);
        else this.progressing.delete(key);
      }
    });
  }
  /** Runs `step` after the agent's earlier changes have settled. */
  protected queued<T>(key: AgentKey, step: () => Promise<T>) {
    const run = (this.changes.get(key) ?? Promise.resolve()).then(step);
    const tail = run.then(
      () => {},
      () => {},
    );
    this.changes.set(key, tail);
    void tail.then(() => {
      if (this.changes.get(key) === tail) this.changes.delete(key);
    });
    return run;
  }
  /** Saves `next` over `base` in the membership's own key, then keeps it.
   * Only this key: others may be another program's to change. A record
   * other than the agent's home record keeps no config, which is the
   * agent's, never one community's. */
  protected async commit(
    key: AgentKey,
    base: AgentRecord | undefined,
    given: AgentRecord | null,
  ) {
    if (given === base) return;
    const next = given && key !== pubkeyOf(key) ? ownRecord(key, given) : given;
    if (next) await writeRecord(this.storage, next);
    else {
      if (this.storage.get(recordKey(key)) !== null)
        await removeRecord(this.storage, key);
      await removeSessionPrompts(this.storage, key);
      await removeStandaloneSessions(this.storage, key);
      await removeAttentionWakes(this.storage, key);
    }
    const { [key]: _, ...others } = this.records;
    this.records = next ? { ...others, [key]: next } : others;
  }
  /** The agent's timers' run state as its timers go by: saved, with the
   * progress still being saved. */
  protected timersOf(key: AgentKey) {
    const record = this.records[key];
    const pending = this.progressing.get(key);
    if (!record || !pending) return record?.timers ?? EMPTY;
    return (
      pending.reduce((next, ran) => withProgress(next, ran) ?? next, record)
        .timers ?? EMPTY
    );
  }
  /** The agent's memberships, or every agent's, that were not deleted. */
  protected liveRows(pubkey?: string) {
    return this.identities.filter(
      (identity) =>
        !identity.deleted &&
        (pubkey === undefined || identity.pubkey === pubkey),
    );
  }
  /** The agents a team in `origin` can have: its agents here, and its hosted
   * ones whose setup finished. */
  protected teamAgents(origin: string) {
    return [
      ...this.liveRows().filter(
        (identity) => originOf(identity.relay) === origin,
      ),
      ...this.listedAgents(origin).filter(
        (agent) => agent.place === "hosted" && !agent.unfinished,
      ),
    ];
  }
  /** Who rosters in `origin` name: the agents a team there can have. Until
   * its agent records are read, which tell a hosted agent from one on another
   * device, a synced team homed there names its other members by npub. */
  protected teammates(origin: string) {
    const agents = this.teamAgents(origin);
    if (this.listings.has(origin)) return agents;
    const known = new Set(
      [...this.identities, ...this.listedAgents(origin)].map(
        (agent) => agent.pubkey,
      ),
    );
    const unnamed = new Set(
      this.synced().flatMap(({ community, team }) =>
        community === origin
          ? team.members.filter((pubkey) => !known.has(pubkey))
          : [],
      ),
    );
    return [...agents, ...[...unnamed].map((pubkey) => ({ pubkey }))];
  }
  /** Whether its watches and timers wake it: while a plugin shows Attention,
   * and, for attention on the relay, once this session has its complete set. */
  protected attentionRuns(key: AgentKey, record: AgentRecord) {
    return (
      this.attentionShown() &&
      (record.attentionStorage !== "relay" || this.attentionLive.has(key))
    );
  }
  /** Whether its watches and timers wait for this session to read its
   * attention on the relay; they run once it is read. */
  protected attentionPending(key: AgentKey, record: AgentRecord) {
    return (
      this.attentionShown() &&
      record.attentionStorage === "relay" &&
      !this.attentionLive.has(key) &&
      // Without a channel it can use, nothing waits: nothing runs.
      !this.relayAttention.get(key)?.relay.lost()
    );
  }
  /** Why its attention on the relay is not current here, if it is not
   * (Reading attention, step 5): it is not read yet, can't be read, or may be stale. */
  protected attentionProblem(key: AgentKey, record: AgentRecord) {
    if (record.attentionStorage !== "relay") return undefined;
    const relay = this.relayAttention.get(key)?.relay;
    if (!relay)
      return "This agent's attention is on its community; connect to read it";
    return (
      relay.problem() ??
      (this.attentionLive.has(key)
        ? undefined
        : "Reading this agent's attention from its community")
    );
  }
}
