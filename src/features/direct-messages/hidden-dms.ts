import { readView, subscribeView } from "../../shared/view-state";

type MessageHead = Readonly<{ id: string; createdAt: number }>;
export type HiddenDm = {
  id: string;
  // Keeps one hide identifiable through enrichment; JSON persistence omits it.
  hideGeneration: symbol;
  baseline?: MessageHead | null;
  knownIds?: readonly string[];
};
export const hiddenDmsKey = "hidden-dms";

export function restoreHiddenDms(scope: string): HiddenDm[] {
  const saved = readView<unknown>(scope, hiddenDmsKey, []);
  if (!Array.isArray(saved)) return [];
  return saved.flatMap((entry) => {
    if (!entry || typeof entry !== "object" || typeof entry.id !== "string")
      return [];
    const baseline = entry.baseline;
    const knownIds = entry.knownIds;
    return [
      {
        id: entry.id,
        hideGeneration: Symbol(),
        ...(baseline === null ||
        (baseline &&
          typeof baseline === "object" &&
          typeof baseline.id === "string" &&
          typeof baseline.createdAt === "number" &&
          Number.isFinite(baseline.createdAt))
          ? { baseline }
          : {}),
        ...(Array.isArray(knownIds) &&
        knownIds.every((id): id is string => typeof id === "string")
          ? { knownIds }
          : {}),
      },
    ];
  });
}

export function savedHiddenDmIds(scope: string): ReadonlySet<string> {
  return new Set(restoreHiddenDms(scope).map((entry) => entry.id));
}

export function subscribeHiddenDms(scope: string, notify: () => void) {
  return subscribeView(scope, notify, hiddenDmsKey);
}
