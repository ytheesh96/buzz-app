/** What outlives a page reload: the height an app took, so its message can keep
 * that room, and which apps may not start by themselves any more. */
const KEY = "buzz.mini-apps.v1";
const MOST = 200;

type Saved = {
  heights: [string, number][];
  halted: string[];
  /** Just started by themselves. */
  tried: string[];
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
    };
  } catch {
    return { heights: [], halted: [], tried: [] };
  }
}
const saved = read();
const heights = new Map(saved.heights);
// Still marked from last time: Buzz went down with it.
const halted = new Set([...saved.halted, ...saved.tried]);
const tried = new Set<string>();

function write() {
  for (const all of [heights, halted])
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
/** The reader stopped an app in message `home`, or it broke: only Run starts
 * one there again, also after an edit. */
export const isHalted = (home: string) =>
  [...halted].some((key) => key.startsWith(`${home}:`));
const mark =
  (all: Set<string>) => (home: string, code: string, on: boolean) => {
    const key = app(home, code);
    if (all.has(key) === on) return;
    if (on) all.add(key);
    else all.delete(key);
    write();
  };
export const halt = mark(halted);
/** An app is about to start by itself. If Buzz ends before the mark is taken
 * off, the app doesn't start by itself again. */
export const tryOut = mark(tried);
