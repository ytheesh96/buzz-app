import type { BuzzEvent, ManagedAttachment } from "../client";
import {
  EMOJI_SET,
  EMOJI_SET_KIND,
  communityEmoji,
  contentEmojiTags,
  referencedEmoji,
} from "../../features/relay/emoji";
import {
  NAME_WEIGHT,
  QUALIFIED,
  archiveDeadline,
  bestNamed,
  profileName,
  profileNames,
  quoted,
  renderedTags,
  renderedTargets,
  taggingName,
  verifiedAliases,
} from "./names";
import { PeopleTools } from "./people";
import type { Profile } from "../../features/relay/contracts";
import {
  attachmentMarkdown,
  attachmentName,
} from "../../features/relay/attachments";
import { bytesToHex } from "nostr-tools/utils";
import { edited, imeta, messageLine, sniff } from "./format";
import { mentionStarts } from "../../features/messages/profile-mentions";
import { newer } from "../../features/relay/events";
import { profileTarget } from "../../features/profiles/target";
import { pubkey } from "./args";
import { relayedSource } from "../../features/agent-harness/turn-records";

/** Every name `send` accepts after `@` for each person in `directory`, with
 * its weight: lower wins when people share a name. A relay-verified name
 * outranks a name someone gave their own profile, so a profile cannot take a
 * verified person's name. */
function aliasesOf({ profiles, verified }: Directory) {
  const aliases = new Map<string, Map<string, number>>();
  const add = (pubkey: string, name: unknown, weight: number) => {
    if (typeof name !== "string" || !name.trim()) return;
    const lower = name.trim().toLowerCase();
    const names = aliases.get(lower) ?? new Map<string, number>();
    names.set(pubkey, Math.min(names.get(pubkey) ?? weight, weight));
    aliases.set(lower, names);
  };
  for (const [pubkey, profile] of profiles) {
    add(pubkey, profile.display_name, NAME_WEIGHT.displayName);
    add(pubkey, profile.name, NAME_WEIGHT.name);
  }
  for (const [pubkey, found] of verified) {
    add(pubkey, found.displayName, NAME_WEIGHT.verifiedDisplayName);
    add(pubkey, found.username, NAME_WEIGHT.verifiedUsername);
    add(pubkey, found.fullName, NAME_WEIGHT.verifiedFullName);
  }
  return aliases;
}

type Directory = Awaited<ReturnType<PeopleTools["directory"]>>;

/** People in `directory` as the app shows them to the renderer: a verified
 * person by their verified name, with their verification checked. */
function shownProfiles({ profiles, verified }: Directory) {
  const shown = new Map<string, Profile>();
  for (const key of new Set([...profiles.keys(), ...verified.keys()])) {
    const found = verified.get(key);
    const own = profiles.get(key);
    shown.set(key, {
      name: found?.displayName ?? (own && profileName(own)) ?? "",
      ...(found ? { verified: { ...found, status: "checked" as const } } : {}),
    });
  }
  return shown;
}

/** The middle of `Tools`: message reads, emoji, mentions and uploads. */
export class PostingTools extends PeopleTools {
  /** Messages oldest first with their latest edits, a line each: its ID,
   * author and its claimed (unverified) agent owner, channel and thread,
   * omitting what `scope` names. Other agent read surfaces trim the same
   * fields, so change them together, including the `buzz` CLI's agent format
   * (block/buzz `crates/buzz-cli/src/commands/event_output.rs`). */
  async messages(
    events: readonly BuzzEvent[],
    scope: Readonly<{ channel?: string; root?: string }>,
  ) {
    // An edit tags only the message it changes, so a thread's are not in it.
    const ids = events.filter((event) => event.kind !== 40003).map((e) => e.id);
    const edits = ids.length
      ? await this.client.query([{ kinds: [40003], "#e": ids, limit: 500 }])
      : [];
    const messages = edited([...events, ...edits]);
    const owner = this.client.owner && pubkey(this.client.owner);
    const sources = new Map(
      messages.map((event) => [event.id, relayedSource(owner, event)]),
    );
    const { names, usernames } = await this.people(
      [...messages.map((event) => event.pubkey), ...sources.values()].filter(
        (key): key is string => !!key,
      ),
    );
    return messages.map((event) => {
      const source = sources.get(event.id);
      const name = source && names.get(source);
      return messageLine(
        event,
        names.get(event.pubkey),
        usernames.get(event.pubkey),
        scope,
        source
          ? { pubkey: source, ...(name ? { display_name: name } : {}) }
          : undefined,
      );
    });
  }

  /** NIP-30 tags for the community emoji `content` uses, as the composer
   * adds them, so `:shortcode:` renders as the emoji. */
  async emoji(content: string) {
    if (!referencedEmoji(content).length) return [];
    const sets = new Map<string, BuzzEvent>();
    for (const event of await this.client.query([
      { kinds: [EMOJI_SET_KIND], "#d": [EMOJI_SET], limit: 500 },
    ]))
      sets.set(event.pubkey, newer(sets.get(event.pubkey), event));
    return contentEmojiTags(content, communityEmoji(sets.values()));
  }

  /** Who `content` notifies: `mentions`, `nostr:npub…` links, and `@Name`
   * for a channel member, as the CLI resolves them. Each must be a member.
   * Refuses an `@Name` that would notify someone without showing as their
   * tag, and a guessed `@Name` beside a recipient it leaves untagged, saying
   * what to write instead. */
  async mentions(
    channel: string,
    content: string,
    explicit: readonly string[],
    deadline = archiveDeadline(),
  ) {
    const keys = new Set(explicit.map(pubkey));
    for (const match of content.matchAll(/nostr:(npub1[02-9ac-hj-np-z]{58})/g))
      keys.add(pubkey(match[1] as string));
    // Read @names exactly where the app would render one: never in code, a
    // link or other literal Markdown, nor in a body it shows as plain text.
    const { text: prose, starts: tags } = mentionStarts(content);
    if (!tags.length && !keys.size) return [];
    const members = await this.members(channel);
    const outside = [...keys].filter(
      (key) => !members.some((member) => member.pubkey === key),
    );
    if (outside.length)
      throw new Error(`Not in this channel: ${outside.join(", ")}`);
    if (tags.length) {
      const directory = await this.directory(
        [...members.map((member) => member.pubkey), ...keys],
        deadline,
        true,
      );
      const byName = aliasesOf(directory);
      // Each resolved `@` span: where it starts, who it names, as written.
      const named: { start: number; key: string; written: string }[] = [];
      const longest = [...byName.keys()].sort((a, b) => b.length - a.length);
      const unknown: { token: string; ambiguous: boolean }[] = [];
      const unknownText = () =>
        unknown
          .map(
            ({ token, ambiguous }) =>
              `${quoted(`@${token}`)}${ambiguous ? " (ambiguous)" : ""}`,
          )
          .join(", ");
      /** The name `rest` (lowercased text after an `@`) starts with, and who
       * holding it in its strongest form it tags. */
      const resolve = (rest: string) => {
        const matches = longest.filter(
          (candidate) =>
            rest.startsWith(candidate) &&
            /^($|[\s,;!?:)\]}]|\.(?![a-z0-9_-]))/.test(
              rest.slice(candidate.length),
            ),
        );
        // A verified handle outranks any longer name people gave themselves,
        // as the app renders it: only a longer verified name beats it.
        const strongest = (candidate: string) =>
          Math.min(...(byName.get(candidate)?.values() ?? []));
        const handle = matches.find(
          (candidate) => strongest(candidate) === NAME_WEIGHT.verifiedUsername,
        );
        const name = handle
          ? matches.find(
              (candidate) =>
                candidate === handle ||
                strongest(candidate) < NAME_WEIGHT.displayName,
            )
          : matches[0];
        const found = name ? bestNamed(byName.get(name)) : [];
        // A longer name someone gave themselves must not take a verified
        // display or full name that also reads here: whoever wrote it most
        // likely meant the verified person.
        const captured =
          name && strongest(name) >= NAME_WEIGHT.displayName
            ? matches.find(
                (candidate) =>
                  strongest(candidate) < NAME_WEIGHT.displayName &&
                  bestNamed(byName.get(candidate)).some(
                    (key) => !found.includes(key),
                  ),
              )
            : undefined;
        return { name, found, captured };
      };
      for (const start of tags) {
        const at = start + 1;
        const rest = prose.slice(at).toLowerCase();
        // `@Name (<pubkey>)` names its member outright.
        // Only one of that key's own names qualifies, as the app renders it;
        // otherwise the lazy name could swallow an earlier `@name`.
        const qualified = QUALIFIED.exec(rest);
        const key = qualified?.[2];
        if (qualified && key && byName.get(qualified[1] as string)?.has(key)) {
          keys.add(key);
          named.push({
            start,
            key,
            written: `@${prose.slice(at, at + qualified[0].length)}`,
          });
          continue;
        }
        const { name, found, captured } = resolve(rest);
        // A non-member key refuses only when it qualifies this one name.
        if (
          qualified &&
          key &&
          !members.some((member) => member.pubkey === key) &&
          name &&
          rest.slice(name.length).startsWith(` (${key})`)
        )
          throw new Error(`Not in this channel: ${key}`);
        if (captured) {
          const written = prose.slice(at, at + captured.length);
          throw new Error(
            `${quoted(`@${prose.slice(at, at + (name ?? "").length)}`)} would tag a name someone gave themselves, not the verified ${quoted(written)}. ${bestNamed(
              byName.get(captured),
            )
              .map((key) => `Write @${written} (${key}) to tag them`)
              .join("; ")}. Nothing was posted.`,
          );
        }
        if (found.length === 1) {
          keys.add(found[0] as string);
          named.push({
            start,
            key: found[0] as string,
            written: `@${prose.slice(at, at + (name ?? "").length)}`,
          });
        } else {
          const token = name ?? rest.match(/^[a-z0-9._-]+/)?.[0];
          if (token) unknown.push({ token, ambiguous: found.length > 1 });
        }
      }
      if (unknown.length && !explicit.length)
        throw new Error(
          `No single channel member is ${unknownText()}. Pass their pubkeys in mentions, or drop the @.`,
        );
      const recipients = [...keys];
      const profiles = shownProfiles(directory);
      const tagged = new Set(renderedTags(content, recipients, profiles));
      const rendered = renderedTargets(content, recipients, profiles);
      // A suggested name must resolve to its person among every member, not
      // just render as theirs.
      const resolves = (name: string, key: string) => {
        const { found, captured } = resolve(name.toLowerCase());
        return !captured && found.length === 1 && found[0] === key;
      };
      const who = (key: string) =>
        `${quoted(profiles.get(key)?.name || key)} is ${taggingName(key, recipients, profiles, resolves)}`;
      // Each name written must show as its person's tag right where it is
      // written, or they are notified by a name the app shows as plain text
      // or as someone else.
      const plain = named.filter(
        ({ start, key }) => rendered.get(start) !== profileTarget(key),
      );
      if (plain.length)
        throw new Error(
          `${plain.map(({ key, written }) => `${quoted(written)} won't show as a tag: ${who(key)}`).join("; ")}. Write that instead. Nothing was posted.`,
        );
      // A guessed name beside an untagged recipient it could name (the start
      // of one of their names) most likely meant them. Other @text, such as
      // `@types/node` beside a silent recipient, stays text.
      const names = (key: string) =>
        [
          ...profileNames(directory.profiles.get(key) ?? {}),
          ...verifiedAliases(directory.verified.get(key)),
        ].map((name) => name.toLowerCase());
      const untagged = [...new Set(explicit.map(pubkey))].filter(
        (key) =>
          !tagged.has(key) &&
          unknown.some(({ token }) =>
            names(key).some((name) => name.startsWith(token)),
          ),
      );
      if (untagged.length)
        throw new Error(
          `No single channel member is ${unknownText()}, and ${untagged.length > 1 ? "these recipients don't" : "this recipient doesn't"} show as a tag: ${untagged.map(who).join("; ")}. Write that instead, or drop the @. Nothing was posted.`,
        );
    }
    return [...keys].slice(0, 50);
  }

  /** Uploads each file and returns its `imeta` tags and the links to append.
   * Any file the community accepts attaches; it decides the type. */
  async attach(paths: readonly string[]) {
    const tags: string[][] = [];
    let links = "";
    // Bound bookkeeping, not ordinary attachment count. On overflow omit all hints.
    const candidates = new Map<string, ManagedAttachment | null>();
    let overflow = false;
    for (const path of paths) {
      const data = await this.client.read(path);
      const size = data.byteLength;
      // Hints are optional: hash support/failure must not break an ordinary send.
      let sha256: string | undefined;
      if (size <= 16 * 1024 * 1024) {
        try {
          sha256 = bytesToHex(
            new Uint8Array(
              await crypto.subtle.digest(
                "SHA-256",
                data as Uint8Array<ArrayBuffer>,
              ),
            ),
          );
        } catch {
          /* No cleanup hint; preserve the existing upload/send behavior. */
        }
      }
      const upload = await this.client.upload(
        data,
        sniff(data) ?? "application/octet-stream",
      );
      if (!overflow) {
        if (!candidates.has(path) && candidates.size === 16) {
          overflow = true;
          candidates.clear();
        } else {
          const previous = candidates.get(path);
          candidates.set(
            path,
            sha256 !== undefined &&
              upload.sha256 === sha256 &&
              upload.size === size &&
              previous !== null &&
              (!previous ||
                (previous.sha256 === sha256 && previous.size === size))
              ? { path, sha256, size, url: upload.url }
              : null,
          );
        }
      }
      const name = attachmentName(path.split(/[\\/]/).pop() ?? "");
      tags.push([...imeta(upload), `filename ${name}`]);
      links += `\n${attachmentMarkdown(name, upload)}`;
    }
    return {
      tags,
      links,
      managedAttachments: [...candidates.values()].filter(
        (candidate): candidate is ManagedAttachment => candidate !== null,
      ),
    };
  }
}
