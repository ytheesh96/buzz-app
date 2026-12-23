import { invoke, isTauri } from "@tauri-apps/api/core";
import type { RefObject } from "react";
import type { MakeView } from "./AppPlace";
import { hostContext, miniAppDocument, pageTitle } from "./document";
import {
  ENDED,
  LEFT,
  lineSender,
  listen,
  putBack,
  stopApp,
  type AppEvent,
  type WindowView,
} from "./native";
import { halt, heightOf, keepHeight, tryOut, waitForRun } from "./remembered";
import type { AppView } from "./view";

/** In CSS pixels, whatever the page asks for. */
export const HEIGHT = { least: 160, most: 640, first: 320 };
/** So an app can't make the list jump about, or keep its Stop from under the
 * pointer: after a few changes in a row, each waits twice as long. */
const GROW = { every: 250, freely: 6, most: 8000 };
const ASK_WITHIN = 1200;
/** A page may say a first height before its script has drawn it, so another one
 * than last time must stand this long, and any for an app nobody asked for. */
const SETTLES = { known: 1200, alone: 400 };

/** Why nothing runs here: another system, or a box that can't be sealed. */
type Refusal = "system" | "sealing";

/** So many run at once (`MOST` in `linux.rs`). */
const MOST = 3;
/** So long must an app be out of view to make room for another, and so long if
 * the reader has used it. */
export const MOMENT = 600;
const USED_KEEPS = 10 * 60 * 1000;
/** So long an app that the reader hasn't used goes on out of view. */
const UNUSED_KEEPS = 2 * 60 * 1000;
/** Longer than the native side waits for a box (`START_WITHIN` in `linux.rs`). */
export const LATE = 20_000;
export const TOO_LATE = "It didn't start in time.";
/** An app that takes Buzz down does so within this. */
const TRIED_WITHIN = 5000;
/** A box that can't be sealed may only have been slow, so it is tried again. */
const ASK_AGAIN = 30_000;
const LOOK_EVERY = 200;
/** An app that moves to another view of it is in none for a moment. It isn't
 * told that it is hidden unless that lasts: a game would pause. */
const HIDES_AFTER = 400;
/** An app that is back in its message is drawn there well within this. The box
 * may keep a new size back for a second (`PAINTS_WITHIN` in `screen.rs`). */
const RETURNS_WITHIN = 1200;
const MOST_NOTES = 20;

/** The author's name and picture. */
export type Who = Readonly<{ from: string; picture: string | null }>;

/** An app in a message. Another message can hold the very same code. */
type Where = Readonly<{ home: string; code: string }>;
export type Running = Where &
  Readonly<{
    /** For this page alone, from before the box is there. */
    key: number;
    /** The box has started. */
    started: boolean;
    /** It has drawn something at the height it wants. */
    ready: boolean;
    height: number;
    /** Shown in a window of its own. */
    away: boolean;
    /** Shown in the viewer over Buzz (`Large.tsx`), which says who it's from. */
    large?: Who | undefined;
    /** Back in its message, but not drawn at its size there yet. */
    returning: boolean;
    stuck: boolean;
    /** Nobody pressed Run. */
    alone: boolean;
  }>;

/** The apps that run, by where they were started: a message row can leave the
 * list and come back while its app keeps running. */
export type RunnerState = Readonly<{
  /** Undefined until the native side answers; null when one can run. */
  refusal: Refusal | null | undefined;
  running: readonly Running[];
  /** Why the last ones ended. */
  notes: readonly (Where & Readonly<{ text: string }>)[];
  /** One that ended by itself while it was open large, and why. The viewer stays
   * until the reader closes it, so no click meant for the app lands on Buzz. */
  over?: Readonly<{ app: Running; why: string }> | undefined;
  /** The code that is shown over Buzz, and whose it is. */
  source?: Source | undefined;
}>;
export type Source = Readonly<{
  code: string;
  from: string;
  /** Gets the focus back when the code closes. */
  opener: RefObject<HTMLElement | null>;
}>;

let state: RunnerState = { refusal: undefined, running: [], notes: [] };
const listeners = new Set<() => void>();
function update(next: RunnerState) {
  state = next;
  for (const listener of listeners) listener();
}

/** The last picture of an app that ended, by message and code. */
const pictures = new Map<string, string>();
const MOST_PICTURES = 8;
const nameOf = (it: Where) => `${it.home}\n${it.code}`;
export const lastPicture = (home: string, code: string) =>
  pictures.get(nameOf({ home, code }));
function keepPicture(name: string, canvas: HTMLCanvasElement) {
  canvas.toBlob(
    (blob) => {
      if (!blob) return;
      const drop = (old: string) => {
        URL.revokeObjectURL(pictures.get(old) ?? "");
        pictures.delete(old);
      };
      if (pictures.has(name)) drop(name);
      pictures.set(name, URL.createObjectURL(blob));
      for (const old of pictures.keys()) {
        if (pictures.size <= MOST_PICTURES) break;
        drop(old);
      }
      update({ ...state });
    },
    "image/jpeg",
    0.85,
  );
}
/** Only before its end, which empties its memory. While it is open large, the
 * picture from before that is kept: it has the message's shape. */
function takePicture(own: Run) {
  if (own.kept || shownOf(own)?.large) return;
  own.kept = savePicture(own);
}
function savePicture(own: Run) {
  const { id } = own;
  const { w, h } = own.picture;
  if (id === undefined || !w || !h) return false;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const context = canvas.getContext("2d", { alpha: false });
  const image = new ImageData(w, h);
  const { buffer } = image.data;
  if (!context || !globalThis.buzzFrameCopy?.(id, buffer, w, 0, 0, w, h))
    return false;
  context.putImageData(image, 0, 0);
  own.still = canvas;
  keepPicture(nameOf(own), canvas);
  return true;
}

/** Null when a mini app can run here. */
async function refusal(): Promise<Refusal | null> {
  if (!isTauri()) return "system";
  const why = await invoke<Refusal | null>("mini_app_available").catch(
    () => "system" as const,
  );
  // The pictures come through a helper in this very page.
  return why ?? (globalThis.buzzFrameCopy ? null : "sealing");
}

let asked = false;
export const snapshot = () => state;
export function subscribe(listener: () => void) {
  listeners.add(listener);
  // It starts a box to see, so it is asked once, and once more if that failed.
  if (!asked) {
    asked = true;
    const ask = async () => {
      const why = await refusal();
      update({ ...state, refusal: why });
      return why;
    };
    void ask().then((why) => {
      if (why === "sealing") setTimeout(ask, ASK_AGAIN);
    });
  }
  return () => void listeners.delete(listener);
}

/** Reports that an app has lost its place, until the returned release: `changed`
 * if its message was deleted or edited. */
export type Follow = (gone: (changed?: boolean) => void) => () => void;

type Run = {
  key: number;
  home: string;
  code: string;
  /** The reader started it or used it. */
  touched: boolean;
  /** When the reader last saw or used it, on `performance`'s clock. */
  seen: number;
  /** It ends for another reason than the reader's wish or its own fault. */
  excused: boolean;
  /** Its last picture is saved. */
  kept: boolean;
  /** Unset until the native side has made it, which is before it started. */
  id?: number;
  /** Its way in, once it has started. */
  send?: (line: string) => void;
  /** Where it is painted, and which of them speaks for it. */
  views: AppView[];
  front?: AppView | undefined;
  /** It is just being handed to a view, or from there on to a second one. */
  handing: number;
  /** The size of the last picture, for a view that comes later. */
  picture: { w: number; h: number; scale?: number };
  /** Which ways it can scroll where the pointer is. It says so only on a
   * change, so a new view starts from this. */
  sides: number;
  /** The message's last picture, while the app is shown elsewhere. It is there
   * at once, which an image from `pictures` isn't. */
  still?: HTMLCanvasElement | undefined;
  /** It is shown elsewhere, or about to be. */
  out: boolean;
  cancelled: boolean;
  /** Why its message took it away. */
  left?: string;
  release(): void;
  hides?: ReturnType<typeof setTimeout> | undefined;
  grow?: ReturnType<typeof setTimeout> | undefined;
  /** When its height last changed, and how often without a rest. */
  grown: number;
  changes: number;
  look: string;
  /** Its width in its message. */
  across: number;
  /** The height it asked for while it was open large, for its message. */
  wanted?: number | undefined;
};
/** Those in `state.running`. One that has ended may still be heard of, and
 * then it isn't in here. */
const runs = new Map<number, Run>();
let last = 0;
const shownOf = (own: Run) => state.running.find(({ key }) => key === own.key);
const change = (own: Run, part: Partial<Running>) => {
  if (runs.has(own.key))
    update({
      ...state,
      running: state.running.map((it) =>
        it.key === own.key ? { ...it, ...part } : it,
      ),
    });
};

/** A row can leave the list, so no view tells dependably when it is gone. */
let clock: ReturnType<typeof setInterval> | undefined;
function look() {
  const now = performance.now();
  for (const own of runs.values())
    if (shownOf(own)?.away || own.views.some((view) => view.seen()))
      own.seen = now;
    else if (!own.touched && own.send && now - own.seen >= UNUSED_KEEPS)
      void makeWay(own);
}

/** Whether `own` can make room: it is out of view, and if the reader used it,
 * for ten minutes. Never one in a window, or one that is still starting. */
const spare = (own: Run) =>
  runs.has(own.key) &&
  !!own.send &&
  !shownOf(own)?.away &&
  performance.now() - own.seen >= (own.touched ? USED_KEEPS : MOMENT) &&
  !own.views.some((view) => view.seen());

export const starting = () => [...runs.values()].some((own) => !own.send);

/** Why there is no room: as many run as can and none is spare, or the computer
 * is low on memory. */
export type Full = "full" | "memory";
/** Which apps have to end so that one more can run besides `own`: untouched
 * ones first, and the longest out of view first. */
export async function room(own?: Run): Promise<Run[] | Full> {
  const others = [...runs.values()].filter((it) => it !== own);
  const spares = others
    .filter(spare)
    .sort((a, b) => +a.touched - +b.touched || a.seen - b.seen);
  const end: Run[] = [];
  const enough = () =>
    // The first one is the reader's to risk.
    (own?.touched && end.length === others.length) ||
    invoke<boolean>("mini_app_room", {
      without: end.map(({ id }) => id),
    }).catch(() => false);
  for (;;) {
    const few = others.length - end.length < MOST;
    if (few && (await enough())) break;
    const next = spares.shift();
    if (!next) return few ? "memory" : "full";
    end.push(next);
  }
  // The reader may have come back to one meanwhile.
  return end.every(spare) ? end : room(own);
}

/** As many run as can, and none of them can make room. */
export const crowded = () =>
  [...runs.values()].filter((own) => !spare(own)).length >= MOST;

/** Ends an app nobody looks at. It may start again when the reader is back. */
async function makeWay(own: Run) {
  takePicture(own);
  own.excused = true;
  finish(own);
  if (own.id !== undefined) await stopApp(own.id);
}

/** `own` is over, whatever is still heard of it. */
function finish(own: Run, text?: string, refusal = state.refusal) {
  const app = shownOf(own);
  if (!runs.delete(own.key)) return;
  if (!runs.size) {
    clearInterval(clock);
    clock = undefined;
  }
  clearTimeout(own.grow);
  clearTimeout(own.hides);
  own.release();
  const ran = !!own.send;
  if (!own.excused) {
    if (ran || own.cancelled) halt(own.home, own.code, true);
    // The page goes in once the box is there, so this is hardly its fault.
    else waitForRun(own.home);
  }
  tryOut(own.home, own.code, false, ran);
  const canvas = own.front?.canvas;
  if (!own.kept && !app?.large && canvas?.width)
    keepPicture(nameOf(own), canvas);
  if (own.id !== undefined) globalThis.buzzFrameFree?.(own.id);
  const { home, code } = own;
  // After the reader's own Stop the viewer closes: the message says the rest.
  const why = own.left ?? (own.cancelled ? undefined : text);
  update({
    ...state,
    ...(app?.large && why ? { over: { app, why } } : {}),
    refusal,
    running: state.running.filter(({ key }) => key !== own.key),
    notes: text
      ? [...state.notes, { home, code, text }].slice(-MOST_NOTES)
      : state.notes,
  });
}

const NO_ROOM = {
  full: "Three apps are already running. Stop one first.",
  memory:
    "This computer is low on memory. Stop another app or close a program first.",
};

/** Runs `code` from message `home` for as long as `follow` says it has a place in Buzz. `node` is
 * that place, and `colors` names its look. `alone` if nobody pressed Run. */
export async function run(
  home: string,
  code: string,
  node: HTMLElement,
  colors: string,
  follow: Follow,
  alone = false,
) {
  const name = nameOf({ home, code });
  // The message can be on screen twice.
  if (state.running.some((it) => nameOf(it) === name)) return;
  const own: Run = {
    key: ++last,
    home,
    code,
    touched: !alone,
    seen: performance.now(),
    excused: false,
    kept: false,
    out: false,
    picture: { w: 0, h: 0 },
    sides: 0,
    cancelled: false,
    changes: 0,
    grown: Number.NEGATIVE_INFINITY,
    look: colors,
    across: Math.round(node.clientWidth),
    views: [],
    handing: 0,
    release: () => {},
  };
  runs.set(own.key, own);
  clock ??= setInterval(look, LOOK_EVERY);
  const first = heightOf(code) ?? HEIGHT.first;
  update({
    ...state,
    running: [
      ...state.running,
      {
        key: own.key,
        home,
        code,
        started: false,
        ready: false,
        height: first,
        away: false,
        returning: false,
        stuck: false,
        alone,
      },
    ],
    notes: state.notes.filter((it) => nameOf(it) !== name),
  });
  const over = () => !runs.has(own.key);
  const hear = (event: AppEvent) => {
    // Late words of an app that has ended concern nobody.
    if (over()) {
      if (event.kind === "made") void stopApp(event.id);
      return;
    }
    if (event.kind === "made") {
      own.id = event.id;
      if (own.cancelled) void stopApp(event.id);
    } else if (event.kind === "ended") finish(own, ENDED[event.why]);
    else if (event.kind === "height") {
      own.wanted = undefined;
      if (shownOf(own)?.large) own.wanted = event.height;
      else grow(own, event.height);
    } else if (event.kind === "stuck") change(own, { stuck: event.stuck });
    else if (event.kind === "away") change(own, { away: true, stuck: false });
    else if (event.kind === "here") {
      own.picture = { w: event.w, h: event.h };
      own.sides = event.sides;
      own.seen = performance.now();
      change(own, { away: false });
      comeBack(own);
      if (event.height) grow(own, event.height);
    } else {
      own.front?.hear(event);
      if (event.kind === "reach") own.sides = event.sides;
      if (event.kind === "frame")
        own.picture = {
          w: event.w,
          h: event.h,
          scale: own.front?.density() ?? 0,
        };
      if (event.kind === "frame")
        for (const view of own.views) if (view !== own.front) view.copy(event);
    }
  };
  const context = hostContext(node);
  setTimeout(() => {
    if (over() || own.send) return;
    if (own.id !== undefined) void stopApp(own.id);
    finish(own, own.cancelled ? undefined : TOO_LATE);
  }, LATE);
  try {
    own.release = follow((changed) => leave(own, changed));
    const end = await room(own);
    if (over()) return;
    if (own.cancelled) {
      finish(own);
      return;
    }
    if (typeof end === "string") {
      // That is no fault of the app's, so it may still start by itself.
      own.excused = true;
      finish(own, alone ? undefined : NO_ROOM[end]);
      return;
    }
    await Promise.all(end.map(makeWay));
    if (over()) return;
    if (alone) tryOut(home, code, true);
    else halt(home, code, false);
    const id = await invoke<number>("mini_app_run", {
      html: miniAppDocument(code, context),
      context,
      dark: context.theme === "dark",
      size: {
        w: Math.min(1600, Math.max(40, Math.round(node.clientWidth))),
        h: first,
        scale: Math.min(2, Math.max(1, Math.ceil(devicePixelRatio))),
      },
      onEvent: listen(hear),
    });
    if (over()) return;
    own.id = id;
    own.send = lineSender(id);
    own.seen = performance.now();
    change(own, { started: true });
    if (alone)
      setTimeout(() => !over() && tryOut(home, code, false), TRIED_WITHIN);
    // A page that never says its height is shown as it is.
    setTimeout(() => change(own, { ready: true }), ASK_WITHIN);
    if (own.cancelled) void stopApp(id);
  } catch {
    if (over()) return;
    // Something may have changed since the first look. Then there's no Run.
    const why = own.cancelled ? state.refusal : await refusal();
    finish(own, own.cancelled ? undefined : "It couldn't start.", why);
  }
}

/** The app's page asks for a height. Buzz decides, and how often. */
function grow(own: Run, wanted: number) {
  const height = Math.min(HEIGHT.most, Math.max(HEIGHT.least, wanted));
  clearTimeout(own.grow);
  if (shownOf(own)?.height === height && own.grown > 0) return;
  const pause = Math.min(
    GROW.most,
    GROW.every * 2 ** Math.max(0, own.changes - GROW.freely),
  );
  const since = performance.now() - own.grown;
  if (since > 2 * pause) own.changes = 0;
  let wait = pause - since;
  if (own.grown < 0 && shownOf(own)?.height !== height)
    wait = heightOf(own.code) ? SETTLES.known : own.touched ? 0 : SETTLES.alone;
  const set = () => {
    // Nobody asked for this one, so it may not push what is being read.
    if (!own.touched && own.front?.cut()) {
      own.grow = setTimeout(set, GROW.every);
      return;
    }
    own.grown = performance.now();
    own.changes++;
    if (!runs.has(own.key)) return;
    keepHeight(own.code, height);
    change(own, { height });
  };
  if (wait > 0) own.grow = setTimeout(set, wait);
  else set();
}

/** Lines that say the reader used it. Pointing at it isn't yet, nor is the
 * wheel: scrolling the list turns it over every app on the way. */
const USED = /^(button \d+ 1|key \d+ 1|text |paste )/;
/** Lines that only a view the reader sees or uses says. */
const HERE = /^(show$|move |focus|key \d+ 1|text |paste )/;

/** Shows running app `key` in a view, until the returned release. A message can
 * be drawn more than once: in the list and in its thread, or twice for a moment
 * while the list moves. One view speaks for the app at a time, and it is always
 * one the reader can see, if there is any. */
export function attach(key: number, make: MakeView) {
  const own = runs.get(key);
  if (!own?.send || own.id === undefined) return () => {};
  const { id, send, views } = own;
  const resume = (view: AppView) => {
    const { w, h, scale } = own.picture;
    view.resume(w, h, scale, own.sides);
  };
  const lead = (view: AppView) => {
    // While what it says still counts.
    if (own.front !== view) own.front?.letGo();
    own.front = view;
    own.handing++;
    try {
      resume(view);
    } finally {
      own.handing--;
    }
  };
  const next = () => views.find((view) => view.seen());
  const tell = (line: string) => {
    if (line === "hide") {
      clearTimeout(own.hides);
      own.hides = setTimeout(send, HIDES_AFTER, line);
      return;
    }
    if (line === "show") clearTimeout(own.hides);
    send(line);
  };
  const view: AppView = make(id, (line) => {
    if (USED.test(line)) {
      own.touched = true;
      own.seen = performance.now();
    }
    if (own.front !== view) {
      // What views say while it changes hands never takes it back, or two of
      // them could go on like that without end.
      if (own.handing || !HERE.test(line)) return;
      lead(view);
      // Out of sight, it went straight on to one that is seen.
      if (own.front !== view) return;
    } else if (line === "hide" && own.handing < 2) {
      const other = next();
      if (other && other !== view) {
        lead(other);
        return;
      }
    }
    tell(line);
  });
  views.push(view);
  if (!own.front || view.seen()) lead(view);
  // Not in charge yet, it shows the last picture. What it says is dropped.
  else resume(view);
  return () => {
    view.destroy();
    views.splice(views.indexOf(view), 1);
    if (own.front !== view) return;
    own.front = undefined;
    const other = next() ?? views.at(-1);
    if (other) lead(other);
    else tell("hide");
  };
}

/** Until its picture has the height it asked for, the cover stays. */
export function painted(key: number, height: number) {
  const own = runs.get(key);
  const shown = own && shownOf(own);
  if (!shown || height !== shown.height) return;
  if (shown.returning) isBack(own);
  if (own.grown > 0 && !shown.ready) change(own, { ready: true });
}

function end(own: Run) {
  takePicture(own);
  own.cancelled = true;
  // One without an id yet ends as soon as it has one.
  if (own.id !== undefined) void stopApp(own.id);
}

/** The reader's Stop. Also ends one that is still starting. */
export function stopRunning(key: number) {
  const own = runs.get(key);
  if (!own) return;
  // At once: Buzz may end before the box does.
  halt(own.home, own.code, true);
  end(own);
}

/** Apps that ended because their message changed. */
const changedOnce = new Set<string>();
/** Ends it because its place in Buzz is gone, which says nothing against
 * starting it by itself another time. But if its message changed and still
 * shows it, a second time would be a third soon. */
function leave(own: Run, changed = false) {
  if (own.cancelled) return;
  own.excused = !changed || !changedOnce.has(nameOf(own));
  if (changed) changedOnce.add(nameOf(own));
  own.left = changed ? LEFT.changed : LEFT.gone;
  end(own);
}
export function leaveAll() {
  for (const own of [...runs.values()]) {
    leave(own);
    // The viewer goes too, so there is nobody to tell.
    delete own.left;
  }
  closeOver();
  hideSource();
}

/** Tells the app of Buzz's look at `node`, where its message is, if it changed. */
export function changeLook(key: number, node: HTMLElement, look: string) {
  const own = runs.get(key);
  if (!own?.send || own.look === look) return;
  own.look = look;
  const context = hostContext(node);
  void invoke("mini_app_look", {
    id: own.id,
    context,
    dark: context.theme === "dark",
  }).catch(() => {});
}

/** Its last picture stays over it in the message until it is drawn there. */
function comeBack(own: Run) {
  own.out = false;
  change(own, { returning: true });
  setTimeout(() => isBack(own), RETURNS_WITHIN);
}
/** The picture that stood in for it is a few megabytes, so it goes. */
function isBack(own: Run) {
  change(own, { returning: false });
  if (!own.out) own.still = undefined;
}

/** Keeps what the message shows meanwhile, and its width there. */
function leaveMessage(own: Run) {
  own.touched = true;
  own.out = true;
  const shown = shownOf(own);
  if (shown?.large || shown?.returning) return;
  own.across = own.front?.across() ?? own.across;
  savePicture(own);
}

/** Opens a running app in the viewer over Buzz. It goes on as it is. */
export function openLarge(key: number, who: Who) {
  const own = runs.get(key);
  if (!own || !shownOf(own)?.ready) return;
  leaveMessage(own);
  change(own, { large: who });
}
/** The message's last picture of app `key`, which is shown elsewhere. */
export const stillOf = (key: number) => runs.get(key)?.still;

/** Shows an app's code over Buzz. In the message it would push the rest away
 * and lie under the app's own buttons. */
export const showSource = (source: Source) => update({ ...state, source });
export function hideSource() {
  if (state.source) update({ ...state, source: undefined });
}

/** Closes the viewer of one that has ended. */
export function closeOver() {
  if (state.over) update({ ...state, over: undefined });
}
export function closeLarge(key: number) {
  const own = runs.get(key);
  if (!own || !shownOf(own)?.large) return;
  change(own, { large: undefined });
  comeBack(own);
  // If its height there differs, it says so soon. Otherwise the last one holds.
  setTimeout(() => {
    if (own.wanted === undefined || shownOf(own)?.large) return;
    grow(own, own.wanted);
    own.wanted = undefined;
  }, RETURNS_WITHIN);
}

/** Moves a running app to its own window, as large as it is in its message. */
export async function openWindow(key: number, who: Who) {
  const own = runs.get(key);
  const shown = own && shownOf(own);
  if (!own || !shown?.started) return;
  const gone = own.out;
  leaveMessage(own);
  // What it asked for while it was open large says nothing of its message.
  own.wanted = undefined;
  const view: WindowView = {
    from: who.from,
    picture: who.picture,
    title: pageTitle(own.code),
    code: own.code,
    w: Math.max(320, own.across),
    h: shown.height + WINDOW_BAR,
  };
  await invoke("mini_app_float", { id: own.id, view }).catch(() => {
    // It stays in its message, unless it was already on its way elsewhere.
    if (gone || shownOf(own)?.large) return;
    own.out = false;
    if (!shownOf(own)?.returning) own.still = undefined;
  });
}
/** The bar's height in `Window.module.css`. */
const WINDOW_BAR = 45;

export function bringBack(key: number) {
  const id = runs.get(key)?.id;
  if (id !== undefined) putBack(id);
}
