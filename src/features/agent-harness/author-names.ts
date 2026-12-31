// The names a turn's prompt shows beside each message's pubkey.
import type { AgentReads } from "../agents/reads";
import { messageAuthor } from "../relay/fold";
import { relayedFromClaim } from "../relay/relayed-from";
import type { AuthorNames, ContextMessage } from "./turn-records";

/** How long a turn waits for profiles before naming whom it can. */
export const AUTHOR_NAMES_TIMEOUT_MS = 2_000;

/** Reads the profiles of these messages' authors, for at most
 * `AUTHOR_NAMES_TIMEOUT_MS`, and gives each author's names once known. A
 * message the signing authority posted for someone is theirs. A turn without
 * the reads names no one. */
export async function readAuthorNames(
  reads: Pick<AgentReads, "profiles" | "authorNames"> | undefined,
  messages: readonly ContextMessage[],
  signingAuthority?: string,
): Promise<(pubkey: string) => AuthorNames | undefined> {
  const names = reads?.authorNames?.bind(reads);
  if (!reads || !names) return () => undefined;
  const pubkeys = [
    ...new Set(
      messages.flatMap((message) => [
        messageAuthor(message, signingAuthority),
        // The agents it and its edit name as relayed from, for `relayed_from`.
        ...[message, message.edit].flatMap(
          (item) =>
            (item && relayedFromClaim({ kind: 9, tags: item.tags })?.agent) ??
            [],
        ),
      ]),
    ),
  ];
  if (pubkeys.length) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      reads.profiles(pubkeys).catch(() => undefined),
      new Promise((resolve) => {
        timer = setTimeout(resolve, AUTHOR_NAMES_TIMEOUT_MS);
      }),
    ]);
    clearTimeout(timer);
  }
  return names;
}
