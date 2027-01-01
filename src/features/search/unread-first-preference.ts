import type { DeviceSetting } from "../../shared/device-settings";
import { devicePreference } from "../messages/device-preference";

/** Device-local choice to lead an empty search with unread conversations. */
const preference = devicePreference(
  "buzz-search-unread-first.v1",
  "buzz-search-unread-first-changed",
  true,
);
export const { read: unreadFirstPreference, set: setUnreadFirstPreference } =
  preference;
export function useUnreadFirstPreference() {
  return {
    enabled: preference.usePreference(),
    unsaved: preference.useSaveError() !== null,
  };
}

/** Leading an empty search with unread conversations as a device setting. */
export const unreadFirstSetting = {
  key: "search.unread_first",
  description:
    "With nothing typed, search leads with unread channels and DMs and selects the newest.",
  schema: { type: "boolean" },
  ...preference.setting,
} as const satisfies DeviceSetting;
