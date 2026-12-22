import { invoke, isTauri } from "@tauri-apps/api/core";
import { hostContext, miniAppDocument, pageTitle } from "./document";
import {
  ENDED,
  lineSender,
  listen,
  putBack,
  stopApp,
  type AppEvent,
  type WindowView,
} from "./native";
import type { AppView } from "./view";

/** In CSS pixels, whatever the page asks for. */
const HEIGHT = { least: 160, most: 640, first: 320 };
/** So an app can't make the list jump about, or keep its Stop from under the
 * pointer: after a few changes in a row, each waits twice as long. */
const GROW = { every: 250, freely: 6, most: 8000 };
const ASK_WITHIN = 1200;

/** Why nothing runs here: another system, or a box that can't be sealed. */
type Refusal = "system" | "sealing";

/** The one mini app that runs, by where it was started: a message row can leave
 * the list and come back while its app keeps running. */
export type RunnerState = Readonly<{
  /** Undefined until the native side answers; null when one can run. */
  refusal: Refusal | null | undefined;
  running?: Readonly<{
    /** Its message. Another one can hold the very same code. */
    home: string;
    code: string;
    /** Unset while the box starts. */
    id?: number;
    /** It has drawn something at the height it wants. */
    ready: boolean;
    height: number;
    /** Shown in a window of its own. */
    away: boolean;
    stuck: boolean;
  }>;
  /** Why the last one ended. */
  note?: Readonly<{ home: string; code: string; text: string }>;
}>;

let state: RunnerState = { refusal: undefined };
const listeners = new Set<() => void>();
function update(next: RunnerState) {
  state = next;
  for (const listener of listeners) listener();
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
  // It starts a box to see, so once is enough.
  if (!asked) {
    asked = true;
    void refusal().then((why) => update({ ...state, refusal: why }));
  }
  return () => void listeners.delete(listener);
}

/** Reports once that an app has lost its place, until the returned release. */
export type Follow = (gone: () => void) => () => void;

type Run = {
  id?: number;
  send?: (line: string) => void;
  /** Where it is painted, and which of them speaks for it. */
  views: AppView[];
  front?: AppView | undefined;
  /** The size of the last picture, for a view that comes later. */
  picture: { w: number; h: number };
  cancelled: boolean;
  release(): void;
  grow?: ReturnType<typeof setTimeout> | undefined;
  /** When its height last changed, and how often without a rest. */
  grown: number;
  changes: number;
  look: string;
};
/** The run on screen. An earlier one may still report its end. */
let current: Run | undefined;

type Running = NonNullable<RunnerState["running"]>;
const change = (part: Partial<Running>) => {
  if (state.running)
    update({ ...state, running: { ...state.running, ...part } });
};

/** Runs `code` from message `home` for as long as `follow` says it has a place in Buzz. `node` is
 * that place, and `look` names its colors. */
export async function run(
  home: string,
  code: string,
  node: HTMLElement,
  look: string,
  follow: Follow,
) {
  // Opening one ends the one before it.
  current?.release();
  const own: Run = {
    picture: { w: 0, h: 0 },
    cancelled: false,
    changes: 0,
    grown: Number.NEGATIVE_INFINITY,
    look,
    views: [],
    release: () => {},
  };
  current = own;
  update({
    refusal: state.refusal,
    running: {
      home,
      code,
      ready: false,
      height: HEIGHT.first,
      away: false,
      stuck: false,
    },
  });
  const ended = (text?: string, why = state.refusal) => {
    if (current !== own) return;
    current = undefined;
    clearTimeout(own.grow);
    own.release();
    update({ refusal: why, ...(text && { note: { home, code, text } }) });
  };
  const hear = (event: AppEvent) => {
    if (current !== own) return;
    if (event.kind === "ended") {
      ended(ENDED[event.why]);
      return;
    }
    if (event.kind === "frame" || event.kind === "here")
      own.picture = { w: event.w, h: event.h };
    if (event.kind === "height") grow(own, event.height);
    else if (event.kind === "stuck") change({ stuck: event.stuck });
    else if (event.kind === "away") change({ away: true, stuck: false });
    else if (event.kind === "here") {
      change({ away: false });
      if (event.height) grow(own, event.height);
    } else {
      own.front?.hear(event);
      if (event.kind === "frame")
        for (const view of own.views) if (view !== own.front) view.copy(event);
    }
  };
  const context = hostContext(node);
  try {
    own.release = follow(stopRunning);
    const id = await invoke<number>("mini_app_run", {
      html: miniAppDocument(code, context),
      context,
      dark: context.theme === "dark",
      size: {
        w: Math.min(800, Math.max(40, Math.round(node.clientWidth))),
        h: HEIGHT.first,
        scale: Math.min(2, Math.max(1, Math.ceil(devicePixelRatio))),
      },
      onEvent: listen(hear),
    });
    if (current !== own) return;
    own.id = id;
    own.send = lineSender(id);
    change({ id });
    // A page that never says its height is shown as it is.
    setTimeout(() => current === own && change({ ready: true }), ASK_WITHIN);
    if (own.cancelled) stopRunning();
  } catch {
    if (current !== own) return;
    // Something may have changed since the first look. Then there's no Run.
    const why = await refusal();
    ended(own.cancelled ? undefined : "It couldn't start.", why);
  }
}

/** The app's page asks for a height. Buzz decides, and how often. */
function grow(own: Run, wanted: number) {
  const height = Math.min(HEIGHT.most, Math.max(HEIGHT.least, wanted));
  clearTimeout(own.grow);
  if (state.running?.height === height && own.grown > 0) return;
  const pause = Math.min(
    GROW.most,
    GROW.every * 2 ** Math.max(0, own.changes - GROW.freely),
  );
  const since = performance.now() - own.grown;
  if (since > 2 * pause) own.changes = 0;
  const wait = pause - since;
  const set = () => {
    own.grown = performance.now();
    own.changes++;
    if (current === own) change({ height });
  };
  if (wait > 0) own.grow = setTimeout(set, wait);
  else set();
}

/** Lines that only a view the reader sees or uses says. */
const HERE = /^(show$|move |focus)/;

/** Shows the running app in `view`, until the returned release. A message can
 * be drawn more than once: in the list and in its thread, or twice for a moment
 * while the list moves. One view speaks for the app at a time, and it is always
 * one the reader can see, if there is any. */
export function attach(make: (send: (line: string) => void) => AppView) {
  const own = current;
  if (!own?.send) return () => {};
  const { send, views } = own;
  const lead = (view: AppView) => {
    own.front = view;
    view.resume(own.picture.w, own.picture.h);
  };
  const next = () => views.find((view) => view.visible());
  const view: AppView = make((line) => {
    if (own.front !== view) {
      if (!HERE.test(line)) return;
      lead(view);
    } else if (line === "hide") {
      const other = next();
      if (other && other !== view) {
        lead(other);
        return;
      }
    }
    send(line);
  });
  views.push(view);
  if (!own.front || view.visible()) lead(view);
  return () => {
    view.destroy();
    views.splice(views.indexOf(view), 1);
    if (own.front !== view) return;
    own.front = undefined;
    const other = next() ?? views.at(-1);
    if (other) lead(other);
    else send("hide");
  };
}

/** Until its picture has the height it asked for, the cover stays. */
export function painted(height: number) {
  const { running } = state;
  if (
    (current?.grown ?? 0) > 0 &&
    running?.ready === false &&
    height === running.height
  )
    change({ ready: true });
}

/** Also ends one that is still starting. */
export function stopRunning() {
  if (!current) return;
  current.cancelled = true;
  stopApp(current.id ?? null);
}

/** Tells the app of Buzz's look at `node`, where its message is, if it changed. */
export function changeLook(node: HTMLElement, look: string) {
  if (current?.id === undefined || current.look === look) return;
  const { id } = current;
  current.look = look;
  const context = hostContext(node);
  void invoke("mini_app_look", {
    id,
    context,
    dark: context.theme === "dark",
  }).catch(() => {});
}

/** Moves the running app to its own window, as large as it is now. */
export async function openWindow(
  node: HTMLElement,
  who: { from: string; picture: string | null },
) {
  const { running } = state;
  if (running?.id === undefined) return;
  const view: WindowView = {
    ...who,
    title: pageTitle(running.code),
    code: running.code,
    w: Math.max(320, Math.round(node.clientWidth)),
    h: running.height + WINDOW_BAR,
  };
  await invoke("mini_app_float", { id: running.id, view }).catch(() => {});
}
/** The bar's height in `Window.module.css`. */
const WINDOW_BAR = 45;

export function bringBack() {
  if (current?.id !== undefined) putBack(current.id);
}
