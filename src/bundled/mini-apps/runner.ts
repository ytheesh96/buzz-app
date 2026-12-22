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

export async function run(code: string, node: HTMLElement) {
  const running = { code };
  // Opening one ends the one before it.
  update({ available: state.available, running });
  const context = hostContext(node);
  const onEnd = new Channel<EndReason>((reason) => {
    if (state.running?.code !== code) return;
    const text = NOTES[reason];
    update({
      available: state.available,
      ...(text && { note: { code, text } }),
    });
  });
  try {
    const id = await invoke<number>("mini_app_run", {
      html: miniAppDocument(code, context),
      context,
      dark: context.theme === "dark",
      onEnd,
    });
    if (state.running === running) update({ ...state, running: { code, id } });
  } catch (error) {
    if (state.running === running)
      update({
        available: state.available,
        note: { code, text: String(error) },
      });
  }
}

export function stopRunning() {
  const id = state.running?.id;
  if (id !== undefined) void invoke("mini_app_stop", { id });
}
