import {
  ARCHIVE_UNREAD,
  archiveDeadline,
  profileName,
  profileNames,
  verifiedAliases,
} from "./names";
import type { BuzzEvent } from "../client";
import {
  CHANNEL_BYTES,
  CHANNEL_PARTIAL,
  bound,
  has,
  list,
  localWorkspaces,
  parse,
  pubkey,
  required,
  tag,
  text,
} from "./args";
import { CHANNEL_TYPES, ROLES } from "./list";
import { type Handler, changeMembers, lifecycle, target } from "./actions";
import { RELAY_SCAN_PAGE as PAGE } from "../../features/relay/scan-events";
import type { VerifiedProfile } from "../../features/relay/verified-profile";
import { byteSize } from "../../features/relay/budget";
import { newest } from "./format";
import { normalizeName } from "../../features/search/person-match";

/** The channel, workspace, member, user and DM tools' handlers. */
export const CHANNEL_HANDLERS: Readonly<Record<string, Handler>> = {
  async channel_list(tools, args) {
    const { client } = tools;
    const ids = new Set<string>();
    // Each channel-state event carries its type in its first `t` tag. The
    // relay leaves system channels out unless `#t` asks for them.
    const types = args.types === undefined ? undefined : list(args.types);
    if (
      types &&
      (!Array.isArray(args.types) ||
        !types.length ||
        types.length !== args.types.length ||
        types.some((type) => !CHANNEL_TYPES.includes(type)))
    )
      throw new Error(`types must list some of ${CHANNEL_TYPES.join(", ")}.`);
    const scope = types ? { "#t": [...new Set(types)] } : {};
    // Membership must not depend on the type tag: a roster signed before
    // NIP-CL has none. So the type filter applies to the channel read only,
    // and the membership read uses `#t` only to opt in to system channels.
    const member = (event: BuzzEvent) => {
      const id = tag(event, "d");
      if (id) ids.add(id);
      return true;
    };
    const memberships = { kinds: [39002], "#p": [client.pubkey] };
    let membershipsComplete = true;
    if (!types || types.some((type) => type !== "system"))
      membershipsComplete = await tools.scan(memberships, member);
    if (types?.includes("system"))
      membershipsComplete =
        (await tools.scan({ ...memberships, "#t": ["system"] }, member)) &&
        membershipsComplete;
    const all = args.all === true;
    const q = text(args.q)?.toLowerCase();
    const rows: string[] = [];
    const encoder = new TextEncoder();
    // Reserve the partial-result notice even when the last row fills the budget.
    let bytes = encoder.encode(CHANNEL_PARTIAL).length;
    const channelsComplete =
      !ids.size && !all
        ? true
        : await tools.scan(
            all
              ? { kinds: [39000], ...scope }
              : { kinds: [39000], "#d": [...ids], ...scope },
            (event) => {
              const id = tag(event, "d") ?? "";
              const flags = [
                tag(event, "t") === "stream" ? "" : tag(event, "t"),
                has(event, "private") ? "private" : "",
                has(event, "archived") ? "archived" : "",
                has(event, "auto_join") ? "auto-join" : "",
                ids.has(id)
                  ? ""
                  : membershipsComplete
                    ? "not joined"
                    : "membership unknown",
              ].filter(Boolean);
              const row = `${id} ${tag(event, "name") ?? ""}${flags.length ? ` (${flags.join(", ")})` : ""}`;
              if (q && !row.toLowerCase().includes(q)) return true;
              if (rows.length === PAGE) return false;
              const size = encoder.encode(row).length + 1;
              if (bytes + size > CHANNEL_BYTES) {
                // Preserve a usable ID when one channel has oversized details.
                const brief = `${id} (details omitted; use channel_get for details)`;
                if (bytes + encoder.encode(brief).length + 1 <= CHANNEL_BYTES)
                  rows.push(brief);
                return false;
              }
              rows.push(row);
              bytes += size;
              return true;
            },
          );
    if (!membershipsComplete || !channelsComplete) rows.push(CHANNEL_PARTIAL);
    return rows.join("\n") || "No channels.";
  },

  channel_get: (tools, args) => tools.details(target(tools, args)),
  workspace_list: async ({ client }) => {
    if (!client.workspaces)
      throw new Error("Workspaces are unavailable on this host");
    return JSON.stringify(await client.workspaces.list());
  },
  workspace_conversations: async ({ client }, args) => {
    if (!client.workspaces)
      throw new Error("Workspaces are unavailable on this host");
    const { workspace, complete, conversations } =
      await client.workspaces.conversations(
        required(args, "workspace"),
        args.include_archived === true,
      );
    const rows: (typeof conversations)[number][] = [];
    const result = { workspace, complete: false, conversations: rows };
    // Reserve the larger false value and count JSON commas between rows.
    let bytes = byteSize(result);
    for (const row of conversations.slice(0, PAGE)) {
      const size = byteSize(row) + Number(rows.length > 0);
      if (bytes + size > CHANNEL_BYTES) break;
      rows.push(row);
      bytes += size;
    }
    return JSON.stringify({
      ...result,
      complete: complete && rows.length === conversations.length,
    });
  },
  conversation_workspace: async (tools, args) => {
    const { workspaces } = tools.client;
    if (!workspaces) throw new Error("Workspaces are unavailable on this host");
    return JSON.stringify(await workspaces.locate(target(tools, args)));
  },
  channel_create: (tools, args) => tools.create(args),
  channel_move: async (tools, args) => {
    const channel = target(tools, args);
    if (typeof args.workspace !== "string")
      throw new Error("workspace must be a workspace ID, or empty to unfile.");
    const workspace = args.workspace.trim() || undefined;
    if (!tools.client.workspaces)
      throw new Error("Workspaces are unavailable on this host");
    const placement = await tools.client.workspaces.move(channel, workspace);
    if (placement.status === "filed")
      return workspace
        ? `moved ${channel} to workspace ${workspace}`
        : `unfiled ${channel}`;
    return `${channel} may not have moved: ${placement.error ?? "unconfirmed"}. Check your owner's sidebar before trying again.`;
  },
  workspace_create: async ({ client }, args) => {
    const id = await localWorkspaces(client).create(required(args, "name"));
    return `created workspace ${id}`;
  },
  workspace_rename: async ({ client }, args) => {
    const workspace = required(args, "workspace");
    await localWorkspaces(client).rename(workspace, required(args, "name"));
    return `renamed workspace ${workspace}`;
  },
  workspace_remove: async ({ client }, args) => {
    const workspace = required(args, "workspace");
    await localWorkspaces(client).remove(workspace);
    return `removed workspace ${workspace}`;
  },
  workspace_order: async ({ client }, args) => {
    const { order } = args;
    if (
      order !== undefined &&
      (!Array.isArray(order) ||
        !order.length ||
        !order.every((key) => typeof key === "string"))
    )
      throw new Error("order must list section keys from workspace_order.");
    return JSON.stringify(
      await localWorkspaces(client).order(order as string[] | undefined),
    );
  },
  channel_update: (tools, args) => tools.update(target(tools, args), args),
  channel_join: (tools, args) => lifecycle(tools, args, "join"),
  channel_leave: (tools, args) => lifecycle(tools, args, "leave"),
  channel_archive: (tools, args) => lifecycle(tools, args, "archive"),
  channel_unarchive: (tools, args) => lifecycle(tools, args, "unarchive"),
  channel_delete: (tools, args) => lifecycle(tools, args, "delete"),

  async member_list(tools, args) {
    const channel = target(tools, args);
    const limit = bound(
      typeof args.limit === "number" ? args.limit : undefined,
      100,
      500,
    );
    const offset = args.offset ?? 0;
    if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0)
      throw new Error("offset must be a whole number, 0 or more.");
    // The relay keeps a channel's whole roster in one event; only the page
    // shown needs names.
    const members = await tools.members(channel);
    const page = members.slice(offset, offset + limit);
    if (!page.length) return "No members.";
    const { names, usernames } = await tools.people(
      page.map((member) => member.pubkey),
    );
    const rest = members.length - offset - page.length;
    return [
      ...page.map(
        ({ pubkey, role }) =>
          `${pubkey} ${names.get(pubkey) ?? ""}${usernames.has(pubkey) ? ` @${usernames.get(pubkey)}` : ""}${role === "member" ? "" : ` (${role})`}`,
      ),
      ...(rest > 0
        ? [
            `${rest} more; continue with ${JSON.stringify({ channel, limit, offset: offset + limit })}`,
          ]
        : []),
    ].join("\n");
  },
  async member_add(tools, args) {
    const role = args.role;
    if (role !== undefined && !ROLES.includes(role as string))
      throw new Error(`role must be one of ${ROLES.join(", ")}.`);
    return changeMembers(tools, args, "add", role as string | undefined);
  },
  member_remove: async (tools, args) => changeMembers(tools, args, "remove"),

  async users(tools, args) {
    const { client } = tools;
    const ids = list(args.ids).map(pubkey);
    const q = text(args.q)?.toLowerCase();
    if (!ids.length && !q) throw new Error("Give ids or q.");
    if (ids.length && q) throw new Error("Give ids or q, not both.");
    if (ids.length > 100) throw new Error("Give at most 100 ids.");
    // One deadline bounds the key both the search and the archive check use.
    const deadline = archiveDeadline();
    const relay = tools.relayKey(deadline);
    const authority = tools.verifiedAuthority(relay, deadline);
    const [people, byId, verifiedById, archived] = await Promise.all([
      ids.length ? undefined : tools.searchPeople(q ?? "", authority, deadline),
      ids.length
        ? client.query([{ kinds: [0], authors: ids, limit: ids.length }])
        : undefined,
      ids.length ? tools.verifiedNames(ids, deadline, authority) : undefined,
      // The standalone lookup serves both the search and the archive list.
      tools.archivedIdentities(deadline, client.relayAuthorLookup && relay),
    ]);
    // As the app's archiveHides: you always find yourself.
    const hidden = (key: string) =>
      !ids.length &&
      args.include_archived !== true &&
      key !== client.pubkey &&
      !!archived?.has(key);
    const profiles = people?.profiles ?? byId ?? [];
    const verified =
      people?.verified ?? verifiedById ?? new Map<string, VerifiedProfile>();
    // A verified person is shown by the names the relay verified, never the
    // name their own profile gives.
    const shown = (pubkey: string, name: string) => {
      const found = verified.get(pubkey);
      if (!found) return name ? ` ${JSON.stringify(name)}` : "";
      const full =
        found.fullName && found.fullName !== found.displayName
          ? ` (${JSON.stringify(found.fullName)})`
          : "";
      return ` ${JSON.stringify(found.displayName)}${full} @${found.username}`;
    };
    const byKey = new Map<string, { aliases: readonly string[]; row: string }>([
      ...newest(profiles).map((event) => {
        const profile = parse(event.content);
        const name = profileName(profile) ?? "";
        const about =
          typeof profile.about === "string" && profile.about.trim()
            ? ` — ${JSON.stringify(profile.about.trim().slice(0, 120))}`
            : "";
        return [
          event.pubkey,
          {
            aliases: [
              ...profileNames(profile),
              ...verifiedAliases(verified.get(event.pubkey)),
            ],
            row: `${event.pubkey}${shown(event.pubkey, name)}${about}${archived?.has(event.pubkey) ? " archived" : ""}`,
          },
        ] as const;
      }),
      ...[...verified]
        .filter(([key]) => !profiles.some((event) => event.pubkey === key))
        .map(
          ([key, found]) =>
            [
              key,
              {
                aliases: verifiedAliases(found),
                row: `${key}${shown(key, "")}${archived?.has(key) ? " archived" : ""}`,
              },
            ] as const,
        ),
    ]);
    const needle = normalizeName(q ?? "");
    const rows = (people?.order ?? [...byKey.keys()])
      .flatMap((key) => (hidden(key) ? [] : (byKey.get(key) ?? [])))
      .filter(
        ({ aliases }) =>
          !q ||
          ids.length ||
          people?.searched ||
          aliases.some((alias) => normalizeName(alias).includes(needle)),
      );
    const found = rows.map(({ row }) => row).join("\n") || "No users.";
    return archived
      ? found
      : `${found}\n${ARCHIVE_UNREAD}, so archived identities are not left out or marked.`;
  },

  async dm(tools, args) {
    const { client } = tools;
    const named = list(args.to).map(pubkey);
    if (!named.length) throw new Error("to is required.");
    const agents = await tools.agentsAmong(named);
    if (agents.length) {
      const names = await tools.names(agents);
      throw new Error(
        `${agents.map((key) => `${names.get(key) ?? key} (${key})`).join(", ")} ${agents.length > 1 ? "are agents" : "is an agent"}. Agents can't open DMs with agents; mention them in a channel instead. No DM was opened.`,
      );
    }
    const to = tools.withOwner(named);
    const first = await tools.findDm(to);
    let found = first.dm;
    let warning = "";
    if (!found) {
      warning = await tools.unarchived(
        to,
        first.complete
          ? "No DM was opened."
          : "You have too many DMs to tell whether one with them exists, so none was opened.",
      );
      await client.publish({
        kind: 41010,
        content: "",
        tags: [...to.map((key) => ["p", key]), ["d", crypto.randomUUID()]],
      });
      // The relay creates the channel's metadata just after answering.
      for (let tries = 0; !found && tries < 5; tries++) {
        if (tries) await new Promise((resolve) => setTimeout(resolve, 400));
        found = (await tools.findDm(to)).dm;
      }
    }
    const channel = found && tag(found, "d");
    if (!channel) throw new Error("The DM did not open.");
    return `${channel}${warning}`;
  },
};
