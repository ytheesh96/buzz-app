import type { RelayData } from "../../features/relay/service";
import type { RelaySession } from "../../features/relay/session";
import { foldMessages } from "../../features/relay/fold";

const DELETIONS = [5, 9005];
const EDIT = 40003;
/** A block's code leaves out how the message indents or quotes it. */
const bare = (text: string) => text.replace(/[\s>]+/gu, "");

const authors = new WeakMap<RelaySession, Map<string, string>>();
type View = ReturnType<RelaySession["observe"]>;

function viewOf(
  session: RelaySession,
  ...filters: Parameters<RelaySession["observe"]>[0]
): View | undefined {
  try {
    return session.observe(filters);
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
  const view = viewOf(session, { ids: [id], limit: 1 });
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
  const view = viewOf(session, { ids: [id], limit: 1 });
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
 * holds `code` (`changed`), or the reader can no longer see it: they left its
 * channel, signed out or switched community. Which edits count is the message
 * list's rule (`foldMessages`): not a stranger's, nor one that was withdrawn. */
export function followMessage(
  relay: RelayData,
  id: string,
  code: string,
  gone: (changed?: boolean) => void,
) {
  const { session } = relay.snapshot();
  const view = session.observe([
    { ids: [id], limit: 1 },
    { kinds: DELETIONS, "#e": [id], limit: 1 },
    { kinds: [EDIT], "#e": [id], limit: 20 },
  ]);
  let seen = false;
  /** What withdraws the edits. */
  let removals: { of: string; view: View; stop(): void } | undefined;
  const removalsOf = (edits: readonly { id: string }[]) => {
    const ids = edits.map((edit) => edit.id).sort();
    if (removals?.of === ids.join()) return removals.view.snapshot();
    removals?.stop();
    removals = undefined;
    const limit = 5 * ids.length;
    const view = viewOf(session, { kinds: DELETIONS, "#e": ids, limit });
    if (!view) return undefined;
    const stop = view.subscribe(look);
    removals = {
      of: ids.join(),
      view,
      stop() {
        stop();
        view.dispose();
      },
    };
    void view.refresh();
    return view.snapshot();
  };
  /** Its text as the list shows it. Nothing while that isn't sure. */
  const text = (events: ReturnType<View["snapshot"]>["events"]) => {
    const edits = events.filter((event) => event.kind === EDIT);
    if (!edits.length) return undefined;
    const message = events.find((event) => event.id === id);
    const channel = message?.tags.find(([name]) => name === "h")?.[1];
    if (!channel) return undefined;
    const withdrawn = removalsOf(edits);
    if (withdrawn?.status !== "ready" && withdrawn?.status !== "error")
      return undefined;
    const [row] = foldMessages(
      channel,
      session.relayAuthor ?? "",
      [...events, ...withdrawn.events],
      {
        includeReplies: true,
        signingAuthority: session.workflowAuthority,
        agentOwner: session.profiles.owner,
      },
    );
    return row?.content;
  };
  function look() {
    const { events } = view.snapshot();
    const here = events.some((event) => event.id === id);
    const deleted = events.some((event) => DELETIONS.includes(event.kind));
    if (relay.snapshot().session !== session) return gone();
    const now = deleted ? undefined : text(events);
    if (deleted || (now !== undefined && !bare(now).includes(bare(code))))
      gone(true);
    else if (seen && !here) gone();
    seen ||= here;
  }
  const stops = [
    view.subscribe(look),
    relay.subscribe(look),
    // An edit by an agent's owner counts once the owner is known.
    session.profiles.subscribe(look),
    view.dispose,
    () => removals?.stop(),
  ];
  look();
  // The session may not hold the message any more, only the row it drew.
  void view.refresh();
  return () => {
    for (const stop of stops) stop();
  };
}
