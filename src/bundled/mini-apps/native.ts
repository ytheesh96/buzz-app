import { Channel, invoke } from "@tauri-apps/api/core";

/** What Buzz's native side says of one running app (`linux/inline.rs`, which
 * has checked it). The app's own words are only in `copied`. */
export type AppEvent =
  | { kind: "made"; id: number }
  | {
      kind: "frame";
      w: number;
      h: number;
      x: number;
      y: number;
      dw: number;
      dh: number;
    }
  | { kind: "cursor"; shape: number }
  | { kind: "height"; height: number }
  | { kind: "reach"; sides: number }
  | { kind: "out"; forward: boolean }
  | { kind: "caret"; x: number; y: number; h: number }
  | { kind: "copied"; text: string }
  | { kind: "stuck"; stuck: boolean }
  | { kind: "away" }
  | { kind: "here"; w: number; h: number; height: number; sides: number }
  | { kind: "look"; dark: boolean }
  | { kind: "ended"; why: "stopped" | "memory" | "crashed" };

/** What the window shows around the app (`View` in `mod.rs`). */
export type WindowView = Readonly<{
  title: string;
  from: string;
  picture: string | null;
  code: string;
  w: number;
  h: number;
}>;

declare global {
  /** From the helper that WebKit loads into this page (`linux/frames.c`):
   * a part of app `id`'s picture, and letting go of its memory. */
  var buzzFrameFree: ((id: number) => void) | undefined;
  var buzzFrameCopy:
    | ((
        id: number,
        into: ArrayBufferLike,
        across: number,
        x: number,
        y: number,
        w: number,
        h: number,
      ) => boolean)
    | undefined;
}

/** Sends lines to app `id` in order: each batch waits for the one before. */
export function lineSender(id: number) {
  let waiting: string[] = [];
  let busy = false;
  const flush = async () => {
    busy = true;
    while (waiting.length) {
      const lines = waiting;
      waiting = [];
      await invoke("mini_app_order", { id, lines }).catch(() => {});
    }
    busy = false;
  };
  return (line: string) => {
    // Only the last of several moves in a row matters.
    if (line.startsWith("move ") && waiting.at(-1)?.startsWith("move "))
      waiting.pop();
    waiting.push(line);
    if (!busy) void flush();
  };
}

export const listen = (hear: (event: AppEvent) => void) =>
  new Channel<AppEvent>(hear);
export const stopApp = (id: number | null) =>
  invoke("mini_app_stop", { id }).catch(() => {});
export const putBack = (id: number) =>
  void invoke("mini_app_put_back", { id }).catch(() => {});

/** The reader's own copy, brought out of the app. */
export const copyOut = (text: string) =>
  void invoke("clipboard_write_text", { text }).catch(() => {});

export const ENDED = {
  stopped: undefined,
  memory: "It used too much memory, so Buzz stopped it.",
  crashed: "It stopped unexpectedly.",
} as const;
/** Why it ended with its message, for a reader who has it open large. */
export const LEFT = {
  changed: "Its message was deleted or edited, so it ended.",
  gone: "Its message is no longer here, so it ended.",
} as const;
export const STUCK = "Not responding";
