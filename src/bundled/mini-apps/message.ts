import type { RelayData } from "../../features/relay/service";

const DELETIONS = [5, 9005];

/** Calls `gone` once the message is deleted, or the reader can no longer see
 * it: they left its channel, signed out or switched community. */
export function followMessage(relay: RelayData, id: string, gone: () => void) {
  const { session } = relay.snapshot();
  const view = session.observe([
    { ids: [id], limit: 1 },
    { kinds: DELETIONS, "#e": [id], limit: 1 },
  ]);
  let seen = false;
  const look = () => {
    const { events } = view.snapshot();
    const here = events.some((event) => event.id === id);
    const deleted = events.some((event) => DELETIONS.includes(event.kind));
    if (deleted || (seen && !here) || relay.snapshot().session !== session)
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
