import { invoke } from "@tauri-apps/api/core";
import { holder } from "./runner";
import { sight } from "./sight";

/** So long must an app be in view, and the one it replaces out of it. */
const MOMENT = 600;
const EVERY = 200;
/** Farther than this between two looks is scrolling past. */
const FAST = 100;
const ASK_MEMORY_AGAIN = 5000;

/** Why the next app can't start by itself now, or `soon`. */
export type Turn = "soon" | "seen" | "used" | "memory";

type Waiting = { node: HTMLElement; start(): void; top: number; since: number };
const waiting = new Set<Waiting>();
const listeners = new Set<() => void>();
let turn: Turn = "soon";
let clock: ReturnType<typeof setInterval> | undefined;
/** When there was last no room for another. */
let full = Number.NEGATIVE_INFINITY;
let lowUntil = Number.NEGATIVE_INFINITY;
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
    const { mostly, cut, top } = sight(app.node);
    const rests = mostly && !cut && Math.abs(top - app.top) < FAST;
    app.top = top;
    if (!rests) app.since = Number.POSITIVE_INFINITY;
    else if (app.since > now) app.since = now;
    // Of several, the newest: the lowest one.
    if (now - app.since >= MOMENT && !(next && next.top > top)) next = app;
  }
  const held = holder();
  if (held) full = now;
  say(held ?? (now < lowUntil ? "memory" : "soon"));
  if (!next || turn !== "soon" || now - full < MOMENT || asking) return;
  void begin(next);
}

async function begin(app: Waiting) {
  asking = true;
  const room = await invoke<boolean>("mini_app_room").catch(() => false);
  asking = false;
  if (!room) {
    lowUntil = performance.now() + ASK_MEMORY_AGAIN;
    say("memory");
  } else if (waiting.has(app) && !holder()) {
    waiting.delete(app);
    app.start();
  }
}
