/** What outlives a page reload: the height an app took, so its message can keep
 * that room, and which apps may not start by themselves any more. */
const KEY = "buzz.mini-apps.v1";
const MOST = 200;

type Saved = {
  heights: [string, number][];
  halted: string[];
  /** Just started by themselves. */
  tried: string[];
  /** Buzz ended right after they last did: a crash, or just closed. */
  ended: string[];
};

function read(): Saved {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    const list = (value: unknown) => (Array.isArray(value) ? value : []);
    return {
      heights: list(saved?.heights).filter(
        (entry) => typeof entry?.[0] === "string" && entry[1] > 0,
      ),
      halted: list(saved?.halted).filter((key) => typeof key === "string"),
      tried: list(saved?.tried).filter((key) => typeof key === "string"),
      ended: list(saved?.ended).filter((key) => typeof key === "string"),
    };
  } catch {
    return { heights: [], halted: [], tried: [], ended: [] };
  }
}
const saved = read();
const heights = new Map(saved.heights);
const ended = new Set(saved.ended);
// Still marked from last time, twice in a row: Buzz goes down with it. Once may
// be a reader who closed Buzz just then.
const halted = new Set([
  ...saved.halted,
  ...saved.tried.filter((key) => ended.has(key)),
]);
for (const key of saved.tried) ended.add(key);
const tried = new Set<string>();

function write() {
  for (const all of [heights, halted, ended])
    for (const key of all.keys()) {
      if (all.size <= MOST) break;
      all.delete(key);
    }
  try {
    localStorage.setItem(
      KEY,
      JSON.stringify({
        heights: [...heights],
        halted: [...halted],
        tried: [...tried],
        ended: [...ended],
      }),
    );
  } catch {
    // Then only until Buzz closes.
  }
}

/** Short enough to keep, and other code gives another one. */
function short(code: string) {
  let a = 2166136261;
  let b = 5381;
  for (let at = 0; at < code.length; at++) {
    a = Math.imul(a ^ code.charCodeAt(at), 16777619);
    b = (Math.imul(b, 33) + code.charCodeAt(at)) | 0;
  }
  return [a, b, code.length].map((n) => (n >>> 0).toString(36)).join("-");
}

export const heightOf = (code: string) => heights.get(short(code));
export function keepHeight(code: string, height: number) {
  const key = short(code);
  if (heights.get(key) === height) return;
  heights.delete(key);
  heights.set(key, height);
  write();
}

const app = (home: string, code: string) => `${home}:${short(code)}`;
/** Messages whose app didn't get as far as running: only Run starts one there
 * until Buzz closes. */
const failed = new Set<string>();
const listeners = new Set<() => void>();
/** Reports that `isHalted` may have changed. */
export function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}
const tell = () => {
  for (const listener of listeners) listener();
};
export function waitForRun(home: string) {
  failed.add(home);
  tell();
}
/** The reader stopped an app in message `home`, or it broke: only Run starts
 * one there again, also after an edit. */
export const isHalted = (home: string) =>
  failed.has(home) || [...halted].some((key) => key.startsWith(`${home}:`));
const mark =
  (all: Set<string>) => (home: string, code: string, on: boolean) => {
    const key = app(home, code);
    if (all.has(key) === on) return;
    if (on) all.add(key);
    else all.delete(key);
    write();
  };
const markHalted = mark(halted);
export function halt(home: string, code: string, on: boolean) {
  if (on) {
    markHalted(home, code, true);
    return tell();
  }
  // Run also undoes a Stop from before an edit.
  if (!isHalted(home)) return;
  failed.delete(home);
  for (const key of halted) if (key.startsWith(`${home}:`)) halted.delete(key);
  write();
  tell();
}
/** An app is about to start by itself. If Buzz ends before the mark is taken
 * off, twice in a row, the app doesn't start by itself again. One that never
 * `ran` says nothing about the time before. */
export function tryOut(home: string, code: string, on: boolean, ran = true) {
  if (!on && ran) ended.delete(app(home, code));
  mark(tried)(home, code, on);
}
