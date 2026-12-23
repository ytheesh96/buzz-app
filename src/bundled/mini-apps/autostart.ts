import { crowded, type Full, MOMENT, room, starting } from "./runner";
import { sight } from "./sight";

const EVERY = 200;
/** Farther than this between two looks is scrolling past. */
const FAST = 100;
/** Low memory rarely passes as fast as a reader scrolls. */
const ASK_MEMORY_AGAIN = 5000;

/** Why the next app can't start by itself now, or `soon`. */
export type Turn = "soon" | Full;

type Waiting = { node: HTMLElement; start(): void; top: number; since: number };
const waiting = new Set<Waiting>();
const listeners = new Set<() => void>();
let turn: Turn = "soon";
let clock: ReturnType<typeof setInterval> | undefined;
/** There was too little memory, so it needn't be asked again before this. */
let until = Number.NEGATIVE_INFINITY;
let asking = false;

export const snapshot = () => turn;
export function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}
function say(next: Turn) {
  if (turn === next) return;
  turn = next;
  for (const listener of listeners) listener();
}

/** Starts an app once the reader rests where any of it is in view and there is
 * room, until the returned release. `start` is called at most once. */
export function whenSeen(node: HTMLElement, start: () => void) {
  const own: Waiting = {
    node,
    start,
    top: Number.NaN,
    since: Number.POSITIVE_INFINITY,
  };
  waiting.add(own);
  clock ??= setInterval(look, EVERY);
  return () => {
    waiting.delete(own);
    if (waiting.size) return;
    clearInterval(clock);
    clock = undefined;
  };
}

function look() {
  const now = performance.now();
  // The list draws rows out of sight and then moves them in, which neither a
  // scroll event nor WebKit's observer reports dependably.
  let next: { app: Waiting; top: number; mostly: boolean } | undefined;
  for (const app of waiting) {
    // The app alone, not Buzz's line below it: with only that in view it would
    // end as unused, and start again.
    const { seen, mostly, top } = sight(
      (app.node.firstElementChild as HTMLElement | null) ?? app.node,
    );
    const rests = seen && Math.abs(top - app.top) < FAST;
    app.top = top;
    if (!rests) app.since = Number.POSITIVE_INFINITY;
    else if (app.since > now) app.since = now;
    if (now - app.since < MOMENT) continue;
    // Of several, one that is mostly in view, and then the newest: the lowest.
    // The others get their turn too. A tall one may stay cut off for good.
    if (!next || (mostly === next.mostly ? top >= next.top : mostly))
      next = { app, top, mostly };
  }
  // Only once one is kept waiting: others may still leave the view.
  const full = !!next && crowded();
  say(full ? "full" : now < until ? "memory" : "soon");
  // One at a time: each start keeps a core busy for a moment.
  if (next && !full && now >= until && !asking && !starting())
    void begin(next.app);
}

async function begin(app: Waiting) {
  asking = true;
  const found = await room();
  asking = false;
  if (found === "memory") until = performance.now() + ASK_MEMORY_AGAIN;
  if (typeof found === "string") return say(found);
  if (!waiting.delete(app)) return;
  // It asks again, and ends the apps that have to make room.
  app.start();
}
