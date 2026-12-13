// AgentsService methods: retype. A layer of the class in service.ts.
import { isSynced } from "./agent-start";
import type { ConfigBase, Side } from "./community-config";
import {
  onRecommended,
  pickRecommendedSurely,
  recommendationFinal,
  recommendedCandidates,
  withRecommended,
} from "./recommended";
import type { AgentIdentity } from "./native";
import { pubkeyOf, type AgentKey } from "./membership";
import type { RegisteredAgentType, RetypePreview } from "./types";
import {
  runnersOf,
  type Member,
  settingsType,
  saveProblem,
  type RetypePlan,
} from "./service-helpers";
import { AgentsServiceSave } from "./service-save";

export abstract class AgentsServiceRetype extends AgentsServiceSave {
  async retype(
    key: AgentKey,
    type: string,
    change?: Readonly<{ config: unknown }>,
    base?: ConfigBase,
    onRevision?: (side: Side, revision: string) => void,
  ) {
    return this.changeType(
      key,
      type,
      ({ adopted }) => (change ? change.config : adopted),
      { reviewed: !!change, base, onRevision },
    );
  }
  /** `retype`, with the new type's config from the plan made inside the
   * change; `configure` may throw to leave the type as it is. A reviewed
   * change saves against the `base` its editor opened. */
  private async changeType(
    key: AgentKey,
    type: string,
    configure: (plan: RetypePlan) => unknown,
    {
      reviewed = false,
      base,
      onRevision,
    }: Readonly<{
      reviewed?: boolean;
      base?: ConfigBase | undefined;
      onRevision?: ((side: Side, revision: string) => void) | undefined;
    }> = {},
  ) {
    const identity = this.liveMember(key);
    if (!this.native || !identity)
      throw new Error("No such agent on this device");
    this.refuseUnfinishedRemoval(key);
    const kinds = new Map(this.types().map((kind) => [kind.key, kind]));
    const kind = kinds.get(type);
    if (!kind) throw new Error("That agent type is not available");
    if (kind.remote)
      throw new Error("A hosted provider cannot take over a local agent key");
    await this.checkExecutionType(identity.pubkey, type);
    if (type === identity.type) return [];
    this.refuseWhileMoving(identity);
    const retyped = async () => {
      // Its home can move its settings in while custody is claimed.
      this.refuseWhileMoving(identity);
      const plan = this.retypePlan(identity, kinds.get(identity.type), kind);
      const config = configure(plan);
      if (base && reviewed && "instructions" in base)
        await this.saveSynced(
          identity,
          config as object,
          base,
          onRevision,
          "instructions",
        );
      // Its other devices take the type its synced settings name.
      await this.publishType(
        identity,
        type,
        config as object,
        base,
        onRevision,
      );
      await this.applyType(identity, type, config);
      return plan.preview.dropped;
    };
    return runnersOf(this).retype(key, identity.name, () =>
      this.typeChange(identity, retyped),
    );
  }
  /** Runs a change of `identity`'s type once its home's attach in flight
   * settles, with no attach of it anywhere until the change ends. */
  protected async typeChange<T>(
    identity: AgentIdentity,
    change: () => Promise<T>,
  ): Promise<T> {
    const { pubkey } = identity;
    if (this.retyping.has(pubkey))
      throw new Error(`${identity.name}'s provider is already changing`);
    this.retyping.add(pubkey);
    try {
      const home = this.communityConfigs.get(this.configHome(identity));
      const retireThenChange = async () => {
        const previous = this.types().find(
          (type) => type.key === identity.type,
        );
        if (identity.protection && !previous?.retire)
          throw new Error(
            "The protected runtime cannot safely change its type",
          );
        for (const member of this.identities)
          if (member.pubkey === pubkey && !member.deleted)
            await previous?.retire?.(member.key);
        return change();
      };
      return await (home
        ? home.exclusive(pubkey, retireThenChange)
        : retireThenChange());
    } finally {
      this.retyping.delete(pubkey);
      // Attaches it with the type it has now.
      this.update();
    }
  }
  /** Saves synced settings as `type`'s, unless they already are. */
  private async publishType(
    identity: AgentIdentity,
    type: string,
    config: object,
    base?: ConfigBase,
    onRevision?: (side: Side, revision: string) => void,
  ) {
    await this.checkExecutionType(identity.pubkey, type);
    const settings = this.configBinding(identity).settings;
    if (!settings || !isSynced(this.configStore, settings)) return;
    const head = this.configStore.state(settings.subject).head;
    if (base && (head?.id ?? null) !== (base.settings ?? null))
      throw new Error("The agent’s settings changed while changing harnesses.");
    if (head && settingsType(head) === type) return;
    const live = this.communityConfigs.get(this.configHome(identity));
    if (!live) throw new Error("Connect to the community to change its type");
    const saved = await live.save(
      this.configAgent({ ...identity, type }, config),
      config,
      { settings: head?.id ?? null },
    );
    const result = saved.settings;
    if (result?.status !== "saved")
      throw new Error(
        result
          ? saveProblem(result)
          : "This agent's config isn't synced here yet; try again",
      );
    onRevision?.("settings", result.head.id);
  }
  /** Makes the agent `type` here with `config`, as its type's change saves. */
  private async applyType(
    identity: AgentIdentity,
    type: string,
    config: unknown,
  ) {
    await this.checkExecutionType(identity.pubkey, type);
    const native = this.native;
    if (!native) throw new Error("No such agent on this device");
    const { pubkey } = identity;
    await native.setType(pubkey, type);
    try {
      await this.change(
        pubkey,
        (saved) => ({ ...(saved ?? this.settingsOf(identity)), config }),
        // Shown with its new type, only once its config is saved.
        () => {
          this.identities = this.identities.map((saved) =>
            saved.pubkey === pubkey ? { ...saved, type } : saved,
          );
        },
      );
    } catch (error) {
      try {
        await native.setType(pubkey, identity.type);
      } catch (rollback) {
        throw new AggregateError(
          [error, rollback],
          `Could not save or restore ${identity.name}'s provider`,
        );
      }
      throw error;
    }
    await this.refresh();
  }
  /** Another device changed the agent's type: its synced settings name the
   * new one, which this device takes too when it has it. So does the device
   * that saved them when its own change failed after. Each head is tried
   * once, and once more after a run of the agent ends (`retakeType`); a type
   * this device doesn't have shows as its start's problem, and its settings
   * can't be saved here meanwhile. */
  protected followType(identity: Member) {
    const settings = this.configBinding(identity).settings;
    if (settings?.mode !== "synced") return;
    const head = this.configStore.state(settings.subject).head;
    const type = head && settingsType(head);
    if (
      !head ||
      !type ||
      type === identity.type ||
      this.followedType.get(identity.pubkey) === head.id ||
      runnersOf(this).transitioning(identity.key) ||
      // The change running now calls `update` as it ends.
      this.retyping.has(identity.pubkey)
    )
      return;
    const kind = this.types().find((candidate) => candidate.key === type);
    if (!kind || kind.remote) return;
    this.followedType.set(identity.pubkey, head.id);
    const failed = (error: unknown) =>
      console.warn(`Agent ${identity.name} didn't take its new type`, error);
    const { adopted } = this.retypePlan(
      identity,
      this.types().find((candidate) => candidate.key === identity.type),
      kind,
    );
    const exclusive = () =>
      this.typeChange(identity, () => this.applyType(identity, type, adopted));
    // The copy that runs it holds its runners while its type changes.
    void (
      runnersOf(this).runs(identity.key)
        ? runnersOf(this).retype(identity.key, identity.name, exclusive)
        : exclusive()
    ).catch(failed);
  }

  /** A run of the agent ended: a type it couldn't take, as while it was
   * answering, is tried once more. */
  protected retakeType(key: AgentKey) {
    // Its home membership follows its type for every community.
    const identity = this.liveMember(pubkeyOf(key));
    if (identity && this.followedType.delete(identity.pubkey))
      this.followType(identity);
    if (identity) this.followRecommendedHarness(identity);
  }

  /** An agent on Automatic that this copy runs moves, once per launch, to the
   * harness of the first recommended candidate ready on this computer, up or
   * down the list, by the same change as a harness picked in Identity, and
   * stays on Automatic; not while a check ahead of that one didn't answer. It
   * waits while it is answering or its settings or type are changing, and
   * stays put when the change would drop or reset a setting of its own. */
  protected followRecommendedHarness(identity: Member) {
    const { key, pubkey } = identity;
    if (
      key !== pubkey ||
      identity.deleting ||
      this.harnessChecked.has(pubkey) ||
      // Only the copy that holds the agent changes it, so two never do.
      !runnersOf(this).runs(key) ||
      runnersOf(this).transitioning(key) ||
      runnersOf(this).answering(key) ||
      this.retyping.has(pubkey) ||
      // Every harness plugin is registered, and a bundled one has given
      // this launch's setup, before the pick.
      !(this.ctx.pluginStatus.settled?.() ?? true) ||
      !recommendationFinal()
    )
      return;
    const source = this.types().find((type) => type.key === identity.type);
    // Nothing to follow: a build that recommends nothing.
    if (!source?.recommends || source.remote || !recommendedCandidates().length)
      return;
    const saved = this.settingsOf(identity);
    const editor = this.editorConfig(identity, saved.config as object);
    // Wait for its synced settings, and for a type they name to be taken.
    if (editor?.problem) return;
    const binding = this.configBinding(identity).settings;
    const head =
      binding?.mode === "synced"
        ? this.configStore.state(binding.subject).head
        : undefined;
    const named = head && settingsType(head);
    if (named && named !== identity.type) return;
    // Nor while its settings move to the community or wait for it to connect,
    // which would fail the change after it stopped the agent's sessions.
    try {
      this.refuseWhileMoving(identity);
    } catch {
      return;
    }
    if (
      binding &&
      isSynced(this.configStore, binding) &&
      !this.communityConfigs.get(this.configHome(identity))
    )
      return;
    const members = this.identities.filter(
      (member) => member.pubkey === pubkey && !member.deleted,
    );
    // Turns the app left working at its last quit resume on its harness.
    if (
      members.some(
        (member) =>
          Object.keys(runnersOf(this).interruptedTurns(member.key)).length > 0,
      )
    )
      return;
    this.harnessChecked.add(pubkey);
    if (
      !onRecommended(editor?.config ?? saved.config) ||
      // A plugin execution target runs it elsewhere, not on this computer.
      members.some((member) => this.executions.read(member.key))
    )
      return;
    if (!this.harnessPick) {
      const pick = pickRecommendedSurely(this.types());
      this.harnessPick = pick;
      void pick.then(
        (found) => {
          if (this.harnessPick === pick) this.harnessPick = undefined;
          if (found !== "unsure" || this.harnessUnsureLogged) return;
          this.harnessUnsureLogged = true;
          console.info(
            "Agents on Automatic keep their harness this launch: a recommended harness's check didn't answer",
          );
        },
        () => {
          if (this.harnessPick === pick) this.harnessPick = undefined;
        },
      );
    }
    const from = identity.type;
    /** Why `kind` can't take the agent over as planned, if it can't. */
    const refusal = (
      kind: RegisteredAgentType,
      { record, adopted, preview }: RetypePlan,
    ) => {
      // Taken off Automatic, by an edit here or another device's, meanwhile.
      if (!onRecommended(record.config)) return "it left Automatic";
      // Nor once a plugin execution target is bound to it meanwhile.
      if (
        this.identities.some(
          (member) =>
            member.pubkey === pubkey &&
            !member.deleted &&
            this.executions.read(member.key),
        )
      )
        return "it runs on an execution target now";
      const agent = this.agent(key);
      if (!agent) return "it isn't loaded here";
      if (
        preview.dropped.length ||
        preview.settings.length ||
        source.sessionControls?.scope({ ...agent, config: record.config }) !==
          kind.sessionControls?.scope({
            ...agent,
            type: kind.key,
            config: adopted,
          })
      )
        return "moving would reset a setting of its own";
      return undefined;
    };
    void this.harnessPick
      .then(async (pick) => {
        const now = this.liveMember(key);
        // Unsure which candidate is first: next launch asks again.
        const kind = pick === "unsure" ? undefined : pick?.type;
        if (
          !now ||
          now.deleting ||
          !kind ||
          kind.key === now.type ||
          now.type !== from ||
          (now.protection && !kind.protection)
        )
          return;
        // Checked before the change, which retires its sessions first, and
        // again inside it.
        const reason = refusal(kind, this.retypePlan(now, source, kind));
        if (reason)
          return console.info(
            `An agent on Automatic kept its harness: ${reason}`,
          );
        await this.changeType(key, kind.key, (plan) => {
          const late = refusal(kind, plan);
          if (late) throw new Error(late);
          return withRecommended(plan.adopted as object);
        });
        console.info(
          `An agent on Automatic moved from ${from} to ${kind.key}, the recommended harness ready here`,
        );
      })
      .catch(() => {
        // One that started answering meanwhile is tried again when it's done.
        if (runnersOf(this).answering(key)) this.harnessChecked.delete(pubkey);
        // Its errors can name the agent; this line names nothing.
        console.warn("An agent on Automatic kept its harness this launch");
      });
  }

  previewRetype(key: AgentKey, type: string): RetypePreview {
    const identity = this.liveMember(key);
    if (!this.native || !identity)
      throw new Error("No such agent on this device");
    const kinds = new Map(this.types().map((kind) => [kind.key, kind]));
    const kind = kinds.get(type);
    if (!kind) throw new Error("That agent type is not available");
    if (kind.remote)
      throw new Error("A hosted provider cannot take over a local agent key");
    if (type === identity.type)
      return {
        config: this.settingsOf(identity).config,
        moved: [],
        dropped: [],
        settings: [],
      };
    return this.retypePlan(identity, kinds.get(identity.type), kind).preview;
  }
}
