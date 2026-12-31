import type { DeviceSetting } from "../../shared/device-settings";
import { deviceChoicePreference } from "./device-preference";

/** inline opens threads, profiles and link panels as dialogs over the view
 * they were opened from instead of as tabs; main and side open them in a tab
 * in that pane. `placeOpening` is where that choice is made. */
export type ThreadPlacement = "inline" | "main" | "side";

/** Device-local default for new openings, never an instruction to move
 * existing tabs. Inline unless the viewer chose a pane; the first inline
 * thread's intro is where they can opt out. */
const preference = deviceChoicePreference<ThreadPlacement>(
  "buzz-thread-placement.v1",
  "buzz-thread-placement-changed",
  "inline",
  (saved) => (saved === "main" || saved === "side" ? saved : "inline"),
);
export const {
  read: threadPlacementPreference,
  set: setThreadPlacementPreference,
} = preference;

/** The pane a new thread tab opens in. Inline is not a pane: a thread that
 * still opens as a tab, as a link does, opens in the side pane. */
export function threadTabPane(): "main" | "side" {
  return threadPlacementPreference() === "main" ? "main" : "side";
}
export function useThreadPlacementPreference() {
  return {
    placement: preference.usePreference(),
    unsaved: preference.useSaveError() !== null,
  };
}

/** Thread placement as a device setting. */
export const threadPlacementSetting = {
  key: "conversations.thread_placement",
  description:
    "Where new threads open: inline over the conversation, or in a tab in the side pane or the main pane. Inline also opens profiles and link panels over the view they were opened from.",
  schema: { type: "string", enum: ["side", "main", "inline"] },
  applies:
    "New openings only; open tabs stay where they are, Solo threads always open in the side pane, and under inline calls, canvases and apps still open as tabs.",
  ...preference.setting,
} as const satisfies DeviceSetting;
