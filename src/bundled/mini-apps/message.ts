import type { RelayData } from "../../features/relay/service";
import type { RelaySession } from "../../features/relay/session";

const DELETIONS = [5, 9005];
const EDIT = 40003;
/** A block's code leaves out how the message indents or quotes it. */
const bare = (text: string) => text.replace(/[\s>]+/gu, "");

const authors = new WeakMap<RelaySession, Map<string, string>>();
type View = ReturnType<RelaySession["observe"]>;

function viewOf(session: RelaySession, id: string): View | undefined {
  try {
    return session.observe([{ ids: [id], limit: 1 }]);
  } catch {
    // Too many views are open, or the session has closed.
    return undefined;
  }
}
function keep(session: RelaySession, id: string, view: View) {
  const key = view.snapshot().events.find((event) => event.id === id)?.pubkey;
  const known = authors.get(session) ?? new Map<string, string>();
  authors.set(session, known);
  if (key) known.set(id, key);
  return key;
}

/** The key that signed message `id`, if this session holds the message. An edit
 * of it can only be by the same author or the author's owner (`fold.ts`). */
export function authorOf(session: RelaySession, id: string) {
  const known = authors.get(session)?.get(id);
  if (known) return known;
  const view = viewOf(session, id);
  const key = view && keep(session, id, view);
  view?.dispose();
  return key;
}
/** Asks the relay for the message and calls `found` once it is there, until
 * the returned release. The list also draws rows from before a restart, which
 * the session doesn't hold, and at first there may be no connection: the view
 * asks again when there is. */
export function findAuthor(
  session: RelaySession,
  id: string,
  found: () => void,
) {
  const view = viewOf(session, id);
  const stop = view?.subscribe(() => {
    if (keep(session, id, view)) found();
  });
  void view?.refresh();
  return () => {
    stop?.();
    view?.dispose();
  };
}

/** Who wrote message `id`, as Buzz names them beside it. */
export function author(relay: RelayData, id: string) {
  const { session } = relay.snapshot();
  const key = authorOf(session, id);
  if (!key) return undefined;
  const profile = session.profiles.snapshot().get(key);
  const name = session.names.resolve(key, profile?.name ?? "");
  return {
    from: (name ?? "").replace(/[\s\p{C}]+/gu, " ").trim() || key.slice(0, 8),
    picture: (profile?.picture && session.media(profile.picture)) || null,
  };
}

/** Calls `gone` once the message is deleted, or edited so that it no longer
 * holds `code`, or the reader can no longer see it: they left its channel, signed out or switched community. */
export function followMessage(
  relay: RelayData,
  id: string,
  code: string,
  gone: () => void,
) {
  const { session } = relay.snapshot();
  const view = session.observe([
    { ids: [id], limit: 1 },
    { kinds: DELETIONS, "#e": [id], limit: 1 },
    { kinds: [EDIT], "#e": [id], limit: 20 },
  ]);
  let seen = false;
  const look = () => {
    const { events } = view.snapshot();
    const here = events.some((event) => event.id === id);
    const deleted = events.some((event) => DELETIONS.includes(event.kind));
    const edit = events
      .filter((event) => event.kind === EDIT)
      .reduce<(typeof events)[number] | undefined>(
        (last, event) =>
          last && last.created_at > event.created_at ? last : event,
        undefined,
      );
    const edited = edit && !bare(edit.content).includes(bare(code));
    if (
      deleted ||
      edited ||
      (seen && !here) ||
      relay.snapshot().session !== session
    )
      gone();
    seen ||= here;
  };
  const stops = [view.subscribe(look), relay.subscribe(look), view.dispose];
  look();
  // The session may not hold the message any more, only the row it drew.
  void view.refresh();
  return () => {
    for (const stop of stops) stop();
  };
}
