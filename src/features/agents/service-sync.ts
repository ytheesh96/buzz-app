// AgentsService methods: sync. A layer of the class in service.ts.
import { hasMember } from "../relay/membership";
import { mentionContext } from "./mention-context";
import { remoteStop } from "./remote-stop";
import { communityConfig } from "./community-config";
import { nativeRelayInfo } from "../relay/native";
import type { Connection } from "./runner";
import { forgetConversationInstructions } from "./conversation-instructions";
import { forgetConversationSections } from "./conversation-sections";
import { deleteAgentRecord } from "./relay-removal";
import { communityDestination } from "../communities/destination";
import { hasEventProof, type RelayEvent } from "../relay/events";
import { relayPartition } from "../relay/partition";
import { threadReference } from "../relay/thread-reference";
import type { RelaySession } from "../relay/session";
import { replyInvocationIntents } from "../relay/messages";
import type { AgentsNative } from "./native";
import { pubkeyOf } from "./membership";
import type { Agent } from "./types";
import { freezeArray } from "../../shared/freeze-array.ts";
import {
  runnersOf,
  type Member,
  type Binding,
  EMPTY,
  originOf,
  message,
  homeOf,
  CLEANUP_TIMEOUT_MS,
  RETRY_MS,
  sameConfig,
  PRESENCE_MS,
  PRESENCE_BATCH,
} from "./service-helpers";
import { AgentsServiceProtection } from "./service-protection";

export abstract class AgentsServiceSync extends AgentsServiceProtection {
  protected async readList(native: AgentsNative, turn: number) {
    try {
      const rows = await native.list();
      // A newer list is on its way; this one may predate a change.
      if (turn !== this.listed) return;
      // One still joining, or a Join a crash cut short, is no membership.
      const identities = this.withKeys(rows.filter((row) => !row.joining));
      this.identities = identities;
      for (const identity of identities) {
        if (identity.deleted) continue;
        const draft = this.importDrafts.get(identity.pubkey);
        if (!draft || draft.type !== identity.type) continue;
        if (!this.records[identity.pubkey])
          this.records = { ...this.records, [identity.pubkey]: draft.record };
        this.importDrafts.delete(identity.pubkey);
      }
      // A read that succeeds ends the failure the last one reported.
      const { error: _, ...state } = this.state;
      this.state = Object.freeze({ ...state, status: "ready" });
      // Settings whose agent is gone, or that a community it left kept, do
      // nothing. Its home record keeps its config while it is anywhere.
      const live = new Set(
        identities
          .filter((saved) => !saved.deleted)
          .flatMap((saved) => [saved.key, saved.pubkey]),
      );
      const gone = Object.keys(this.records).filter(
        (key) => !live.has(key) && !this.reclaiming.has(key),
      );
      for (const key of gone)
        void this.change(key, () => null).catch((error) =>
          console.warn(`Agent ${key} settings were not removed`, error),
        );
      // Nor do change requests, which would hold review slots unseen.
      this.updates = this.updates.filter((request) => live.has(request.agent));
      // A deleted agent leaves its teams; the teams stay.
      if (
        this.teamList.some((team) =>
          team.members.some((pubkey) => !live.has(pubkey)),
        )
      )
        void this.writeTeams(
          this.teamList.map((team) => ({
            ...team,
            members: team.members.filter((pubkey) => live.has(pubkey)),
          })),
        ).catch((error) => console.warn("Agent teams were not saved", error));
    } catch (error) {
      if (turn !== this.listed) return;
      this.state = Object.freeze({
        ...this.state,
        status: "error",
        error: message(error),
      });
    }
    try {
      this.watch();
      this.update();
      this.notify();
      this.sync();
    } finally {
      this.settleList(turn);
    }
  }

  /** Brings the relay in line with the saved identities: publishes each name
   * its community lacks, and finishes Delete where connected. Each step
   * is safe to repeat; what fails is tried again on the next refresh or connect. */
  private sync() {
    for (const [origin, { binding }] of this.bound) {
      if (!binding) continue;
      if (this.listings.has(origin)) this.list(origin, binding);
      else void this.readListings(origin, binding);
    }
    const native = this.native;
    for (const identity of this.identities) {
      if (!originOf(identity.relay)) continue;
      if (!identity.deleted)
        native
          ?.publishProfile(identity)
          .catch((error) =>
            console.warn(
              `Agent ${identity.name} profile was not published`,
              error,
            ),
          );
      else {
        const binding = this.bindingOf(identity);
        if (binding) this.cleanup(identity, binding);
      }
    }
  }
  /** Starts the cleanup of a membership deleted under the old order, or
   * whose Delete or Remove stopped short of dropping it, unless one is
   * running or a re-import or add is taking it back. Its key there is gone,
   * so it can be imported or added again, and nothing tells whether someone
   * added it back to a channel since: it only drops the record and the row. */
  private cleanup(member: Member, binding: Binding) {
    const { key } = member;
    if (
      this.reclaiming.has(key) ||
      this.reclaiming.has(member.pubkey) ||
      this.cleaning.has(key)
    )
      return;
    const stop = new AbortController();
    const done = this.clean(member, binding, stop.signal).finally(() =>
      this.cleaning.delete(key),
    );
    this.cleaning.set(key, { stop, done });
  }
  /** Stops running cleanups before a re-import or add takes a membership
   * back, `target` naming it by key, or every one of an agent by its pubkey,
   * and keeps new ones from starting until the import or add ends. Resolves
   * once every write they started has settled; none starts after the stop. */
  protected async reclaim(target: string) {
    this.reclaiming.add(target);
    const running = [...this.cleaning].filter(
      ([key]) => key === target || pubkeyOf(key) === target,
    );
    for (const [, cleanup] of running)
      cleanup.stop.abort(new Error("The agent was taken back"));
    await Promise.all(running.map(([, cleanup]) => cleanup.done));
  }
  /** Deletes a deleted membership's record, then drops its row. A re-import's
   * stop holds through signing, while a publish already started settles, so
   * the deletion never lands on the record of an agent taken back. */
  private async clean(member: Member, binding: Binding, stopped: AbortSignal) {
    const { pubkey, relay } = member;
    const signal = AbortSignal.any([
      binding.controller.signal,
      AbortSignal.timeout(CLEANUP_TIMEOUT_MS),
    ]);
    const fence = AbortSignal.any([signal, stopped]);
    const stillDeleted = async () => {
      const saved = (await this.native?.list())?.filter(
        (identity) => identity.pubkey === pubkey && identity.relay === relay,
      );
      fence.throwIfAborted();
      if (!saved?.length || saved.some((identity) => !identity.deleted))
        throw new Error("The agent was taken back");
    };
    try {
      await stillDeleted();
      await deleteAgentRecord(
        binding.session,
        binding.viewer,
        pubkey,
        signal,
        stopped,
      );
      this.unlist(originOf(relay) ?? "", pubkey);
      await this.native?.forget(member);
      await forgetConversationInstructions(this.storage, member.key);
      await forgetConversationSections(this.storage, member.key);
      await this.refresh();
      // So the community's agent choices no longer offer it.
      await binding.session.agentChoices.refresh(true, { fresh: true });
    } catch (error) {
      if (!fence.aborted) console.warn("Deleted agent cleanup stopped", error);
    }
  }

  /** Connects the selected community, where agents are made, and each one
   * the viewer has an agent in, deleted ones included so their cleanup can
   * finish; lets go of the rest. */
  protected watch() {
    const { viewer, selected } = this.communities.snapshot();
    const origins = new Set<string>();
    const shown = viewer && originOf(selected ?? "");
    if (shown) origins.add(shown);
    for (const identity of this.identities) {
      const origin = identity.owner === viewer && originOf(identity.relay);
      if (!origin) continue;
      origins.add(origin);
      // Its home keeps its config, which its Delete archives even after it
      // left there.
      const home = originOf(homeOf(identity));
      if (home) origins.add(home);
    }
    // Left, or left and joined again with a new session.
    for (const [origin, entry] of this.bound)
      if (!origins.has(origin) || this.communities.open(origin) !== entry.relay)
        this.unbind(origin);
    for (const origin of origins) {
      if (this.bound.has(origin)) continue;
      const relay = this.communities.open(origin);
      if (!relay) continue;
      this.bound.set(origin, {
        relay,
        stop: relay.subscribe(() => this.bind(origin)),
      });
      this.bind(origin);
    }
  }
  /** Tries each unselected community whose connection failed again, since
   * nobody is there to press its Retry; its agents wait on it. Checks config
   * support again where its check failed. */
  protected reconnect() {
    const selected = originOf(this.communities.snapshot().selected ?? "");
    const now = Date.now();
    for (const [origin, entry] of this.bound)
      if (
        origin !== selected &&
        entry.relay.snapshot().status === "error" &&
        now - (entry.retried ?? 0) >= RETRY_MS
      ) {
        entry.retried = now;
        entry.relay.retry();
      }
    for (const [origin, { binding }] of this.bound)
      if (
        typeof binding?.support === "object" &&
        now - binding.support.failed >= RETRY_MS
      )
        void this.startConfig(origin, binding);
  }
  protected unbind(origin: string) {
    const entry = this.bound.get(origin);
    this.forgetReload(entry?.binding?.session);
    if (entry?.binding) this.stranded.delete(entry.binding.scope);
    this.bound.delete(origin);
    this.listings.delete(origin);
    this.edits.delete(origin);
    entry?.stop();
    entry?.binding?.stopLive();
    entry?.binding?.attending?.stop();
    entry?.binding?.controlling?.stop();
    entry?.binding?.controller.abort();
    this.communityConfigs.get(origin)?.dispose();
    this.communityConfigs.delete(origin);
  }
  private bind(origin: string) {
    const entry = this.bound.get(origin);
    if (!entry) return;
    const snapshot = entry.relay.snapshot();
    const live =
      snapshot.status === "ready" &&
      !snapshot.cached &&
      snapshot.scope &&
      snapshot.origin &&
      snapshot.viewer
        ? {
            scope: snapshot.scope,
            origin: snapshot.origin,
            viewer: snapshot.viewer,
            session: snapshot.session,
            communityId: snapshot.communityId,
            controller: new AbortController(),
          }
        : undefined;
    const changed =
      entry.binding?.session !== live?.session ||
      entry.binding?.scope !== live?.scope;
    if (changed) {
      this.forgetReload(entry.binding?.session);
      if (entry.binding) this.stranded.delete(entry.binding.scope);
      entry.binding?.stopLive();
      entry.binding?.attending?.stop();
      entry.binding?.controlling?.stop();
      entry.binding?.controller.abort();
      this.listings.delete(origin);
      this.edits.delete(origin);
      this.communityConfigs.get(origin)?.dispose();
      this.communityConfigs.delete(origin);
      // A reload for the same viewer listens from where its last session
      // did, so replay and catch-up keep what was posted in between.
      const { listened } = entry;
      const start =
        entry.reloading &&
        listened &&
        listened.viewer === live?.viewer &&
        listened.scope === live?.scope
          ? listened.start
          : Math.floor(Date.now() / 1000);
      if (live)
        entry.listened = { viewer: live.viewer, scope: live.scope, start };
      const connection: Connection = { epoch: 0, start };
      entry.binding = live && {
        ...live,
        connection,
        stopLive: this.listen(live.session, origin, connection),
      };
      if (live) {
        replyInvocationIntents.set(
          live.session,
          this.sessionAdmissions.invocationIntent,
        );
        live.controller.signal.addEventListener(
          "abort",
          () => replyInvocationIntents.delete(live.session),
          { once: true },
        );
      }
    }
    // Disconnecting stops its agents even when no binding changed.
    this.update();
    // Its sync reads the community's agent records too.
    if (changed && entry.binding) {
      this.sync();
      this.refreshCore(origin);
      void this.startConfig(origin, entry.binding);
    }
  }

  /** Brings up the community's config channels when config sync is on and
   * its relay passes the support check; a replaced binding drops it. */
  private async startConfig(origin: string, binding: Binding) {
    binding.support = "checking";
    const config = await communityConfig(
      {
        session: binding.session,
        owner: binding.viewer,
        community: origin,
        store: this.configStore,
        teams: this.syncedTeams,
        info: (signal) => nativeRelayInfo(origin, signal),
        changed: () => {
          // A sync mode can change with no row changing: status lines read
          // it, so this notifies once even then.
          const teams = this.teamsChanged();
          if (!this.update() && !teams) this.notify();
        },
        // A new snapshot, so open History lists read their version again.
        historyChanged: () => {
          this.state = Object.freeze({ ...this.state });
          this.notify();
        },
      },
      binding.controller.signal,
    ).catch(() => undefined);
    if (this.bound.get(origin)?.binding !== binding) return config?.dispose();
    if (!config) {
      binding.support =
        config === null ? "unsupported" : { failed: Date.now() };
      this.notify();
      return;
    }
    delete binding.support;
    this.communityConfigs.set(origin, config);
    this.update();
    void this.moveTeams(origin);
  }

  /** Delivers the session's live events, and retries what failed whenever its
   * connection recovers, which happens within the same session. A subscription
   * that comes back, after a reconnect or a failed route, first sends its
   * recent history again: what in it is new since this listener started was
   * missed while it was down, and is delivered now (`seen` drops the rest).
   * Older history is catch-up's, not replay's. */
  private listen(
    session: RelaySession,
    origin: string,
    connection: Connection,
  ) {
    let connected = session.live.snapshot().status === "connected";
    const since = connection.start;
    if (connected) Object.assign(connection, { epoch: 1, since });
    const heard = (agent: Agent) => originOf(agent.relay) === origin;
    const stopEvents = session.subscribeLive(
      (batch) => runnersOf(this).dispatch(batch, heard, since),
      { replay: true },
    );
    const stopStatus = session.live.subscribe(() => {
      const now = session.live.snapshot().status === "connected";
      if (now !== connected) {
        // Catch-up reads what this connect may have missed, up to now.
        connection.epoch += now ? 1 : 0;
        connection.since = now ? Math.floor(Date.now() / 1000) : undefined;
      }
      if (now && !connected) {
        this.sync();
        this.refreshCore(origin);
        void this.moveTeams(origin, true);
      }
      connected = now;
      runnersOf(this).catchUp(false);
    });
    // A roster the relay confirms decides the events held for it.
    const stopRosters = session.channels.subscribeList?.(() =>
      runnersOf(this).releaseHeld(heard),
    );
    // Local patch: drafts the viewer's agents send with `buzz agents
    // draft-create` from wherever they run, hosted ones included. The lease
    // keeps the owner's observer frames arriving here.
    const stopDrafts = session.agentActivity?.managementRequests?.(
      (agent, request) => this.remoteDraft(origin, agent, request),
    );
    const releaseActivity = session.agentActivity?.activate?.();
    return () => {
      stopEvents();
      stopStatus();
      stopRosters?.();
      stopDrafts?.();
      releaseActivity?.();
    };
  }

  /** Local patch: a `buzz agents draft-create` or `draft-update` request
   * from one of the viewer's own agents in this community, wherever it runs,
   * hosted ones included, opens the same review as a local agent's
   * agent_create or agent_update. Anything else is dropped. */
  private remoteDraft(
    origin: string,
    from: string,
    envelope: Record<string, unknown>,
  ) {
    const field = (value: unknown, key: string) =>
      value && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)[key]
        : undefined;
    const payload = field(envelope, "payload");
    const draft = field(payload, "request");
    const action = field(payload, "action");
    const name = field(draft, "displayName");
    const instructions = field(draft, "systemPrompt");
    const requestId = field(payload, "requestId");
    if (
      field(payload, "type") !== "agent_management_request" ||
      (action !== "create" && action !== "update") ||
      (name !== undefined &&
        (typeof name !== "string" ||
          !name.trim() ||
          name.trim().length > 120)) ||
      (action === "create" && name === undefined) ||
      (instructions !== undefined && typeof instructions !== "string") ||
      (typeof instructions === "string" && instructions.length > 20_000)
    )
      return;
    const viewer = this.communities.snapshot().viewer;
    const binding = this.bound.get(origin)?.binding;
    if (!viewer || binding?.viewer !== viewer) return;
    const owned = (agent: Agent) =>
      agent.owner === viewer &&
      originOf(agent.relay) === origin &&
      !agent.deleting &&
      !agent.unfinished;
    const requester = this.state.agents.find(
      (agent) => agent.pubkey === from && owned(agent),
    );
    if (!requester) return;
    const id =
      typeof requestId === "string" && /^[0-9a-f-]{36}$/i.test(requestId)
        ? requestId
        : crypto.randomUUID();
    if (
      this.requests.some((request) => request.id === id) ||
      this.updates.some((request) => request.id === id) ||
      this.pendingRequests() >= 16
    )
      return;
    const base = {
      id,
      requester: from,
      requesterName: requester.name,
      owner: viewer,
      community: origin,
    };
    if (action === "create") {
      // Its own type, so a hosted agent proposes one hosted the same way.
      if (!this.types().some((t) => t.key === requester.type)) return;
      this.requests = [
        ...this.requests,
        {
          ...base,
          type: requester.type,
          name: (name as string).trim(),
          ...(typeof instructions === "string" &&
            instructions.trim() && { instructions }),
        },
      ];
    } else {
      // The agent named exactly, itself included; runtime, provider, model
      // and respond-to have no counterpart in Buzz's review and are ignored.
      const agentName = field(draft, "agentName");
      if (typeof agentName !== "string") return;
      const targets = this.state.agents.filter(
        (agent) => agent.name === agentName.trim() && owned(agent),
      );
      const [target] = targets;
      if (!target || targets.length > 1) return;
      const renamed =
        typeof name === "string" && name.trim() !== target.name
          ? name.trim()
          : undefined;
      if (renamed === undefined && instructions === undefined) return;
      this.updates = [
        ...this.updates,
        {
          ...base,
          agent: target.pubkey,
          agentName: target.name,
          agentType: target.type,
          ...(renamed !== undefined && { name: renamed }),
          ...(typeof instructions === "string" && { instructions }),
        },
      ];
    }
    this.notify();
  }

  /** Refreshes the cached `core` memory of each agent running in the
   * community, which may have changed elsewhere while it was not connected. */
  private refreshCore(origin: string) {
    for (const agent of this.state.running)
      if (originOf(agent.relay) === origin)
        void this.coreMemory.refresh(agent.key);
  }

  // Joins identities, records and the connections into the running and visible
  // agents, and keeps one runner per saved agent. Runners outlive edits and
  // reconnects; one is retired only when its agent is deleted or its Remove
  // starts, and its run is aborted when the agent's type is replaced.
  /** Rebuilds the snapshot's rows; true when it notified. */
  protected update() {
    let notified = false;
    const identities = this.identities.filter((identity) => !identity.deleted);
    // First, so the views show each relay attention's state.
    this.reconcileAttention(identities);
    const alive: Agent[] = [];
    for (const identity of identities) {
      if (!this.alive(identity)) continue;
      const record = this.recordOf(identity);
      // Reuse the frozen agent while nothing visible changed, so subscribers see
      // a stable snapshot.
      const prior =
        this.agent(identity.key) ??
        this.state.agents.find(
          (agent) => agent.key === identity.key && agent.deleting,
        );
      const editor = this.editorConfig(identity, record.config as object);
      if (identity.key === identity.pubkey) {
        this.followType(identity);
        this.followRecommendedHarness(identity);
      }
      alive.push(
        prior &&
          prior.name === identity.name &&
          prior.picture === identity.picture &&
          prior.type === identity.type &&
          prior.protectionRevision === (identity.protectionRevision ?? 0) &&
          JSON.stringify(prior.executionBinding) ===
            JSON.stringify(this.executions.read(identity.key)) &&
          prior.attention === record.attention &&
          prior.skipped === (record.skipped ?? EMPTY) &&
          prior.timers === (record.timers ?? EMPTY) &&
          prior.sourceRuns === record.sourceRuns &&
          prior.attentionHistory === record.attentionHistory &&
          prior.attentionEnabled === this.attentionRuns(identity.key, record) &&
          !!prior.attentionPending ===
            this.attentionPending(identity.key, record) &&
          prior.attentionProblem ===
            this.attentionProblem(identity.key, record) &&
          sameConfig(prior, editor?.config ?? record.config, editor?.base) &&
          prior.configProblem === editor?.problem &&
          prior.archiveUnchecked === this.archiveUnchecked(identity.key) &&
          prior.deleting === identity.deleting
          ? prior
          : this.view(identity, record),
      );
    }
    // An unfinished Delete or Remove stays listed, but nothing runs it: its
    // types' plugins stop what they keep for it.
    const running = alive.filter((agent) => !agent.deleting);
    const selected = originOf(this.communities.snapshot().selected ?? "");
    const agents = [
      ...alive.filter(
        (agent) => originOf(agent.relay) === selected && this.bindingOf(agent),
      ),
      ...this.listedAgents(selected),
    ];
    runnersOf(this).reconcile(
      identities
        .filter((identity) => !identity.deleting)
        .map(({ key, pubkey, relay, type, owner, protectionRevision }) => ({
          key,
          pubkey,
          relay,
          type,
          protectionRevision,
          scope: relayPartition(originOf(relay) ?? relay, owner),
        })),
      new Map(this.types().map((type) => [type.key, type])),
    );
    this.syncGateway(identities);
    const left = runnersOf(this).interrupted();
    // Only the copy that holds an agent may resume or forget its turns.
    const interrupted = running.filter(
      (agent) => left.has(agent.key) && runnersOf(this).runs(agent.key),
    );
    const same = (next: readonly Agent[], prior: readonly Agent[]) =>
      next.length === prior.length &&
      next.every((agent, index) => agent === prior[index]);
    const syncsTeams = !!selected && this.communityConfigs.has(selected);
    if (
      !same(agents, this.state.agents) ||
      !same(running, this.state.running) ||
      !same(interrupted, this.state.interrupted) ||
      syncsTeams !== !!this.state.syncsTeams
    ) {
      this.state = Object.freeze({
        ...this.state,
        agents: freezeArray(agents),
        running: freezeArray(running),
        interrupted: freezeArray(interrupted),
        syncsTeams,
      });
      this.notify();
      notified = true;
    }
    // A reload's agents wait for its session's gateway check once it is ready.
    for (const [origin, bound] of this.bound) {
      const { reloading, status, session } = bound.relay.snapshot();
      if (reloading) bound.reloading = true;
      else if (bound.reloading) {
        delete bound.reloading;
        for (const agent of running)
          if (originOf(agent.relay) === origin && status === "ready" && session)
            this.reloaded.set(agent.key, session);
      }
    }
    // A community reloading in place keeps its agents held meanwhile.
    runnersOf(this).resume(
      new Set(
        running
          .filter((agent) => this.bindingOf(agent) || this.reloading(agent.key))
          .map((a) => a.key),
      ),
    );
    this.announce();
    runnersOf(this).catchUp(false);
    this.attend(running);
    this.control(running);
    for (const [origin, config] of this.communityConfigs)
      void config.attach(
        running
          .filter(
            (agent) =>
              agent.key === agent.pubkey &&
              this.configHome(agent) === origin &&
              !this.retyping.has(agent.pubkey),
          )
          .map((agent) =>
            this.configAgent(
              agent,
              (this.records[agent.pubkey] ?? agent).config as object,
            ),
          ),
      );

    return notified;
  }

  /** Keeps live, in each community, the channels that the enabled watches
   * of the agents this copy runs name, so a watch also hears a public channel
   * the owner has not joined. A watch of "all" hears what the session already
   * listens to. A copy that does not hold an agent leaves its channels out. */
  protected attend(running: readonly Agent[]) {
    const wanted = new Map<Binding, Set<string>>();
    for (const { binding } of this.bound.values())
      if (binding) wanted.set(binding, new Set());
    for (const agent of running) {
      const channels = this.bindingOf(agent);
      const ids = channels && wanted.get(channels);
      if (!ids || !agent.attentionEnabled || !runnersOf(this).runs(agent.key))
        continue;
      for (const { value } of Object.values(agent.attention))
        if (value.type === "event" && value.enabled && value.channels !== "all")
          for (const id of value.channels) ids.add(id);
    }
    for (const [binding, ids] of wanted) {
      const key = JSON.stringify([...ids].sort());
      if (binding.attending?.key === key) continue;
      // The new set goes in before the old one goes out, so a channel in
      // both keeps its live route.
      const previous = binding.attending;
      if (ids.size)
        binding.attending = { key, stop: binding.session.attend([...ids]) };
      else delete binding.attending;
      previous?.stop();
    }
  }

  /** Hears, in each community, the owner's control frames to the agents this
   * copy runs there, so Stop on the owner's other devices reaches their turns.
   * A copy that does not hold an agent leaves it out, and stays silent. */
  protected control(running: readonly Agent[]) {
    const native = this.native;
    const wanted = new Map<Binding, Map<string, Agent>>();
    for (const { binding } of this.bound.values())
      if (binding) wanted.set(binding, new Map());
    for (const agent of running) {
      const binding = this.bindingOf(agent);
      const agents = binding && wanted.get(binding);
      if (agents && runnersOf(this).runs(agent.key))
        agents.set(agent.pubkey, agent);
    }
    for (const [binding, agents] of wanted) {
      const key = JSON.stringify([...agents.keys()].sort());
      if (binding.controlling?.key === key) continue;
      const previous = binding.controlling;
      const listen = binding.session.controlAgents;
      const { decodeControl: decode, answerControl: answer } = native ?? {};
      const { work, interrupt } = this.localActivity.reader;
      if (agents.size && listen && decode && answer && interrupt)
        binding.controlling = {
          key,
          stop: listen([...agents.keys()], (event) => {
            const to = event.tags.find(([name]) => name === "p")?.[1];
            const member = to === undefined ? undefined : agents.get(to);
            if (!member) return;
            remoteStop(event, binding.scope, {
              decode: (frame) => decode(member, frame),
              work,
              interrupt,
              answer: (result) => answer(member, result),
            }).catch((error: unknown) =>
              console.warn("Stop from another device was not answered", error),
            );
          }),
        };
      else delete binding.controlling;
      previous?.stop();
    }
  }

  /** Tells each community which agents this copy runs there: online every
   * minute while it does, and offline once it stops, unless another copy took
   * over. Offline is best effort; the relay lets a lapsed online expire. */
  protected announce() {
    const online = new Map<string, Set<string>>();
    for (const agent of this.state.running) {
      const origin = originOf(agent.relay);
      if (origin && this.bindingOf(agent) && runnersOf(this).runs(agent.key))
        online.set(origin, (online.get(origin) ?? new Set()).add(agent.pubkey));
    }
    for (const origin of this.presence.keys())
      if (!this.bound.has(origin)) this.presence.delete(origin);
    // Hosted agents send no presence; each community shows them by type.
    const remote = this.types().flatMap((type) =>
      type.remote ? [type.key] : [],
    );
    for (const { binding } of this.bound.values())
      binding?.session.presence?.remoteRuntimes?.(remote);
    const now = Date.now();
    for (const [origin, entry] of this.bound) {
      const binding = entry.binding;
      if (!binding || this.announcing.has(origin)) continue;
      const next = online.get(origin) ?? new Set<string>();
      const prior = this.presence.get(origin);
      const same = prior?.session === binding.session;
      if (same && prior.unable) continue;
      // Another copy that took an agent over says it is online; offline from
      // this one could arrive after that, so forget it was online here.
      // Each pubkey said online here is one membership's, the one here.
      const keyOf = (pubkey: string) =>
        this.identities.find(
          (identity) =>
            identity.pubkey === pubkey &&
            !identity.deleted &&
            originOf(identity.relay) === origin,
        )?.key;
      const was = new Set(
        [...(prior?.online ?? [])].filter((pubkey) => {
          const key = keyOf(pubkey);
          return next.has(pubkey) || !key || !runnersOf(this).yielded(key);
        }),
      );
      if (prior && was.size < prior.online.size)
        this.presence.set(origin, { ...prior, online: was });
      const gone = [...was].filter((pubkey) => !next.has(pubkey));
      const due = !same || now - prior.at >= PRESENCE_MS;
      const changed =
        gone.length > 0 || [...next].some((pubkey) => !was.has(pubkey));
      if (!changed && (!due || !next.size)) continue;
      this.announcing.add(origin);
      const sent = { session: binding.session, online: next, at: now };
      this.presence.set(origin, sent);
      void (async () => {
        for (const [status, agents] of [
          ["offline", gone],
          ["online", [...next]],
        ] as const)
          for (let at = 0; at < agents.length; at += PRESENCE_BATCH)
            if (
              !(await binding.session.publishAgentPresence(
                status,
                agents.slice(at, at + PRESENCE_BATCH),
                binding.controller.signal,
              ))
            )
              return false;
        return true;
      })()
        .then((ok) => {
          if (ok || this.presence.get(origin) !== sent) return;
          console.warn("Agent presence cannot be sent on this connection");
          this.presence.set(origin, { ...sent, unable: true });
        })
        .catch((error) => {
          if (binding.controller.signal.aborted) return;
          console.warn("Agent presence was not sent", error);
          // Try again sooner than the minute, but not every tick.
          if (this.presence.get(origin) === sent)
            this.presence.set(origin, {
              ...sent,
              at: Date.now() - PRESENCE_MS + RETRY_MS,
            });
        })
        .finally(() => this.announcing.delete(origin));
    }
  }
  protected notify() {
    const failures = this.state.running.flatMap((agent) =>
      runnersOf(this).watchReadFailures(agent),
    );
    const prior = this.state.watchReadFailures;
    if (
      failures.length !== prior?.length ||
      failures.some((failure, index) => failure !== prior[index])
    )
      this.state = Object.freeze({
        ...this.state,
        watchReadFailures: freezeArray(failures),
      });
    for (const listener of this.listeners) listener();
  }
  /** The event's channel as the agent's community knows it, if at all. */
  protected channelOf(agent: Agent, event: Pick<RelayEvent, "tags">) {
    const channel = event.tags.find((tag) => tag[0] === "h")?.[1];
    const channels = this.bindingOf(agent)?.session.channels;
    if (!channel || !channels) return undefined;
    return (
      channels.list().channels.find((item) => item.id === channel) ??
      channels.get?.(channel) ??
      this.inbox(agent.key)?.channel(channel)
    );
  }
  protected contextForMention(
    agent: Agent,
    channel: string,
    event: RelayEvent,
  ) {
    if (
      !this.mentionContexts.snapshot().length ||
      event.kind !== 9 ||
      event.pubkey !== agent.owner ||
      !hasEventProof(event) ||
      threadReference(event)
    )
      return;
    const channels = event.tags.filter(([tag]) => tag === "h");
    if (channels.length !== 1 || channels[0]?.[1] !== channel) return;
    const summary = this.channelOf(agent, event);
    if (
      !summary ||
      summary.id !== channel ||
      summary.cached ||
      (summary.channelType !== "stream" && summary.channelType !== "forum") ||
      !hasMember(summary.members, agent.pubkey) ||
      !hasMember(summary.members, agent.owner)
    )
      return;
    return mentionContext(
      this.mentionContexts.snapshot,
      Object.freeze({
        agent: agent.key,
        communityOrigin: communityDestination(agent.relay).url,
        channel,
        event,
      }),
    );
  }
  /** Whether the agent is in the event's channel, by its relay-signed roster.
   * An event with no channel, or whose roster is unknown, is in none. A
   * roster only loaded from disk decides nothing (undefined): the agent may
   * have been removed or added since it was saved, so the event waits until
   * the relay confirms it. */
  protected member(
    agent: Agent,
    event: Pick<RelayEvent, "tags">,
  ): boolean | undefined {
    const summary = this.channelOf(agent, event);
    if (summary?.cached) return undefined;
    return hasMember(summary?.members, agent.pubkey);
  }
  /** Whether the agent may read the event's channel: it is in it, or the
   * channel is public, as its relay-signed metadata says, and neither hidden
   * nor a DM, so the relay lets anyone read it. The stream is the owner's,
   * so a watch, even of "all", hears only what the agent itself could read.
   * For an agent not in the channel, metadata not yet read, or only loaded
   * from disk, decides nothing (undefined): the channel may have turned
   * public or private since. */
  protected reads(
    agent: Agent,
    event: Pick<RelayEvent, "tags">,
  ): boolean | undefined {
    const member = this.member(agent, event);
    if (member !== false) return member;
    const summary = this.channelOf(agent, event);
    if (summary?.metadataCached || summary?.metadataPending) return undefined;
    return (
      summary?.visibility === "public" &&
      !summary.hidden &&
      summary.channelType !== "dm"
    );
  }
  /** Whether the event's channel is a DM of exactly the agent and one other,
   * by the same roster. A group DM, or one whose roster is unknown, is not. */
  protected dm(agent: Agent, event: RelayEvent) {
    const summary = this.channelOf(agent, event);
    return (
      summary?.channelType === "dm" &&
      summary.members?.length === 2 &&
      summary.members.includes(agent.pubkey)
    );
  }
}
