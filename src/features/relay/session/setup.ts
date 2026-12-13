import { npubEncode } from "nostr-tools/nip19";
import { templateAgentChoices } from "../../agents/choices";
import { parseLineup } from "../../channel-templates/model";
import {
  namedSetup,
  type ChannelCreationNames,
} from "../../channel-templates/named";
import {
  createChannelSetup,
  type ChannelCreationInput,
} from "../../channel-templates/setup";
import { canonicalDetailsName } from "../channel-details-protocol";
import { transportPartition } from "../partition";
import { RelaySessionWorkspaces } from "./workspaces";

/** Channel setup notices and named channel creation. */
export abstract class RelaySessionSetup extends RelaySessionWorkspaces {
  protected notifySetup() {
    const { setupListeners } = this;
    return setupListeners.forEach((listener) => {
      listener();
    });
  }

  // Create's preflight has just read sidebar preferences. Placement re-reads
  // only once that read no longer stands (failed or cleared); another refresh
  // in flight leaves it writable. So placement normally projects before the
  // new channel first lists.
  protected async settledPreferences() {
    const { sidebarPreferences } = this;

    if (!sidebarPreferences.queries.writable)
      await sidebarPreferences.queries.refresh();
  }

  /** Builds `channelSetup`; the constructor calls it in its original place. */
  protected createChannelSetup() {
    const {
      transport,
      writes,
      lifetime,
      channelWrites,
      verified,
      channelKit,
      agentChoices,
      sidebarPreferences,
      channels,
    } = this;
    const store = this;
    return transport && writes && transport.channelKit
      ? createChannelSetup({
          scope: transportPartition(transport),
          outbox: writes.outbox,
          local: writes.local,
          signal: lifetime.signal,
          changed: this.notifySetup.bind(this),
          create: (id, input, active) =>
            channelWrites.createChannel(
              id,
              input.name,
              input.visibility,
              input.description,
              input.ttlSeconds,
              active,
              {
                labels: input.labels,
                system: input.system,
                migration: input.migration,
              },
            ),
          delivered: (id, active) =>
            channelWrites.delivered(
              id,
              active,
              false,
              !!active && !channelWrites.failed(id),
            ),
          confirm: async (id) => {
            await channelWrites.delivered(id, undefined, false, false);
            if (
              !(
                await verified.read(
                  [{ ids: [id], limit: 1, consistency: "strong" }],
                  { signal: lifetime.signal, fresh: true },
                )
              ).some((event) => event.id === id)
            )
              throw new Error("Setup is awaiting exact relay confirmation");
          },
          refresh: (id, member, input) =>
            channelWrites.refresh(id, { member, system: input.system }, false),
          canvasHead: async (id) => (await channelKit.canvas.read(id))?.id,
          async preflight(input) {
            store.checkDetails(input);
            if (!channelWrites.available)
              throw new Error("Channel creation is unavailable");
            const setup = input.setup;
            if (!setup) return;
            parseLineup({ ...setup, teamIds: [] });
            if (
              (setup.starred !== undefined &&
                typeof setup.starred !== "boolean") ||
              (setup.starred && !!setup.groupId) ||
              typeof setup.groupId !== "string" ||
              setup.groupId.length > 256 ||
              (setup.groupId !== "" && !setup.groupId.trim()) ||
              typeof setup.templateId !== "string" ||
              (setup.templateId !== "" &&
                !/^[a-zA-Z0-9_-]{1,128}$/.test(setup.templateId))
            )
              throw new Error("Invalid template or group selection");
            if (setup.canvas && !channelKit.canvas.available)
              throw new Error("Canvas writing is unavailable");
            if (setup.agents.length && !writes.outbox.supports(9000))
              throw new Error("Agent membership is unavailable");
            // These independent checks share the critical path, not a dependency.
            // Native teams never consume the legacy inventory as a fallback.
            await Promise.all([
              ...(setup.agents.length
                ? [agentChoices.refresh("templates")]
                : []),
              ...(setup.groupId || setup.starred
                ? [sidebarPreferences.queries.refresh()]
                : []),
            ]);
            lifetime.signal.throwIfAborted();
            if (setup.agents.length) {
              const choices = agentChoices.snapshot();
              if (choices.archives.status !== "ready")
                throw new Error(
                  "Agent archive state is unavailable; refresh before creating this lineup",
                );
              if (choices.templates.status !== "ready")
                throw new Error(
                  choices.templates.error ??
                    "Agent inventory is unavailable; refresh before creating this lineup",
                );
              // Re-read the shared selection after awaits; process status is not eligibility.
              const available = new Set(
                templateAgentChoices(choices, channels.queries.list()).map(
                  (a) => a.pubkey,
                ),
              );
              const unavailable = setup.agents.filter(
                (key) => !available.has(key),
              );
              if (unavailable.length)
                throw new Error(
                  `Selected agents are unavailable in this community: ${unavailable.map(npubEncode).join(", ")}. Refresh agents or remove them before creating the channel.`,
                );
            }
            if (setup.starred && !sidebarPreferences.queries.starWritable)
              throw new Error(
                "Favorites placement is unavailable; refresh your sidebar before creating the channel",
              );
            if (setup.groupId) {
              const state = sidebarPreferences.queries.snapshot();
              if (
                !sidebarPreferences.queries.writable ||
                !state.data?.sections.some((g) => g.id === setup.groupId)
              )
                throw new Error(
                  "The destination group is unavailable; refresh your sidebar before creating the channel",
                );
            }
          },
          async star(id) {
            await store.settledPreferences();
            if (!sidebarPreferences.queries.starWritable)
              throw new Error(
                "Favorites placement is unavailable; keep the partial channel and add it to Favorites separately",
              );
            if (
              sidebarPreferences.queries.snapshot().data?.starred.includes(id)
            )
              return;
            await sidebarPreferences.queries.setStar(id, true);
          },
          async place(id, groupId) {
            await store.settledPreferences();
            const state = sidebarPreferences.queries.snapshot();
            if (
              !sidebarPreferences.queries.writable ||
              !state.data?.sections.some((g) => g.id === groupId)
            )
              throw new Error(
                "The destination group changed or is unavailable; keep the partial channel and choose its group separately",
              );
            if (state.data.assignments[id] === groupId) return;
            await sidebarPreferences.queries.assign(id, groupId);
          },
        })
      : undefined;
  }

  protected checkDetails(input: ChannelCreationInput) {
    if (
      !canonicalDetailsName(input.name) ||
      [...canonicalDetailsName(input.name)].length > 120 ||
      (input.description && [...input.description].length > 1000) ||
      !["open", "private"].includes(input.visibility) ||
      (input.ttlSeconds !== undefined &&
        (!Number.isInteger(input.ttlSeconds) ||
          input.ttlSeconds <= 0 ||
          input.ttlSeconds > 2_147_483_647))
    )
      throw new Error(
        "Check the channel name, description, privacy and duration before creating it",
      );
  }

  protected abandon() {
    const { writes } = this;

    const attempt = this.unconfirmed;
    this.unconfirmed = undefined;
    if (attempt) void writes?.outbox.dismiss(attempt.operation).catch(() => {});
  }

  protected createNamed(input: ChannelCreationInput & ChannelCreationNames) {
    const { channelSetup, naming, options } = this;

    const { section, template, ...rest } = input;
    if (rest.setup)
      throw new Error("Pass setup, or section and template, not both.");
    if (!channelSetup)
      throw new Error("Template setup is unavailable on this host");
    // Checked first, so a request the key can't tell apart from a valid one
    // (null, NaN) rejects on its own instead of sharing its create.
    this.checkDetails(rest);
    const named = (value: unknown) =>
      value === undefined || (typeof value === "string" && !!value.trim());
    const { system, migration } = rest;
    const labels = Array.isArray(rest.labels)
      ? Array.from(rest.labels)
      : rest.labels;
    if (
      !named(section) ||
      !named(template) ||
      (labels !== undefined &&
        (!Array.isArray(labels) ||
          labels.some((label) => typeof label !== "string"))) ||
      (system !== undefined && system !== true) ||
      (migration !== undefined && typeof migration !== "string") ||
      (rest.description !== undefined && typeof rest.description !== "string")
    )
      throw new Error("Check the channel's section, template and labels");
    const copied = { ...rest, ...(labels ? { labels } : {}) };
    const key = JSON.stringify([
      canonicalDetailsName(input.name),
      input.visibility,
      input.description,
      input.ttlSeconds,
      copied.labels,
      system,
      migration,
      section,
      template,
    ]);
    let pending = naming.get(key);
    if (!pending) {
      pending = (async () =>
        this.channelCreation.create({
          ...copied,
          setup: await namedSetup(this.session, options.agentChoices, {
            section,
            template,
          }),
        }))().finally(() => naming.delete(key));
      naming.set(key, pending);
    }
    return pending;
  }
}
