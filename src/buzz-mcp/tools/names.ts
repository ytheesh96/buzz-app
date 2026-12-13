import type { Profile } from "../../features/relay/contracts";
import type { VerifiedProfile } from "../../features/relay/verified-profile";
import { npubEncode } from "nostr-tools/nip19";
import {
  profileMentionNames,
  renderedProfileMentionParts,
} from "../../features/messages/profile-mentions";
import { profileTarget } from "../../features/profiles/target";

// Name, alias and relay-archive helpers for resolving people.

/** How strongly each kind of name claims a person for `@`: lower wins. A
 * verified username comes first, and every name the relay verified outranks
 * every name a person gave themselves. */
export const NAME_WEIGHT = {
  verifiedUsername: 0,
  verifiedDisplayName: 1,
  verifiedFullName: 2,
  displayName: 3,
  name: 4,
} as const;

export const HEX_KEY = /^[0-9a-f]{64}$/;
/** How long a users lookup waits for the archive list before going on without it. */
const ARCHIVE_READ_MS = 5000;
/** When an archive check that starts now must be done. */
export const archiveDeadline = () => Date.now() + ARCHIVE_READ_MS;
/** `work`, or `fallback` once `deadline` passes. */
export async function within<T, F>(
  deadline: number,
  work: Promise<T>,
  fallback: F,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<F>((resolve) => {
        timer = setTimeout(() => resolve(fallback), deadline - Date.now());
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
export const VERIFIED_UNREAD =
  "Couldn't read the community's verified names in time, so the @names weren't checked. Nothing was posted; this is retryable, so try again.";
export const ARCHIVE_UNREAD =
  "warning: the relay's archive list could not be read";

export const relayAuthorityOf = (relay: string | undefined) =>
  relay && HEX_KEY.test(relay)
    ? { pubkey: relay, multipleIssuers: false }
    : undefined;

export const verifiedAliases = (verified: VerifiedProfile | undefined) =>
  verified
    ? [verified.displayName, verified.username, verified.fullName].filter(
        (name): name is string => !!name,
      )
    : [];

/** The people `content` would show as tags, as the app renders it. */
export function renderedTags(
  content: string,
  recipients: readonly string[],
  profiles: ReadonlyMap<string, Profile>,
) {
  const tagged = new Set<string>();
  for (const part of renderedProfileMentionParts(
    { content, mentions: recipients },
    profiles,
  ))
    if (part.target) tagged.add(part.target);
  for (const match of content.matchAll(/nostr:(npub1[02-9ac-hj-np-z]{58})/g))
    tagged.add(`nostr:${match[1]}`);
  return recipients.filter((key) => tagged.has(profileTarget(key) ?? ""));
}

/** Each tag's offset in the rendered body, with whom it shows. */
export function renderedTargets(
  content: string,
  recipients: readonly string[],
  profiles: ReadonlyMap<string, Profile>,
) {
  const targets = new Map<number, string>();
  let offset = 0;
  for (const part of renderedProfileMentionParts(
    { content, mentions: recipients },
    profiles,
  )) {
    if (part.target) targets.set(offset, part.target);
    offset += part.text.length;
  }
  return targets;
}

/** What to write so `key` shows as a tag beside `recipients`: the first of
 * their names that renders as theirs, or a name qualified by their key. */
export function taggingName(
  key: string,
  recipients: readonly string[],
  profiles: ReadonlyMap<string, Profile>,
  resolves: (name: string, key: string) => boolean,
) {
  const profile = profiles.get(key);
  const names = [
    profile?.verified?.username,
    ...profileMentionNames(profile),
  ].filter(
    (name): name is string =>
      !!name && name.length <= NAME_BOUND && !UNSAFE_NAME.test(name),
  );
  const tags = (text: string) =>
    renderedTags(text, recipients, profiles).includes(key);
  const bare = names.find((name) => resolves(name, key) && tags(`@${name}`));
  if (bare) return `@${bare}`;
  const qualified = names[0] && `@${names[0]} (${key})`;
  return qualified && tags(qualified) ? qualified : `nostr:${npubEncode(key)}`;
}

/** `@Name (<pubkey>)` after its `@`, lowercased: a name qualified by its key. */
export const QUALIFIED = /^([^\n()]{1,100}?) \(([0-9a-f]{64})\)/;
/** The longest name an error or a suggestion repeats as written. */
const NAME_BOUND = 64;
/** Control and bidirectional formatting characters, which could forge or
 * reorder the text around a name. */
const UNSAFE_NAME =
  /[\p{Cc}\p{Zl}\p{Zp}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufff9-\ufffb]/u;
/** A name others chose, quoted and bounded for an error message. */
export const quoted = (name: string) => {
  // Cut by code point, so the bound never splits a surrogate pair.
  const points = [...name];
  // JSON leaves bidi and separator controls raw: escape every unsafe one.
  return JSON.stringify(
    points.length > NAME_BOUND
      ? `${points.slice(0, NAME_BOUND).join("")}…`
      : name,
  ).replace(
    new RegExp(UNSAFE_NAME.source, "gu"),
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
};

/** Who a name tags: everyone holding it in its strongest form. */
export function bestNamed(holders: ReadonlyMap<string, number> | undefined) {
  if (!holders?.size) return [];
  const best = Math.min(...holders.values());
  return [...holders]
    .filter(([, weight]) => weight === best)
    .map(([key]) => key);
}

/** A profile's own names as the app takes them: trimmed, without control
 * or bidirectional formatting characters. */
export const profileNames = (profile: Record<string, unknown>) =>
  [profile.display_name, profile.name]
    .map((name) => (typeof name === "string" ? name.trim() : ""))
    .filter((name) => !!name && !UNSAFE_NAME.test(name));
export const profileName = (profile: Record<string, unknown>) =>
  profileNames(profile)[0];
