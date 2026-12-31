import type { SearchSort } from "../../app/shell/useSearchMessages";
import type { DeviceSetting } from "../../shared/device-settings";
import { deviceChoicePreference } from "../messages/device-preference";

/** Device-local order each new search starts with, where it offers a choice. */
const preference = deviceChoicePreference<SearchSort>(
  "buzz-search-message-sort.v1",
  "buzz-search-message-sort-changed",
  "relevance",
  (saved) => (saved === "newest" ? saved : "relevance"),
);
export const { read: messageSortPreference, set: setMessageSortPreference } =
  preference;
export function useMessageSortPreference() {
  return {
    sort: preference.usePreference(),
    unsaved: preference.useSaveError() !== null,
  };
}

/** Default search message sort order as a device setting. */
export const messageSortSetting = {
  key: "search.message_sort",
  description:
    "Default order for new searches of a single conversation: most relevant or most recent.",
  schema: { type: "string", enum: ["relevance", "newest"] },
  applies: "New searches only, where the relay supports sorting.",
  ...preference.setting,
} as const satisfies DeviceSetting;
