import { type Full, MOMENT, room, starting } from "./runner";
import { sight } from "./sight";

const EVERY = 200;
/** Farther than this between two looks is scrolling past. */
const FAST = 100;
/** Low memory rarely passes as fast as a reader scrolls. */
const ASK_AGAIN = { full: 200, memory: 5000 };

/** Why the next app can't start by itself now, or `soon`. */
export type Turn = "soon" | Full;

type Waiting = { node: HTMLElement; start(): void; top: number; since: number };
const waiting = new Set<Waiting>();
const listeners = new Set<() => void>();
let turn: Turn = "soon";
let clock: ReturnType<typeof setInterval> | undefined;
/** There was no room, so it needn't be asked again before this. */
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

/** Starts an app once the reader rests on it and there is room, until the
 * returned release. `start` is called at most once. */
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
  let next: Waiting | undefined;
  for (const app of waiting) {
    const { mostly, top } = sight(app.node);
    const rests = mostly && Math.abs(top - app.top) < FAST;
    app.top = top;
    if (!rests) app.since = Number.POSITIVE_INFINITY;
    else if (app.since > now) app.since = now;
    // Of several, the newest: the lowest one.
    if (now - app.since >= MOMENT && !(next && next.top > top)) next = app;
  }
  // One at a time: each start keeps a core busy for a moment.
  if (next && now >= until && !asking && !starting()) void begin(next);
}

async function begin(app: Waiting) {
  asking = true;
  const found = await room();
  asking = false;
  if (typeof found === "string") {
    until = performance.now() + ASK_AGAIN[found];
    say(found);
    return;
  }
  say("soon");
  if (!waiting.delete(app)) return;
  // It asks again, and ends the apps that have to make room.
  app.start();
}
