// AgentsService methods: removal. A layer of the class in service.ts.
import { agentSubject } from "./config-channels";
import { forgetConversationInstructions } from "./conversation-instructions";
import { forgetConversationSections } from "./conversation-sections";
import { unshare } from "./agent-share";
import {
  deleteAgentRecord,
  removeRelayAgent,
  archiveAgent,
  type OwnerConsent,
} from "./relay-removal";
import { UnattestedProfile } from "../relay/identity-archives";
import { relayOrigin } from "../communities/destination";
import type { AgentIdentity } from "./native";
import { agentKey, pubkeyOf, type AgentKey } from "./membership";
import {
  clearDeletedDefaultAgent,
  forgetDefaultAgent,
} from "../solo/default-agent";
import type { Agent, Ported } from "./types";
import {
  type Member,
  type Binding,
  originOf,
  message,
  unarchive,
  stillArchived,
  ownedBy,
  hostOf,
  relayBlocked,
  homeOf,
  sentence,
  CLEANUP_TIMEOUT_MS,
  leaveCommunity,
  attentionChannels,
  handOnMainAgent,
} from "./service-helpers";
import { AgentsServiceProvision } from "./service-provision";

export abstract class AgentsServiceRemoval extends AgentsServiceProvision {
  async remove(key: AgentKey): Promise<void> {
    const pubkey = pubkeyOf(key);
    if (!this.identities.some((identity) => identity.pubkey === pubkey))
      return this.removeHosted(pubkey);
    const running = this.deleting.get(pubkey);
    if (running) return running;
    const work = this.removeLocal(pubkey).finally(() =>
      this.deleting.delete(pubkey),
    );
    this.deleting.set(pubkey, work);
    return work;
  }
  /** Keeps its key until each community it is in confirms it left every
   * channel and was archived, so nothing can import it back meanwhile, here
   * or in another copy of the app. The owner signs each step, except that
   * the agent leaves by itself a channel its owner isn't in. */
  private async removeLocal(pubkey: string) {
    const native = this.native;
    if (!native) throw new Error("Agents run only in the desktop app");
    const identity = this.liveRows(pubkey)[0];
    if (!identity) throw new Error("No such agent on this device");
    // A list that fails to show must not stop the removal.
    const refresh = () =>
      this.refresh().catch((error: unknown) =>
        console.warn(`Agents list was not refreshed`, error),
      );
    // A blocked home never connects, so the config Delete archives there
    // never could be: refused before anything is saved.
    if (
      relayBlocked(homeOf(identity)) &&
      Object.keys(this.configBinding(identity)).length
    )
      throw new Error(
        `${identity.name} can't be deleted here: its home community's relay is not allowed by this build's relay policy.`,
      );
    // Saved first, so neither a relaunch nor another copy runs it again.
    await native.beginDelete(pubkey);
    await refresh();
    // The community shown goes last, and only once the others are done, so
    // one that is not stays listed here with Forget.
    const shown = this.selectedOrigin();
    const rows = this.liveRows(pubkey);
    const roleBindings = [
      ...new Map(
        rows.flatMap((row) => {
          const binding = this.bindingOf(row);
          return binding ? [[binding.scope, binding] as const] : [];
        }),
      ).values(),
    ];
    const unfinished = (detail?: string) =>
      `Couldn't finish deleting ${identity.name}; it's stopped, but may still appear in some channels.${detail ? ` ${detail}` : ""} Try again.`;
    // Left its home, which keeps its config: that is archived first, so a
    // failure leaves it listed here to Delete again.
    if (!rows.some((row) => row.key === pubkey))
      await this.archiveHomeConfig(identity).catch((error: unknown) => {
        console.warn(`Agent ${identity.name} config was not archived`, error);
        throw new Error(unfinished("Its home community isn't connected."));
      });
    // Its config channel can't be archived until its home's coordinator is
    // up, so nothing is removed before then.
    else if (
      Object.keys(this.configBinding(identity)).length &&
      !this.communityConfigs.get(this.configHome(identity))
    )
      throw new Error(unfinished("Its home community isn't connected."));
    const here = rows.filter((member) => originOf(member.relay) === shown);
    const left: Member[] = [];
    const reasons: string[] = [];
    let offline = false;
    for (const member of [
      ...rows.filter((row) => !here.includes(row)),
      ...here,
    ]) {
      if (left.length && here.includes(member)) continue;
      const departed = await this.depart(member, true);
      if (departed === "done") continue;
      left.push(member);
      if (departed === "offline") offline = true;
      else if (departed.failed) reasons.push(sentence(departed.failed));
    }
    const why = [
      ...(offline ? ["Its community isn't connected."] : []),
      ...reasons,
    ].join(" ");
    if (left.length && rows.length === 1) throw new Error(unfinished(why));
    if (left.length) {
      // Shows it gone from the communities it did leave.
      await refresh();
      throw new Error(
        unfinished(
          [`It is still in ${left.map(hostOf).join(", ")}.`, why]
            .filter(Boolean)
            .join(" "),
        ),
      );
    }
    for (const origin of this.listings.keys()) this.unlist(origin, pubkey);
    // Drops its settings.
    await refresh();
    forgetDefaultAgent(pubkey);
    const failed: string[] = [];
    for (const binding of roleBindings)
      try {
        await clearDeletedDefaultAgent(binding.session, binding.scope, pubkey);
      } catch {
        failed.push(binding.origin);
      }
    if (failed.length)
      throw new Error(
        `${identity.name} was deleted, but Buzz couldn't clear it as your Bestie in ${failed.join(", ")}. Open Bestie to choose another.`,
      );
  }
  /** Archives the config channel in the agent's home community, which it is
   * no longer a member of. Nothing to do when its config never synced. */
  private async archiveHomeConfig(identity: AgentIdentity) {
    if (!Object.keys(this.configBinding(identity)).length) return;
    const home = this.configHome(identity);
    const binding = this.bound.get(home)?.binding;
    const config = this.communityConfigs.get(home);
    if (!binding || !config) throw new Error("Its home isn't connected");
    await config.remove(
      identity.pubkey,
      AbortSignal.any([
        binding.controller.signal,
        AbortSignal.timeout(CLEANUP_TIMEOUT_MS),
      ]),
    );
  }
  /** Takes the membership out of its community: it leaves every channel and
   * is archived there, and its record there is deleted, and only then its key
   * and row here. Nothing is deleted when its community is offline or the
   * cleanup fails. All of it runs under its removal held for this copy of the
   * app, so a cleanup from another copy can't undo its being added there
   * again afterwards. Its catalog share there goes too, as nothing there
   * lists it to unshare from after; Delete also archives its config channel
   * in its home, which keeps it. */
  private async depart(
    member: Member,
    deleting = false,
  ): Promise<"done" | "offline" | { failed: string }> {
    const native = this.native;
    const binding = this.bindingOf(member);
    if (!native || !binding) return "offline";
    const { pubkey } = member;
    // Refused while another copy of the app removes it, which says so.
    await native.holdRemoval(member);
    try {
      try {
        const signal = AbortSignal.any([
          binding.controller.signal,
          AbortSignal.timeout(CLEANUP_TIMEOUT_MS),
        ]);
        // Only an owner proves ownership with a proof issued now; its key,
        // still here, force-republishes its own profile naming that owner.
        await leaveCommunity(
          binding.session,
          pubkey,
          signal,
          // Its own leave, where its owner can't remove it.
          (id) =>
            native.publish(member, {
              kind: 9001,
              content: "",
              tags: [
                ["h", id],
                ["p", pubkey],
              ],
            }),
          member.owner === binding.viewer
            ? {
                issue: this.authorize,
                attest: () => native.publishProfile(member, true),
              }
            : undefined,
        );
        await unshare(binding.session, binding.viewer, pubkey, signal);
        await deleteAgentRecord(
          binding.session,
          binding.viewer,
          pubkey,
          signal,
        );
        await this.leaveAttention(binding, pubkey, signal);
        if (deleting && member.key === pubkey) {
          // Home can reconnect while another community's departure awaits,
          // before its new coordinator is up.
          const config = this.communityConfigs.get(binding.origin);
          if (config) await config.remove(pubkey, signal);
          else if (Object.keys(this.configBinding(member)).length)
            throw new Error("Its home's config coordinator isn't up");
        }
      } catch (error) {
        console.warn(
          `Agent ${member.name} did not leave ${member.relay}`,
          error,
        );
        return {
          failed: error instanceof Error ? error.message : String(error),
        };
      }
      await native.remove(member);
      this.setArchiveUnchecked(member.key, false);
      this.unlist(binding.origin, pubkey);
      await native.forget(member);
      // Left, its conversations stay here, and so do their instructions.
      if (deleting) {
        await forgetConversationInstructions(this.storage, member.key);
        await forgetConversationSections(this.storage, member.key);
      }
    } finally {
      await native.releaseRemoval(member);
    }
    // So the community's agent choices no longer offer it.
    await binding.session.agentChoices.refresh(true, { fresh: true });
    return "done";
  }

  /** Takes the agent out of its attention channel in this community, if
   * its owner here made one. The channel and its records stay its owner's;
   * the agent added again runs nothing from them until it is let back in. */
  private async leaveAttention(
    binding: Binding,
    pubkey: string,
    signal: AbortSignal,
  ) {
    const channels = attentionChannels(binding);
    if (!channels || !binding.session.channels.findLabeled) return;
    // A relay without NIP-CL holds no system channel, so none to leave.
    if (binding.session.channels.channelIdentity?.() === false) return;
    const found = await channels.find(
      "agent-attention",
      agentSubject(pubkey),
      signal,
    );
    // An archived channel takes no member change, so leaving never waits
    // on one its owner archived.
    if (!found?.members?.includes(pubkey) || found.archived) return;
    const left = await channels.removeMember(found.id, pubkey);
    if (left.status === "confirmed") return;
    // A removal whose answer was lost may still have applied: the roster
    // decides.
    const after =
      left.status === "uncertain"
        ? await channels.find("agent-attention", agentSubject(pubkey), signal)
        : found;
    if (after?.members?.includes(pubkey))
      throw new Error(
        `It is still in its attention channel: ${left.error ?? "the change failed"}`,
      );
  }

  memberships(pubkey: string) {
    return this.liveRows(pubkey).map((member) => ({
      key: member.key,
      origin: originOf(member.relay) ?? member.relay,
      connected: !!this.bindingOf(member),
      ...(member.deleting && { deleting: true as const }),
    }));
  }
  async forget(key: AgentKey) {
    const native = this.native;
    const member = this.liveMember(key);
    if (!native || !member) throw new Error("No such agent on this device");
    if (!member.deleting)
      throw new Error("Only an agent whose Delete started can be forgotten");
    await native.holdRemoval(member);
    try {
      await native.remove(member);
      this.setArchiveUnchecked(key, false);
      this.unlist(originOf(member.relay) ?? "", member.pubkey);
      await native.forget(member);
      await forgetConversationInstructions(this.storage, member.key);
      await forgetConversationSections(this.storage, member.key);
    } finally {
      await native.releaseRemoval(member);
    }
    await this.refresh();
    if (!this.liveRows(member.pubkey).length) forgetDefaultAgent(member.pubkey);
    // So the community's agent choices no longer offer it.
    await this.bindingOf(member)?.session.agentChoices.refresh(true, {
      fresh: true,
    });
  }

  joinable() {
    const binding = this.bound.get(this.selectedOrigin() ?? "")?.binding;
    if (!binding) return [];
    const here = new Set(
      this.liveRows()
        .filter((member) => originOf(member.relay) === binding.origin)
        .map((member) => member.pubkey),
    );
    const shown = new Map<string, Agent>();
    for (const member of this.liveRows()) {
      if (!originOf(member.relay)) continue;
      const { pubkey } = member;
      if (here.has(pubkey) || member.deleting || !ownedBy(member, binding))
        continue;
      // By its home, where it has one; else the first community it is in.
      if (shown.has(pubkey) && member.key !== pubkey) continue;
      shown.set(pubkey, this.view(member, this.recordOf(member)));
    }
    return [...shown.values()];
  }
  async join(key: AgentKey): Promise<Ported> {
    const native = this.native;
    if (!native) throw new Error("Agents run only in the desktop app");
    const source = this.liveMember(key);
    if (!source) throw new Error("No such agent on this device");
    const { pubkey, name, picture } = source;
    if (source.deleting) throw new Error(`${name} is being deleted`);
    const binding = this.selectedBinding();
    const { origin } = binding;
    if (!ownedBy(source, binding))
      throw new Error(`${name} belongs to another account`);
    if (
      this.liveRows(pubkey).some((member) => originOf(member.relay) === origin)
    )
      throw new Error(`${name} is already here`);
    // Native gives the row it adds its home, the source's.
    const target = agentKey(pubkey, origin, homeOf(source));
    // A cleanup still running from its leaving here must not touch it now.
    await this.reclaim(target);
    try {
      // A picture in its community's media is fetched there and uploaded
      // here; any other is a URL both can show.
      const media =
        picture?.startsWith(`${relayOrigin(source.relay)}/media/`) && picture;
      // An animated avatar's `#buzz-anim=` fragment is display's, not the blob's.
      const image = media
        ? await native
            .media(source, media.split("#", 1)[0] ?? media)
            .catch((error: unknown) => {
              console.warn(`Agent ${name} picture was not fetched`, error);
              return undefined;
            })
        : undefined;
      const joined = await native.join(
        pubkey,
        source.relay,
        relayOrigin(origin),
        media ? undefined : picture,
      );
      const notes: string[] = [];
      if (media)
        try {
          if (!image?.data) throw new Error("Not an image an agent can show");
          const { url } = await native.upload(joined, image.data, image.type);
          await native.setPicture(joined, url);
        } catch (error) {
          console.warn(`Agent ${name} picture was not copied`, error);
          notes.push(
            `${name}'s picture didn't come over. Choose one in its settings.`,
          );
        }
      // Its listing here is written new, for this membership.
      this.unlist(origin, pubkey);
      await this.refresh();
      const agent = this.agent(target) ?? this.find(pubkey);
      if (!agent) throw new Error(`${name} was added but isn't shown yet`);
      await this.unarchiveHere(agent, binding, notes);
      return { agent, notes };
    } finally {
      this.reclaiming.delete(target);
    }
  }
  async ensure(pubkey: string): Promise<void> {
    const native = this.native;
    if (!native) throw new Error("Agents run only in the desktop app");
    const { origin } = this.selectedBinding();
    const member = this.liveRows(pubkey).find(
      (row) => originOf(row.relay) === origin,
    );
    if (!member) throw new Error("That agent is not in this community");
    await native.publishProfile(member);
  }
  leave(key: AgentKey): Promise<void> {
    const running = this.leaving.get(key);
    if (running) return running;
    const work = this.leaveHere(key).finally(() => this.leaving.delete(key));
    this.leaving.set(key, work);
    return work;
  }
  /** Takes it out of one community, as Delete does, and keeps its key and
   * settings for its others. Its conversations stay on this device, so they
   * come back if it is added again; what it paid attention to there does not. */
  private async leaveHere(key: AgentKey) {
    const native = this.native;
    if (!native) throw new Error("Agents run only in the desktop app");
    const member = this.liveMember(key);
    if (!member) throw new Error("No such agent on this device");
    const { pubkey, name } = member;
    if (
      !this.liveRows(pubkey).some(
        (other) => other.key !== key && !other.deleting,
      )
    )
      throw new Error(
        `This is ${name}'s last community. Delete it to remove it here.`,
      );
    // Saved first, so neither a relaunch nor another copy runs it there again.
    await native.beginLeave(member);
    await this.refresh();
    const departed = await this.depart(member);
    if (departed !== "done")
      throw new Error(
        `Couldn't finish removing ${name} from ${hostOf(member)}; it's stopped there, but may still appear in some channels.${departed === "offline" ? " That community isn't connected." : departed.failed ? ` ${sentence(departed.failed)}` : ""} Try again.`,
      );
    // Its home record keeps the agent's settings, but not what it paid
    // attention to there.
    if (key === pubkey)
      await this.change(key, (saved) => {
        if (!saved) return null;
        const {
          skipped: _,
          timers: __,
          attentionEnabled: ___,
          attentionStorage: ____,
          ...rest
        } = saved;
        return { ...rest, attention: {} };
      });
    await this.refresh();
  }

  async unarchive(key: AgentKey): Promise<string | undefined> {
    const identity = this.liveMember(key);
    const binding = identity && this.bindingOf(identity);
    if (!binding)
      throw new Error("Its community isn't connected. Try again once it is.");
    const done = await unarchive(binding.session.archives, identity.pubkey);
    this.setArchiveUnchecked(key, false);
    this.update();
    this.notify();
    return done ? undefined : stillArchived(identity.name);
  }

  /** Has a hosted agent's provider remove it, then takes it out of the
   * community as Delete does for one here. Its record goes last, so a failure
   * leaves it listed for Delete to be tried again. */
  private removeHosted(pubkey: string) {
    if (
      this.state.agents.some(
        (agent) => agent.pubkey === pubkey && agent.place === "elsewhere",
      )
    )
      throw new Error("Delete it on the device that runs it");
    return this.exclusive(pubkey, async () => {
      const { agent, remote, origin, binding } = this.hostedListing(pubkey);
      this.strand(binding.scope, pubkey);
      const { signal } = binding.controller;
      const owner = this.consent(agent, binding);
      // Archived before its provider removes it, which can't be undone, so
      // nothing offers it once it is gone. A retry finds it archived.
      let archive: "archived" | "skipped" | "unprofiled";
      try {
        // An unfinished setup's provider may never have published its profile.
        archive = await archiveAgent(
          binding.session,
          pubkey,
          signal,
          owner,
          !!agent.unfinished,
        );
      } catch (error) {
        console.warn(`Agent ${agent.name} was not archived`, error);
        throw new Error(
          error instanceof UnattestedProfile
            ? `Couldn't delete ${agent.name} because this community can't verify that you own it. Ask a community admin to remove it.`
            : `Couldn't delete ${agent.name} from this community. Try again.`,
        );
      }
      try {
        // Only an unfinished setup is listed here without its provider.
        if (!remote) throw new Error("its plugin isn't installed in this app");
        await remote.remove({ pubkey, community: agent.relay, signal });
      } catch (error) {
        console.warn(`Agent ${agent.name} was not removed`, error);
        const detail = message(error).replace(/\.$/, "");
        // A disconnect aborts it; that is no failure of its provider's.
        const strands =
          !signal.aborted && this.bound.get(origin)?.binding === binding;
        const next = strands
          ? "Try deleting it again, or remove it from Buzz anyway."
          : "Try deleting it again.";
        const running = agent.unfinished ? "" : " It may still be running.";
        const stranded =
          archive === "archived"
            ? `${agent.name} was hidden in this community, but couldn't be ${agent.unfinished ? "deleted remotely" : "shut down"}: ${detail}.${running} ${next}`
            : `Couldn't delete ${agent.name}: ${detail}.${running} ${next}`;
        if (strands) this.strand(binding.scope, pubkey, stranded);
        throw new Error(stranded);
      }
      await this.dropHosted(agent, origin, binding, owner);
      await this.handOnHosted(agent, binding);
    });
  }
  removeFromBuzz(key: AgentKey) {
    const pubkey = pubkeyOf(key);
    return this.exclusive(pubkey, async () => {
      const { agent, origin, binding } = this.hostedListing(pubkey);
      if (!this.stranded.get(binding.scope)?.has(pubkey))
        throw new Error(`Delete ${agent.name} first`);
      try {
        await this.dropHosted(
          agent,
          origin,
          binding,
          this.consent(agent, binding),
        );
      } catch (error) {
        console.warn(`Agent ${agent.name} was not removed from Buzz`, error);
        throw new Error(
          `${agent.name} wasn't removed from Buzz: ${message(error).replace(/\.$/, "")}. Try again.`,
        );
      }
      await this.handOnHosted(agent, binding);
    });
  }
  /** Only an owner proves ownership with a proof issued now. Its key is its
   * provider's, so a profile that lacks one can't be republished. */
  private consent(
    agent: Pick<Agent, "owner">,
    binding: Pick<Binding, "viewer">,
  ): OwnerConsent | undefined {
    return agent.owner === binding.viewer
      ? { issue: this.authorize }
      : undefined;
  }
  /** Takes a hosted agent its provider no longer holds out of its community
   * and this device. Its record goes last, so a failure leaves it listed for
   * Delete to be tried again. */
  private async dropHosted(
    agent: Agent,
    origin: string,
    binding: Binding,
    owner: OwnerConsent | undefined,
  ) {
    const { pubkey } = agent;
    const { signal } = binding.controller;
    // Before its record goes, so a failure leaves it listed to Delete again.
    await unshare(binding.session, binding.viewer, pubkey, signal);
    // An unfinished one may have published its profile before setup failed.
    await removeRelayAgent(
      binding.session,
      binding.viewer,
      pubkey,
      signal,
      owner,
      !!agent.unfinished,
    );
    this.unlist(origin, pubkey);
    await this.writeUnfinished(
      this.unfinished.filter((setup) => setup.pubkey !== pubkey),
    );
    this.strand(binding.scope, pubkey);
  }
  private async handOnHosted({ name, pubkey }: Agent, binding: Binding) {
    try {
      await handOnMainAgent(binding.session, pubkey);
    } catch {
      throw new Error(
        `${name} was deleted, but Buzz couldn't clear it as your Bestie. Open Bestie to choose another.`,
      );
    }
  }
  protected async exclusive<T>(pubkey: string, step: () => Promise<T>) {
    if (this.busy.has(pubkey))
      throw new Error("Wait for the agent's last change to finish");
    this.busy.add(pubkey);
    try {
      return await step();
    } finally {
      this.busy.delete(pubkey);
    }
  }
}
