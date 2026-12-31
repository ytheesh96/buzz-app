import type { DeviceSetting } from "../../shared/device-settings";
import { deviceChoicePreference } from "./device-preference";

export type DetailsDisplay = "collapsed" | "open";

/** Device-local display of the latest details message from one of the
 * viewer's agents in a conversation: open in full, the default, or its brief
 * with Show more like the rest. */
const preference = deviceChoicePreference<DetailsDisplay>(
  "buzz-latest-details-display.v1",
  "buzz-latest-details-display-changed",
  "open",
  (saved) => (saved === "collapsed" ? saved : "open"),
);
export const {
  read: detailsDisplayPreference,
  set: setDetailsDisplayPreference,
} = preference;
export function useDetailsDisplayPreference() {
  return {
    display: preference.usePreference(),
    unsaved: preference.useSaveError() !== null,
  };
}

/** How your agent's latest details message shows, as a device setting. */
export const detailsDisplaySetting = {
  key: "conversations.latest_agent_message",
  description:
    "Open your agent's latest longer message in a channel or thread in full, or show it collapsed to its opening summary with Show more like earlier ones.",
  schema: { type: "string", enum: ["collapsed", "open"] },
  ...preference.setting,
} as const satisfies DeviceSetting;
