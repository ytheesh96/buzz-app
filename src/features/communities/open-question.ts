/** The popups that open by themselves to ask about something sent to this
 * person (a private link offer, a machine invite) take turns: a second click
 * on one must never land on another's Allow or Accept. */

let holder: object | undefined;
/** Who has the turn after `holder`, ahead of anyone else who waits. */
let next: object | undefined;
const listeners = new Set<() => void>();

function set(asker: object | undefined) {
  holder = asker;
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
  /** For a popup that opens as another's closes: takes the turn now, or
   * straight from its holder, so nobody else gets it in between. */
  claimNext(asker: object) {
    if (!holder) set(asker);
    else if (holder !== asker) next = asker;
  },
  /** `asker`'s popup closed, so the next one may open. */
  release(asker: object) {
    if (next === asker) next = undefined;
    if (holder !== asker) return;
    const after = next;
    next = undefined;
    set(after);
  },
});
