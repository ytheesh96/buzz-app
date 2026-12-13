import {
  ARCHIVE_UNREAD,
  HEX_KEY,
  VERIFIED_UNREAD,
  archiveDeadline,
  profileName,
  profileNames,
  relayAuthorityOf,
  verifiedAliases,
  within,
} from "./names";
import type { BuzzClient, BuzzEvent, Context, Filter } from "../client";
import {
  PROFILE_SEARCH_MAX,
  PROFILE_SEARCH_QUERY_MAX,
} from "../../features/relay/profile-search";
import {
  type RelayEvent,
  hasEventProof,
  newer,
} from "../../features/relay/events";
import type { RelayReader } from "../../features/relay/reader";
import {
  VERIFIED_PROFILE_BATCH,
  type VerifiedProfile,
  type VerifiedProfileAuthority,
  verifiedProfile,
  verifiedProfileFilter,
  verifiedProfileSubject,
} from "../../features/relay/verified-profile";
import { createIdentityArchives } from "../../features/relay/identity-archives";
import { newest } from "./format";
import { normalizeName } from "../../features/search/person-match";
import { npubEncode } from "nostr-tools/nip19";
import { parse, pubkey } from "./args";

/** The bottom of `Tools`: the call's cache, members, and identity, profile and name lookups. */
export class PeopleTools {
  private readonly cache = new Map<string, Promise<unknown>>();
  constructor(
    readonly client: BuzzClient,
    readonly context: Context,
  ) {}

  private once<T>(key: string, load: () => Promise<T>) {
    let value = this.cache.get(key) as Promise<T> | undefined;
    if (!value) {
      value = load();
      this.cache.set(key, value);
    }
    return value;
  }

  members(channel: string) {
    return this.once(`members/${channel}`, () => this.roster(channel));
  }

  /** The channel's members now, uncached. */
  async roster(channel: string) {
    const [list] = await this.client.query([
      { kinds: [39002], "#d": [channel], limit: 1 },
    ]);
    return (list?.tags ?? [])
      .filter((t) => t[0] === "p" && t[1])
      .map((t) => ({ pubkey: t[1] as string, role: t[3] || "member" }));
  }

  /** The standalone host's relay key lookup, made once per call however
   * many reads need it. */
  private relayAuthorLookup() {
    const { relayAuthorLookup } = this.client;
    return relayAuthorLookup && this.once("relay-author", relayAuthorLookup);
  }

  /** The relay's key: rejects when it can't be learned now, or by
   * `deadline`; undefined when the relay has none. */
  async relayKey(deadline?: number): Promise<string | undefined> {
    const { relayAuthor } = this.client;
    const lookup = this.relayAuthorLookup();
    if (relayAuthor !== undefined || !lookup) return relayAuthor;
    if (deadline === undefined) return lookup;
    const found = await within(
      deadline,
      lookup.then((key) => ({ key })),
      undefined,
    );
    if (!found) throw new Error("The relay's key took too long");
    return found.key;
  }

  /** The community's verified-profile authority: the host's, or else one
   * taken from the relay's key (`key`, learned when not given). Undefined
   * when there is none; rejects when it can't be learned. */
  async verifiedAuthority(
    key?: Promise<string | undefined>,
    deadline?: number,
  ): Promise<VerifiedProfileAuthority | undefined> {
    const { verifiedProfileAuthority } = this.client;
    if (!verifiedProfileAuthority)
      return relayAuthorityOf(await (key ?? this.relayKey(deadline)));
    const found = Promise.resolve(verifiedProfileAuthority());
    if (deadline === undefined) return found;
    const answer = await within(
      deadline,
      found.then((authority) => ({ authority })),
      undefined,
    );
    if (!answer)
      throw new Error("The verified-profile authority took too long");
    return answer.authority;
  }

  /** The relay's signed NIP-IA archive list, its key learned and the list
   * read fresh by `deadline`; undefined when it can't be, so callers
   * fail open. Only the relay's NIP-11 self key signs it: the standalone
   * lookup, or the app's signing authority, never its contact key. A host that
   * gives neither can't tell; a relay with no self key archives no one. */
  async archivedIdentities(
    deadline: number,
    lookup = this.relayAuthorLookup(),
  ): Promise<ReadonlySet<string> | undefined> {
    const client = this.client;
    if (!lookup && !("signingAuthority" in client)) return undefined;
    let late = false;
    let archives: ReturnType<typeof createIdentityArchives> | undefined;
    const read = async () => {
      const authority = lookup ? await lookup : client.signingAuthority;
      if (!authority) return new Set<string>();
      if (late) return undefined;
      archives = createIdentityArchives(
        {
          async read(filters, options) {
            const signal = options?.signal;
            const events = await new Promise<readonly BuzzEvent[]>(
              (resolve, reject) => {
                const stop = () => reject(signal?.reason);
                signal?.addEventListener("abort", stop, { once: true });
                client
                  .query(filters as readonly Filter[])
                  .then(resolve, reject);
              },
            );
            // The connection admits signed events; anything else is no evidence.
            if (
              !events.every((event) =>
                hasEventProof(event as unknown as RelayEvent),
              )
            )
              throw new Error("Unsigned archive snapshot");
            return events as unknown as readonly RelayEvent[];
          },
        } as RelayReader,
        authority,
      );
      await archives.queries.refresh();
      const snapshot = archives.queries.snapshot();
      return snapshot.status === "ready"
        ? new Set(snapshot.archived)
        : undefined;
    };
    try {
      return await within(
        deadline,
        read().catch(() => undefined),
        undefined,
      );
    } finally {
      late = true;
      // Aborts a read still held open.
      archives?.dispose();
    }
  }

  /** Fails, naming them, when the relay archived any of `people`; otherwise
   * "", or a warning line when the archive list can't be read. */
  async unarchived(
    people: readonly string[],
    outcome: string,
    deadline = archiveDeadline(),
  ) {
    if (!people.length) return "";
    const archived = await this.archivedIdentities(deadline);
    if (!archived)
      return `\n${ARCHIVE_UNREAD}, so archived identities were not checked.`;
    const gone = people.filter((key) => archived.has(key));
    if (!gone.length) return "";
    // The list alone decides; a name only helps say who, in the time left.
    const names =
      Date.now() < deadline
        ? await within(
            deadline,
            this.names(gone).catch(() => undefined),
            undefined,
          )
        : undefined;
    throw new Error(
      `${gone.map((key) => `${names?.get(key) ?? key} (${key})`).join(", ")} ${gone.length > 1 ? "are" : "is"} archived. ${outcome}`,
    );
  }

  /** People matching `q`. With `deadline`, a verified-name read still open
   * then is stopped and the search goes on with the verification it found. */
  async searchPeople(
    q: string,
    verifiedAuthority = this.verifiedAuthority(),
    deadline?: number,
  ) {
    let unknownKey = false;
    const [named, authority] = await Promise.all([
      [...q].length <= PROFILE_SEARCH_QUERY_MAX
        ? this.client.searchProfiles?.(q, PROFILE_SEARCH_MAX)
        : undefined,
      verifiedAuthority.catch(() => {
        unknownKey = true;
        return undefined;
      }),
    ]);
    const profiles = newest(
      named?.filter((event) => event.kind === 0) ??
        (await this.client.query([{ kinds: [0], search: q, limit: 100 }])),
    );
    const order = [
      ...new Set(
        (named ?? profiles).flatMap((event) =>
          event.kind === 0
            ? [event.pubkey]
            : (authority &&
                verifiedProfileSubject(event as RelayEvent, authority)) ||
              [],
        ),
      ),
    ];
    const heads = named?.filter((event) => event.kind !== 0) ?? [];
    const stop = new AbortController();
    const read = this.verifiedNamesBy(authority, order, heads, stop.signal);
    const { names: verified, failed } = await (deadline === undefined
      ? read
      : within(deadline, read, undefined)
          .then(
            async (found) =>
              found ?? {
                ...(await this.verifiedNamesBy(
                  authority,
                  order,
                  heads,
                  undefined,
                  false,
                )),
                failed: true,
              },
          )
          .finally(() => stop.abort()));
    return {
      searched: !!named,
      profiles,
      verified,
      order,
      unverified: unknownKey || failed,
    };
  }

  async author(value: string) {
    if (value === "me") return this.client.pubkey;
    try {
      return pubkey(value);
    } catch {}
    const { profiles, verified, unverified } = await this.searchPeople(
      value.toLowerCase(),
    );
    if (unverified)
      throw new Error("Couldn't check verified names; try again.");
    const names = new Map(
      profiles.map((event) => [
        event.pubkey,
        profileNames(parse(event.content)),
      ]),
    );
    const handle = normalizeName(value);
    const named = (aliases: readonly string[]) =>
      aliases.some((name) => normalizeName(name) === handle);
    const holders = [...new Set([...names.keys(), ...verified.keys()])].filter(
      (key) =>
        named([
          ...(names.get(key) ?? []),
          ...verifiedAliases(verified.get(key)),
        ]),
    );
    // A relay-verified name outranks a name someone gave their own profile.
    const verifiedHolders = holders.filter((key) =>
      named(verifiedAliases(verified.get(key))),
    );
    const found = verifiedHolders.length ? verifiedHolders : holders;
    if (found.length > 1)
      throw new Error(
        `${found.length} people are named ${value}; give their npub.\n${found
          .map((key) => npubEncode(key))
          .join("\n")}`,
      );
    if (!found[0]) throw new Error(`No one is named ${value}.`);
    return found[0];
  }

  /** Display names of `pubkeys` that have one: the relay-verified name
   * first, then the name in their profile. */
  async names(pubkeys: readonly string[]) {
    return (await this.people(pubkeys)).names;
  }

  /** `names`, with the verified `@username` of each verified person, the
   * handle that tags them. */
  async people(pubkeys: readonly string[]) {
    const wanted = [...new Set(pubkeys)];
    const names = new Map<string, string>();
    const usernames = new Map<string, string>();
    if (!wanted.length) return { names, usernames };
    const [profiles, verified] = await Promise.all([
      this.client.query([
        { kinds: [0], authors: wanted, limit: wanted.length },
      ]),
      this.verifiedNames(wanted),
    ]);
    for (const event of newest(profiles)) {
      const name = profileName(parse(event.content));
      if (name) names.set(event.pubkey, name);
    }
    for (const [key, found] of verified) {
      names.set(key, found.displayName);
      usernames.set(key, found.username);
    }
    return { names, usernames };
  }

  /** The profiles and relay-verified names of `pubkeys`. */
  async directory(
    pubkeys: readonly string[],
    deadline = archiveDeadline(),
    strict = false,
  ) {
    const wanted = [...new Set(pubkeys)];
    const profiles = new Map<string, Record<string, unknown>>();
    if (!wanted.length)
      return { profiles, verified: new Map<string, VerifiedProfile>() };
    const [events, verified] = await Promise.all([
      this.client.query([
        { kinds: [0], authors: wanted, limit: wanted.length },
      ]),
      this.verifiedNames(wanted, deadline, undefined, strict),
    ]);
    for (const event of newest(events))
      profiles.set(event.pubkey, parse(event.content));
    return { profiles, verified };
  }

  /** The relay's verified names (kind 30382) for `pubkeys`, read as the app
   * reads them, so `send` and the app agree on who is verified. None without
   * the relay's key, and none when the key or the names can't be read by
   * `deadline`, so a stalled read leaves callers the names people gave
   * themselves; `strict` rejects instead, for a check that must not pass on
   * names it could not read. */
  async verifiedNames(
    pubkeys: readonly string[],
    deadline = archiveDeadline(),
    authority = this.verifiedAuthority(undefined, deadline),
    strict = false,
  ) {
    const none = new Map<string, VerifiedProfile>();
    const stop = new AbortController();
    const read = authority
      .then((found) => this.verifiedNamesBy(found, pubkeys, [], stop.signal))
      .then(
        ({ names, failed }) => (strict && failed ? undefined : names),
        () => (strict ? undefined : none),
      );
    try {
      const names = await within(deadline, read, strict ? undefined : none);
      if (!names) throw new Error(VERIFIED_UNREAD);
      return names;
    } finally {
      // A read still open past the deadline is no longer wanted.
      stop.abort();
    }
  }

  private async verifiedNamesBy(
    authority: VerifiedProfileAuthority | undefined,
    pubkeys: readonly string[],
    known: readonly unknown[] = [],
    signal?: AbortSignal,
    read = true,
  ) {
    const names = new Map<string, VerifiedProfile>();
    let failed = false;
    if (!authority) return { names, failed };
    const subjects = [...new Set(pubkeys)].filter((key) => HEX_KEY.test(key));
    const batches: string[][] = [];
    for (let at = 0; read && at < subjects.length; at += VERIFIED_PROFILE_BATCH)
      batches.push(subjects.slice(at, at + VERIFIED_PROFILE_BATCH));
    const found = [
      ...known,
      ...(
        await Promise.all(
          batches.map((batch) =>
            this.client
              .query([verifiedProfileFilter(authority.pubkey, batch)], {
                signal,
              })
              .catch(() => {
                failed = true;
                return [];
              }),
          ),
        )
      ).flat(),
    ];
    // The newest event at each address decides; a newer malformed or
    // retracted one leaves the person unverified, as in the app.
    const latest = new Map<string, RelayEvent>();
    for (const item of found) {
      const event = item as unknown as RelayEvent;
      const subject = verifiedProfileSubject(event, authority);
      if (!subject || !subjects.includes(subject)) continue;
      latest.set(subject, newer(latest.get(subject), event));
    }
    for (const [subject, event] of latest) {
      const verified = verifiedProfile(event, authority, true);
      if (verified) names.set(subject, verified);
    }
    return { names, failed };
  }
}
