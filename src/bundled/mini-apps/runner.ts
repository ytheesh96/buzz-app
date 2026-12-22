import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { hostContext, miniAppDocument } from "./document";

type EndReason = "stopped" | "closed" | "memory" | "crashed";
/** The one mini app that runs, by its code: a message row can leave the list
 * and come back while its app keeps running. */
export type RunnerState = Readonly<{
  /** Undefined until the native side answers. */
  available: boolean | undefined;
  running?: Readonly<{ code: string; id?: number }>;
  /** Why the last one ended, when the reader didn't end it. */
  note?: Readonly<{ code: string; text: string }>;
}>;

const NOTES: Partial<Record<EndReason, string>> = {
  memory: "Stopped: it used too much memory.",
  crashed: "It stopped unexpectedly.",
};

let state: RunnerState = { available: undefined };
const listeners = new Set<() => void>();
function update(next: RunnerState) {
  state = next;
  for (const listener of listeners) listener();
}

export const snapshot = () => state;
export function subscribe(listener: () => void) {
  listeners.add(listener);
  if (state.available === undefined && listeners.size === 1)
    void (
      isTauri()
        ? invoke<boolean>("mini_app_available").catch(() => false)
        : Promise.resolve(false)
    ).then((available) => update({ ...state, available }));
  return () => void listeners.delete(listener);
}

/** Reports once that an app has lost its place, until the returned release. */
export type Follow = (gone: () => void) => () => void;

let release = () => {};
/** The run on screen. An earlier one may still report its end. */
let current: { cancelled: boolean } | undefined;

/** Runs `code` for as long as `follow` says it has a place in Buzz. */
export async function run(code: string, node: HTMLElement, follow: Follow) {
  // Opening one ends the one before it.
  release();
  const own = { cancelled: false };
  current = own;
  update({ available: state.available, running: { code } });
  const ended = (text?: string, available = state.available) => {
    if (current !== own) return;
    current = undefined;
    release();
    release = () => {};
    update({ available, ...(text && { note: { code, text } }) });
  };
  const context = hostContext(node);
  const onEnd = new Channel<EndReason>((reason) => ended(NOTES[reason]));
  try {
    release = follow(stopRunning);
    const id = await invoke<number>("mini_app_run", {
      html: miniAppDocument(code, context),
      context,
      dark: context.theme === "dark",
      onEnd,
    });
    if (current !== own) return;
    update({ ...state, running: { code, id } });
    if (own.cancelled) stopRunning();
  } catch (error) {
    if (current !== own) return;
    // Something may have changed since the first look. Then there's no Run.
    const available = await invoke<boolean>("mini_app_available").catch(
      () => false,
    );
    ended(own.cancelled ? undefined : String(error), available);
  }
}

/** Also ends one that is still starting. */
export function stopRunning() {
  if (!current) return;
  current.cancelled = true;
  void invoke("mini_app_stop", { id: state.running?.id ?? null });
}
