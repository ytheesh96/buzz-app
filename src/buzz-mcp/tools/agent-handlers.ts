import type { AgentSettingsProposal } from "../../features/agents/settings-proposal";
import type { Handler } from "./actions";
import {
  MIN_COMPACT_AT,
  compactAt as parseCompactAt,
} from "../../features/agents/compact-at";
import type { RelayEvent } from "../../features/relay/events";
import buzzHelp from "../../../docs/buzz-help.md?raw";
import { proposedPicture, rootOf } from "./format";
import { required, text, unseen } from "./args";
import { soloChannelMetadata } from "../../features/relay/discovery";

/** The agent tools' handlers: the guide, agent drafts and reads, teams and self-handoff. */
export const AGENT_HANDLERS: Readonly<Record<string, Handler>> = {
  async buzz_help() {
    return buzzHelp.trim();
  },
  async agent_types({ client }) {
    if (!client.agentTypes)
      throw new Error("Agent creation is unavailable on this host");
    return JSON.stringify(await client.agentTypes());
  },
  async agent_create({ client }, args) {
    if (!client.createAgent)
      throw new Error("Agent creation is unavailable on this host");
    const type = text(args.type)?.trim();
    const name = text(args.name)?.trim();
    if (!type || !name) throw new Error("type and name are required");
    const instructions = text(args.instructions);
    const picture = proposedPicture(client, args.picture);
    return JSON.stringify(
      await client.createAgent({
        type,
        name,
        ...(instructions && { instructions }),
        ...(picture && { picture }),
      }),
    );
  },
  async self_handoff(tools, args) {
    const { client, context } = tools;
    if (!client.handoff) throw new Error("Self-handoff is unavailable here");
    const channel = required(args, "channel");
    const body = text(args.text);
    if (!body) throw new Error("text is required.");
    const thread = text(args.thread);
    const [metadata, event] = await Promise.all([
      tools.metadata(channel),
      thread ? tools.event(thread) : undefined,
    ]);
    if (!metadata) throw unseen(channel);
    if (
      event &&
      !event.tags.some(([name, value]) => name === "h" && value === channel)
    )
      throw new Error(`${thread} is not in ${channel}.`);
    // A harness takes a wake with no thread only in a Solo chat.
    if (!event && !soloChannelMetadata(metadata as RelayEvent))
      throw new Error("thread is required outside a Solo chat.");
    const same = channel === context.channel;
    const task =
      event &&
      ((same && !!context.sourceRoot && event.id === context.root) ||
        client.isTaskThread?.(channel, event.id));
    const root = event && (task ? event.id : rootOf(event));
    // A conversation with no thread is the whole channel, unless the host
    // says this channel's threads have sessions of their own.
    const rootless = same && !context.root && !context.wholeChannel;
    const apart = rootless ? client.threadsApart?.(channel) : undefined;
    const whole =
      !task && (context.wholeChannel || (!context.root && apart !== true));
    if (same && (whole || root === context.root))
      throw new Error(
        rootless && client.threadsApart && apart === undefined
          ? "That is this conversation for now: this channel has not loaded here yet, so its threads cannot be told apart from it. Try again shortly."
          : "That is this conversation.",
      );
    const { channel: from, root: fromRoot } = context;
    client.handoff({
      channel,
      ...(root && { root }),
      text: body,
      from: {
        ...(from && { channel: from }),
        ...(fromRoot && { root: fromRoot }),
      },
    });
    return `Queued self-handoff to ${channel}${root ? `, thread ${root}` : ""}. No message was posted. Execution has not been confirmed.`;
  },
  async agent_update({ client }, args) {
    if (!client.updateAgent)
      throw new Error("Agent changes are unavailable on this host");
    const agent = text(args.agent);
    if (!agent) throw new Error("agent is required");
    const name = text(args.name);
    const type = text(args.type);
    // Empty instructions propose clearing them.
    const {
      instructions,
      model,
      effort,
      scope,
      workspace,
      voice,
      apps,
      compactAt,
    } = args;
    for (const [key, value] of Object.entries({
      model,
      effort,
      workspace,
      voice,
    })) {
      if (value !== undefined && typeof value !== "string")
        throw new Error(`${key} must be a string`);
    }
    if (
      scope !== undefined &&
      scope !== "thread" &&
      scope !== "channel" &&
      scope !== "community"
    )
      throw new Error("scope must be thread, channel or community");
    if (apps !== undefined && typeof apps !== "boolean")
      throw new Error("apps must be a boolean");
    if (
      compactAt !== undefined &&
      compactAt !== "" &&
      !parseCompactAt(compactAt)
    )
      throw new Error(
        `compactAt must be a token count string in multiples of 1000 from ${MIN_COMPACT_AT}, or empty for the harness default`,
      );
    const settings: AgentSettingsProposal = {
      ...(typeof model === "string" && { model: model.trim() }),
      ...(typeof effort === "string" && { effort: effort.trim() }),
      ...(scope !== undefined && { scope }),
      ...(typeof workspace === "string" && { workspace }),
      ...(typeof voice === "string" && { voice: voice.trim() }),
      ...(typeof apps === "boolean" && { apps }),
      ...(typeof compactAt === "string" && { compactAt }),
    };
    const picture = proposedPicture(client, args.picture);
    return JSON.stringify(
      await client.updateAgent({
        agent,
        ...(name && { name }),
        ...(type && { type }),
        ...(typeof instructions === "string" && { instructions }),
        ...(Object.keys(settings).length && { settings }),
        ...(picture && { picture }),
      }),
    );
  },
  async agent_read({ client }, args) {
    if (!client.readAgents)
      throw new Error("Agent reads are unavailable on this host");
    return JSON.stringify(await client.readAgents(text(args.agent)));
  },
  async team_read({ client }, args) {
    if (!client.readTeams)
      throw new Error("Team reads are unavailable on this host");
    return JSON.stringify(await client.readTeams(text(args.team)));
  },
  async team_update({ client }, args) {
    if (!client.updateTeam)
      throw new Error("Team changes are unavailable on this host");
    const team = text(args.team);
    if (!team) throw new Error("team is required");
    const name = text(args.name);
    // Empty instructions propose clearing them.
    const { instructions } = args;
    return JSON.stringify(
      await client.updateTeam({
        team,
        ...(name && { name }),
        ...(typeof instructions === "string" && { instructions }),
      }),
    );
  },
};
