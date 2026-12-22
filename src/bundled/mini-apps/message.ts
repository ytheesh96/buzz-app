import type { RelayData } from "../../features/relay/service";

const DELETIONS = [5, 9005];
const EDIT = 40003;
/** A block's code leaves out how the message indents or quotes it. */
const bare = (text: string) => text.replace(/[\s>]+/gu, "");

/** Who wrote message `id`, as Buzz names them beside it. */
export function author(relay: RelayData, id: string) {
  const { session } = relay.snapshot();
  const view = session.observe([{ ids: [id], limit: 1 }]);
  const key = view.snapshot().events.find((event) => event.id === id)?.pubkey;
  view.dispose();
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
