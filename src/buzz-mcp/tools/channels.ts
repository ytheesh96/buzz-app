import {
  type Args,
  CHANNEL_ID,
  HEX,
  type Member,
  THREAD,
  checkDetails,
  has,
  joinRoleArg,
  keys,
  optional,
  parse,
  pubkey,
  reason,
  required,
  seconds,
  tag,
  text,
  unread,
  unseen,
  until,
} from "./args";
import type { BuzzEvent, ChannelTemplate, Filter } from "../client";
import { PostingTools } from "./posting";
import type { RelayEvent } from "../../features/relay/events";
import { SOLO_LABEL, SOLO_NAMED_LABEL } from "../../features/solo/labels";
import { canonicalDetailsName } from "../../features/relay/channel-details-protocol";
import { channelLabelTags } from "../../features/relay/channel-labels";
import { lifecycleChannelId } from "../../features/relay/channel-lifecycle-protocol";
import { newest, rootOf } from "./format";
import { parseBuzzLink } from "../../features/navigation/buzz-links";
import { readSubthread } from "../../features/relay/subthread";
import { scanRelayEvents } from "../../features/relay/scan-events";
import { soloChannelMetadata } from "../../features/relay/discovery";
import { threadReference } from "../../features/relay/thread-reference";

/** One call's helpers, so lookups it repeats are made once. */
export class Tools extends PostingTools {
  /** `field` (default `text`), or the file at `path`. Undefined when neither
   * is given and `needed` is false. */
  async body(args: Args, needed: boolean, field = "text") {
    const path = text(args.path);
    const value = path
      ? new TextDecoder().decode(await this.client.read(path))
      : typeof args[field] === "string"
        ? args[field]
        : undefined;
    if (value === undefined && needed)
      throw new Error(`Give ${field} or path.`);
    return value;
  }

  async event(id: string) {
    if (!HEX.test(id)) throw new Error(`Not an event id: ${id}`);
    const [event] = await this.client.query([
      { ids: [id], kinds: [...THREAD, 45001], limit: 1 },
    ]);
    if (!event) throw new Error(`No message ${id}.`);
    return event;
  }

  /** The e-tag of a `send` reply to `parent`: a reply to any message in a
   * thread is a reply to the thread's root. */
  async threadTags(parent: string, channel: string) {
    const { channel: taskChannel, root: anchor, sourceRoot } = this.context;
    const target = parent === anchor ? undefined : await this.event(parent);
    if (anchor && sourceRoot) {
      const taskTags = [
        ["e", sourceRoot, "", "root"],
        ["e", anchor, "", "reply"],
      ];
      if (!target) {
        if (channel !== taskChannel)
          throw new Error("The task thread is in a different channel.");
        return taskTags;
      }
      const inTask = await this.inTaskSubthread(target, channel);
      if (inTask) return taskTags;
      if (inTask === undefined)
        throw new Error("Could not verify the task reply's parent thread.");
    }
    return [["e", target ? rootOf(target) : parent, "", "reply"]];
  }

  /** Whether `target`, in `channel`, sits in the session's task subthread:
   * under its anchor message rather than elsewhere in the physical thread.
   * Undefined when the relay could not show the whole branch. */
  async inTaskSubthread(target: BuzzEvent, channel: string) {
    const { channel: taskChannel, root: anchor, sourceRoot } = this.context;
    if (
      !anchor ||
      !sourceRoot ||
      channel !== taskChannel ||
      tag(target, "h") !== channel ||
      threadReference(target)?.rootId !== sourceRoot
    )
      return false;
    const branch = await readSubthread(
      [target],
      { channel, root: sourceRoot, anchor },
      THREAD,
      (filters) => this.client.query(filters),
    );
    if (branch.events.length) return true;
    return branch.incomplete ? undefined : false;
  }

  /** Visit matching events in relay order, retaining only what the caller needs.
   * False means the scan or caller's output budget stopped the listing. */
  scan(filter: Filter, visit: (event: BuzzEvent) => boolean) {
    return scanRelayEvents(
      (filters) => this.client.query(filters),
      filter,
      visit,
    );
  }

  /** The channel's metadata now, if the agent can see it. */
  async metadata(channel: string) {
    const [metadata] = await this.client.query([
      { kinds: [39000], "#d": [channel], limit: 1 },
    ]);
    return metadata;
  }

  /** Which of `pubkeys` (not you) have a profile marked as an agent's: an
   * owner's `auth` tag or `is_agent`. A guard for the dm tool, not proof. */
  async agentsAmong(pubkeys: readonly string[]) {
    const wanted = [...new Set(pubkeys)].filter(
      (key) => key !== this.client.pubkey,
    );
    if (!wanted.length) return [];
    const profiles = await this.client.query([
      { kinds: [0], authors: wanted, limit: wanted.length },
    ]);
    return newest(profiles)
      .filter((event) => {
        const body = parse(event.content);
        return (
          event.tags.some((t) => t[0] === "auth") ||
          body.is_agent === true ||
          body.isAgent === true
        );
      })
      .map((event) => event.pubkey);
  }

  /** `people` and your owner, when the host knows it: the people of every
   * DM the dm tool opens, so the owner sees what the agent says there. */
  withOwner(people: readonly string[]) {
    const owner = this.client.owner && pubkey(this.client.owner);
    return [
      ...new Set(
        owner && owner !== this.client.pubkey ? [...people, owner] : people,
      ),
    ];
  }

  /** Your DM with exactly `people`, if it exists; never creates one.
   * `complete` is false when your DMs were too many to read them all. */
  async findDm(people: readonly string[]) {
    const wanted = new Set([this.client.pubkey, ...people]);
    let dm: BuzzEvent | undefined;
    const complete = await this.scan(
      { kinds: [39000], "#p": [this.client.pubkey], "#t": ["dm"] },
      (event) => {
        const members = new Set(
          event.tags.filter((t) => t[0] === "p").map((t) => t[1]),
        );
        if (
          members.size === wanted.size &&
          [...wanted].every((key) => members.has(key))
        )
          dm = event;
        return !dm;
      },
    );
    return { dm, complete: complete || !!dm };
  }

  /** The channel `value` names: a Buzz link, @person for your DM with them,
   * or a channel's ID or name (optionally #name). */
  async place(value: string) {
    const v = value.trim();
    const link = parseBuzzLink(v);
    if (link?.format === "legacy") return this.placeOf(link.channelId);
    if (v.startsWith("@")) {
      const person = await this.author(v.slice(1));
      // The DM the dm tool opens with them, else an older one without your
      // owner.
      const dm =
        person === this.client.pubkey
          ? undefined
          : ((await this.findDm(this.withOwner([person]))).dm ??
            (await this.findDm([person])).dm);
      if (!dm) throw new Error(`You have no DM with ${v.slice(1)}.`);
      return this.placeOf(tag(dm, "d") as string);
    }
    const name = v.replace(/^#/, "");
    if (name === v && CHANNEL_ID.test(v) && (await this.metadata(v)))
      return this.placeOf(v);
    const lower = name.toLowerCase();
    const named: BuzzEvent[] = [];
    const similar: BuzzEvent[] = [];
    await this.scan({ kinds: [39000] }, (event) => {
      const channel = tag(event, "name")?.toLowerCase();
      if (channel === lower) named.push(event);
      else if (channel?.includes(lower) && similar.length < 5)
        similar.push(event);
      return true;
    });
    const rows = (events: BuzzEvent[]) =>
      events.map((e) => `${tag(e, "d")} #${tag(e, "name")}`).join("\n");
    if (named.length > 1)
      throw new Error(
        `${named.length} channels are named ${name}; give its ID.\n${rows(named)}`,
      );
    if (!named[0])
      throw new Error(
        `No channel you can see is named ${name}.${similar.length ? `\nSimilar:\n${rows(similar)}` : ""}`,
      );
    return this.placeOf(tag(named[0], "d") as string);
  }

  async placeOf(id: string) {
    return { id, label: (await this.places([id])).get(id) ?? id };
  }

  /** Labels for `channels`: #name, or "DM with" its other members. */
  async places(channels: readonly string[]) {
    const wanted = [...new Set(channels)];
    const labels = new Map<string, string>();
    if (!wanted.length) return labels;
    const found = await this.client.query([
      { kinds: [39000], "#d": wanted, limit: wanted.length },
    ]);
    const others = (event: BuzzEvent) =>
      event.tags
        .filter((t) => t[0] === "p" && t[1] && t[1] !== this.client.pubkey)
        .map((t) => t[1] as string);
    const dms = found.filter((event) => tag(event, "t") === "dm");
    const names = await this.names(dms.flatMap(others));
    for (const event of found) {
      const id = tag(event, "d");
      if (!id) continue;
      const name = tag(event, "name");
      labels.set(
        id,
        tag(event, "t") === "dm"
          ? `DM with ${
              others(event)
                .map((key) => names.get(key) ?? key)
                .join(", ") || "yourself"
            }`
          : name
            ? `#${name}`
            : id,
      );
    }
    return labels;
  }

  async details(channel: string) {
    const metadata = await this.metadata(channel);
    if (!metadata) throw unseen(channel);
    const role = (await this.roster(channel)).find(
      (member) => member.pubkey === this.client.pubkey,
    )?.role;
    const flags = [
      tag(metadata, "t"),
      soloChannelMetadata(metadata as RelayEvent) ? "solo" : "",
      has(metadata, "private") ? "private" : "open",
      has(metadata, "archived") ? "archived" : "",
      has(metadata, "auto_join") ? "auto-join" : "",
      tag(metadata, "ttl")
        ? `archives after ${tag(metadata, "ttl")}s idle`
        : "",
      tag(metadata, "join_role") === "guest" ? "join as guest" : "",
    ].filter(Boolean);
    return [
      `${channel} ${tag(metadata, "name") ?? ""} (${flags.join(", ")})`,
      ...(["about", "topic", "purpose"] as const).flatMap((key) =>
        tag(metadata, key) ? [`${key}: ${tag(metadata, key)}`] : [],
      ),
      `you: ${role ?? "not a member"}`,
    ].join("\n");
  }

  async create(args: Args) {
    const name = canonicalDetailsName(required(args, "name"));
    const about = optional(args, "about") || undefined;
    const ttl = seconds(args.ttl);
    checkDetails(name, about, ttl);
    if (args.visibility !== "open" && args.visibility !== "private")
      throw new Error("visibility must be open or private.");
    const type = args.type ?? "stream";
    if (type !== "stream" && type !== "forum" && type !== "system")
      throw new Error("type must be stream, forum or system.");
    const role = joinRoleArg(args);
    if (role === "guest" && args.visibility === "private")
      throw new Error("join_role guest is for open channels.");
    if (args.solo !== undefined && typeof args.solo !== "boolean")
      throw new Error("solo must be true or false.");
    const solo = args.solo === true;
    const members = keys(args, "members").filter(
      (key) => key !== this.client.pubkey,
    );
    // Its members are only the ones named, so no template adds agents.
    if (
      solo &&
      (args.visibility !== "private" ||
        type !== "stream" ||
        about ||
        args.template !== undefined)
    )
      throw new Error(
        "A Solo chat is a private stream without about or template.",
      );
    if (members.length > 32)
      throw new Error("A channel starts with at most 32 members.");
    // Found first, so a wrong name creates nothing.
    const template =
      args.template === undefined
        ? undefined
        : await this.template(required(args, "template"));
    const workspace =
      args.workspace === undefined ? undefined : required(args, "workspace");
    const workspaces = this.client.workspaces;
    if (workspace !== undefined && !workspaces)
      throw new Error("Workspaces are unavailable on this host");
    // A private one is filed only with the owner in `members`; the host
    // checks that before anything is created.
    // As New channel or New chat in a workspace: its defaults, unless a
    // template is chosen. Read first, so they apply or nothing is created.
    const defaults =
      workspace !== undefined && !template
        ? await workspaces?.defaults(
            workspace,
            solo ? { solo, members } : { solo },
          )
        : undefined;
    // Its default agents that this agent may add: Buzz adds them with your
    // owner's key, which this agent never signs with.
    const { addable, refused: barred } = await this.addable(
      (defaults?.agents ?? []).filter((key) => key !== this.client.pubkey),
    );
    // As New chat and New channel, one not available here is skipped.
    const refused: [string, string][] = [
      ...(defaults?.skipped ?? [])
        .filter((key) => key !== this.client.pubkey)
        .map((key): [string, string] => [
          key,
          "not available in this community (archived, being deleted, or not in any channel here)",
        ]),
      ...barred,
    ];
    // A Solo chat's agents join in the create, as Buzz starts one.
    const joining = solo ? [...new Set([...members, ...addable])] : members;
    if (joining.length > 32)
      throw new Error("A channel starts with at most 32 members.");
    const setup: ChannelTemplate | undefined =
      template ??
      (defaults && {
        name: "workspace defaults",
        canvas: defaults.canvas,
        agents: solo ? [] : addable,
      });
    const id = crypto.randomUUID();
    const file =
      workspace === undefined
        ? undefined
        : await workspaces?.prepare(
            workspace,
            { members: joining, open: args.visibility === "open" },
            id,
          );
    await this.client.publish({
      kind: 9007,
      content: "",
      tags: [
        ["h", id],
        ["name", name],
        ["visibility", args.visibility],
        ["channel_type", type],
        ...(about ? [["about", about]] : []),
        ...(ttl ? [["ttl", String(ttl)]] : []),
        // As Buzz starts a Solo chat: the relay adds the `p` members in the create.
        ...(solo ? channelLabelTags([SOLO_LABEL, SOLO_NAMED_LABEL]) : []),
        ...joining.map((key) => ["p", key]),
      ],
    });
    const labeled = (now: BuzzEvent | undefined) =>
      !!now && (!solo || soloChannelMetadata(now as RelayEvent));
    const shown = await until(() => this.metadata(id), labeled).catch(unread);
    if (!shown || shown instanceof Error)
      return `The community accepted channel ${id} but ${shown ? shown.message : "does not show it yet"}${setup ? `; ${template ? "the template was" : "the workspace defaults were"} not applied` : ""}${role === "guest" ? "; join_role was not set" : ""}${joining.length ? "; its members are not confirmed" : ""}${file ? "; not filed in workspace" : ""}${refused.length ? `; workspace default agents not added: ${refused.map(([key]) => key).join(", ")}` : ""}.`;
    const lines = [
      `created ${id}`,
      ...refused.map(
        ([key, why]) => `workspace default agent ${key} not added: ${why}`,
      ),
    ];
    if (!labeled(shown))
      lines.push(
        "The community did not keep the Solo label, so it is an ordinary private channel.",
      );
    if (joining.length) lines.push(...(await this.joined(id, joining)));
    if (file) {
      try {
        const placement = await file(id);
        lines.push(
          placement.status === "filed"
            ? `filed in workspace ${workspace}`
            : placement.status === "not-filed"
              ? `created, not filed in workspace: ${placement.error}. Use channel_move; do not create another.`
              : `created; workspace placement unconfirmed and may have completed: ${placement.error}. Check your owner's sidebar before channel_move; do not create another.`,
        );
      } catch (error) {
        lines.push(
          `created; workspace placement unconfirmed and may have completed: ${reason(error)}. Check your owner's sidebar before channel_move; do not create another.`,
        );
      }
    }
    if (setup) lines.push(...(await this.apply(id, setup)));
    // Last, so the template's agents join as members, not guests.
    if (role === "guest")
      try {
        const answer = await this.update(id, { join_role: role });
        lines.push(
          answer === `updated ${id}` ? "new people join as guests" : answer,
        );
      } catch (error) {
        lines.push(`join_role not set: ${reason(error)}`);
      }
    return lines.join("\n");
  }

  /** Reports each of a new channel's `members` as its roster shows them. */
  async joined(id: string, members: readonly string[]) {
    const roster = await until(
      () => this.roster(id),
      (now) => members.every((key) => now.some((m) => m.pubkey === key)),
    ).catch(unread);
    const names = await this.names(members).catch(
      () => new Map<string, string>(),
    );
    return members.map((key) => {
      const who = names.has(key) ? `${key} ${names.get(key)}` : key;
      if (roster instanceof Error)
        return `${who}: the community accepted it but ${roster.message}`;
      return roster.some((m) => m.pubkey === key)
        ? `added ${who}`
        : `${who}: the community accepted it but does not show it yet`;
    });
  }

  /** Starts a new channel's Canvas and adds its agents from `template`. */
  async apply(id: string, template: ChannelTemplate) {
    const lines: string[] = [];
    // The template's own agents, as Buzz adds them; each is tried.
    const agents = template.agents.filter((key) => key !== this.client.pubkey);
    if (template.canvas.trim())
      try {
        await this.client.publish({
          kind: 40100,
          content: template.canvas,
          tags: [
            ["h", id],
            ["expected-revision", "none"],
          ],
        });
        lines.push("started the Canvas");
      } catch (error) {
        // As in Buzz, agents join only once the template's Canvas is started.
        lines.push(
          `Canvas not started${agents.length ? ", so no agents were added" : ""}: ${reason(error)}`,
        );
        return lines;
      }
    if (agents.length) lines.push(...(await this.change(id, agents, [])).lines);
    return lines;
  }

  /** Which of `agents` this agent may add, by each one's own
   * `channel_add_policy`; the rest with why not. A failed read throws, so
   * nothing is created. */
  async addable(agents: readonly string[]) {
    if (!agents.length)
      return { addable: [] as string[], refused: [] as [string, string][] };
    const events = await this.client.query([
      { kinds: [10100], authors: [...agents] },
    ]);
    const policy = new Map<string, { at: number; value: unknown }>();
    for (const event of events) {
      if (!agents.includes(event.pubkey)) continue;
      const seen = policy.get(event.pubkey);
      if (seen && seen.at >= event.created_at) continue;
      let value: unknown;
      try {
        value = (JSON.parse(event.content) as Record<string, unknown>)
          .channel_add_policy;
      } catch {}
      policy.set(event.pubkey, { at: event.created_at, value });
    }
    const addable: string[] = [];
    const refused: [string, string][] = [];
    for (const key of agents) {
      const value = policy.get(key)?.value;
      if (value === "owner_only")
        refused.push([key, "only your owner can add this agent"]);
      else if (value === "nobody")
        refused.push([key, "this agent can't be added by anyone else"]);
      else addable.push(key);
    }
    return { addable, refused };
  }

  /** The owner's template named `name`, as one, without guessing. */
  async template(name: string) {
    if (!this.client.templates)
      throw new Error(
        "Channel templates are kept in Buzz Desktop and are unavailable here.",
      );
    const templates = await this.client.templates();
    const found = templates.filter(
      (template) => template.name.toLowerCase() === name.trim().toLowerCase(),
    );
    if (found.length > 1)
      throw new Error(
        `${found.length} templates are named ${name}; your owner should rename one.`,
      );
    if (!found[0])
      throw new Error(
        `No template named ${name}. ${templates.length ? `Templates: ${templates.map((t) => t.name).join(", ")}.` : "Your owner has none."}`,
      );
    return found[0];
  }

  async update(channel: string, args: Args) {
    const metadata = await this.metadata(channel);
    if (!metadata) throw unseen(channel);
    const wanted: [string, string][] = [];
    if (args.name !== undefined)
      wanted.push(["name", canonicalDetailsName(required(args, "name"))]);
    for (const key of ["about", "topic", "purpose"]) {
      const value = optional(args, key);
      if (value !== undefined) wanted.push([key, value]);
    }
    if (args.visibility !== undefined) {
      if (args.visibility !== "open" && args.visibility !== "private")
        throw new Error("visibility must be open or private.");
      wanted.push(["visibility", args.visibility]);
    }
    if (args.ttl !== undefined)
      wanted.push(["ttl", String(seconds(args.ttl) ?? "")]);
    const role = joinRoleArg(args);
    if (
      role === "guest" &&
      (args.visibility ?? (has(metadata, "private") ? "private" : "open")) ===
        "private"
    )
      throw new Error("join_role guest is for open channels.");
    if (role) wanted.push(["join_role", role]);
    if (!wanted.length)
      throw new Error(
        "Give name, about, visibility, ttl, join_role, topic or purpose.",
      );
    const value = (key: string) => wanted.find((t) => t[0] === key)?.[1];
    checkDetails(
      value("name"),
      value("about"),
      Number(value("ttl")) || undefined,
    );
    await this.client.publish({
      kind: 9002,
      content: "",
      tags: [["h", lifecycleChannelId(channel)], ...wanted],
    });
    const shows = (now: BuzzEvent | undefined) =>
      !!now &&
      wanted.every(([key, value]) =>
        key === "visibility"
          ? has(now, "private") === (value === "private")
          : (tag(now, key) ?? "") === value,
      );
    const now = await until(() => this.metadata(channel), shows).catch(unread);
    if (now instanceof Error)
      return `The community accepted the update but ${now.message}.`;
    return shows(now)
      ? `updated ${channel}`
      : "The community accepted the update but does not show it yet.";
  }

  /** Adds and removes members, each tried on its own, and reports each as the
   * roster shows it. `changed` is whether any was accepted. */
  async change(
    channel: string,
    add: readonly string[],
    remove: readonly string[],
    role?: string,
  ) {
    const refused = new Map<string, string>();
    for (const [targets, kind] of [
      [add, 9000],
      [remove, 9001],
    ] as const)
      for (const key of targets)
        try {
          await this.client.publish({
            kind,
            content: "",
            tags: [
              ["h", channel],
              ["p", key],
              ...(kind === 9000 && role ? [["role", role]] : []),
            ],
          });
        } catch (error) {
          refused.set(key, reason(error));
        }
    const added = (roster: Member[], key: string) =>
      roster.some((m) => m.pubkey === key && (!role || m.role === role));
    const removed = (roster: Member[], key: string) =>
      !roster.some((m) => m.pubkey === key);
    const roster = await until(
      () => this.roster(channel),
      (now) =>
        add.every((key) => refused.has(key) || added(now, key)) &&
        remove.every((key) => refused.has(key) || removed(now, key)),
    ).catch(unread);
    const names = await this.names([...add, ...remove]).catch(
      () => new Map<string, string>(),
    );
    const who = (key: string) =>
      names.has(key) ? `${key} ${names.get(key)}` : key;
    // With no role asked for, the relay gives a new member the channel's
    // join_role, which is guest on an announce channel.
    const shown = (key: string) =>
      role ??
      (roster instanceof Error
        ? undefined
        : roster.find((m) => m.pubkey === key)?.role);
    const report = (key: string, verb: string, done?: typeof added) =>
      refused.has(key)
        ? `not ${verb} ${who(key)}: ${refused.get(key)}`
        : roster instanceof Error
          ? `${who(key)}: the community accepted it but ${roster.message}`
          : done?.(roster, key)
            ? `${verb} ${who(key)}${verb === "added" && (role || shown(key) !== "member") ? ` as ${shown(key)}` : ""}`
            : `${who(key)}: the community accepted it but does not show it yet`;
    return {
      changed: refused.size < add.length + remove.length,
      lines: [
        ...add.map((key) => report(key, "added", added)),
        ...remove.map((key) => report(key, "removed", removed)),
      ],
    };
  }
}
