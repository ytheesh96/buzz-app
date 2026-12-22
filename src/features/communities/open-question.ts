/** The popups that open by themselves to ask about something sent to this
 * person (a private link offer, a machine invite) take turns: a second click
 * on one must never land on another's Allow or Accept. */

let holder: object | undefined;
const listeners = new Set<() => void>();

function set(next: object | undefined) {
  holder = next;
  for (const listener of [...listeners]) listener();
}

export const openQuestion = Object.freeze({
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  /** Whose popup is open, if any. */
  holder: () => holder,
  /** Takes the turn for `asker`: false while another has it. */
  claim(asker: object) {
    if (!holder) set(asker);
    return holder === asker;
  },
  /** `asker`'s popup closed, so the next one may open. */
  release(asker: object) {
    if (holder === asker) set(undefined);
  },
});
