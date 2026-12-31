import { useState } from "react";

/** The fields that change together as one setting. */
export type SettingGroup<C> = Readonly<{
  keys: readonly (keyof C)[];
  /** Those of them a save publishes ahead of the rest, which stay on this
   * device: the config then shows them alone for a while. */
  first?: readonly (keyof C)[];
}>;
/** Every setting, by name. A field in none isn't edited in the form: it
 * follows the saved config. */
type SettingGroups<C, G extends string> = Readonly<Record<G, SettingGroup<C>>>;

type Draft<C, G> = {
  key: string;
  saved: C;
  value: C;
  conflicts: G[];
  submitted?: C;
  awaiting?: G[];
};

// Values, not identity: config readers normalize every render, and a setting
// may be a list or a map.
const same = <C>(a: C, b: C, keys: readonly (keyof C)[]) =>
  keys.every((key) => JSON.stringify(a[key]) === JSON.stringify(b[key]));
const copy = <C>(from: C, keys: readonly (keyof C)[]) =>
  Object.fromEntries(keys.map((key) => [key, from[key]])) as Partial<C>;

// A settled save promise is not proof of refusal: publication may still arrive.
// Keep newer intent until observed acknowledgement or an explicit choice.
const editedSinceSubmission = <C, G extends string>(
  state: Draft<C, G>,
  group: G,
  keys: readonly (keyof C)[],
) =>
  !!state.submitted &&
  !!state.awaiting?.includes(group) &&
  !same(state.value, state.submitted, keys);

/** Each group merges on its own; the fields within one travel together. */
function reconcile<C, G extends string>(
  prior: Draft<C, G>,
  saved: C,
  groups: SettingGroups<C, G>,
): Draft<C, G> {
  let value = saved;
  const conflicts: G[] = [];
  const awaiting = [...(prior.awaiting ?? [])];
  for (const group of Object.keys(groups) as G[]) {
    const { keys, first } = groups[group];
    // Publication may arrive before or after the save promise, including a
    // partial save. Acknowledging submitted values must preserve later edits.
    const submitted = awaiting.includes(group) ? prior.submitted : undefined;
    const acknowledged = submitted && same(saved, submitted, keys);
    const base = acknowledged ? submitted : prior.saved;
    const arriving =
      submitted &&
      first &&
      same(saved, { ...prior.saved, ...copy(submitted, first) }, keys);
    if (acknowledged) awaiting.splice(awaiting.indexOf(group), 1);
    if (
      same(prior.value, base, keys) &&
      !editedSinceSubmission(prior, group, keys)
    )
      continue;
    value = { ...value, ...copy(prior.value, keys) };
    if (
      !same(value, saved, keys) &&
      (prior.conflicts.includes(group) ||
        !(arriving || same(saved, base, keys)))
    )
      conflicts.push(group);
  }
  return { ...prior, saved, value, conflicts, awaiting };
}

/** Unsaved edits to `saved` that outlive changes made elsewhere: an untouched
 * group follows them, and an edited one is kept, as a conflict to resolve once
 * both sides changed it. `key` names what is edited; another starts afresh.
 * While `saved` isn't `available`, the last one that was still counts. */
export function useSettingsDraft<C, G extends string>(
  key: string,
  saved: C,
  groups: SettingGroups<C, G>,
  available = true,
) {
  const names = Object.keys(groups) as G[];
  const [stored, setStored] = useState<Draft<C, G>>({
    key,
    saved,
    value: saved,
    conflicts: [],
  });
  let state = stored;
  if (stored.key !== key) {
    state = { key, saved, value: saved, conflicts: [] };
    setStored(state);
  } else if (
    available &&
    JSON.stringify(stored.saved) !== JSON.stringify(saved)
  ) {
    state = reconcile(stored, saved, groups);
    setStored(state);
  }
  return {
    draft: state.value,
    latest: state.saved,
    changed: names.some(
      (group) =>
        !same(state.value, state.saved, groups[group].keys) ||
        editedSinceSubmission(state, group, groups[group].keys),
    ),
    conflicts: state.conflicts,
    setDraft(value: C) {
      setStored((prior) =>
        prior.key !== key
          ? prior
          : {
              ...prior,
              value,
              conflicts: prior.conflicts.filter(
                (group) => !same(value, prior.saved, groups[group].keys),
              ),
            },
      );
    },
    resolve(group: G, useSaved: boolean) {
      setStored((prior) =>
        prior.key !== key
          ? prior
          : {
              ...prior,
              value: useSaved
                ? { ...prior.value, ...copy(prior.saved, groups[group].keys) }
                : prior.value,
              conflicts: prior.conflicts.filter((item) => item !== group),
              awaiting: (prior.awaiting ?? []).filter((item) => item !== group),
            },
      );
    },
    /** Saving `value`, made from this render's draft. An edit made since, as
     * while the save was being checked, stays. */
    submitted(value: C) {
      setStored((prior) => {
        if (prior.key !== key) return prior;
        let receipt = value;
        let kept = value;
        const awaiting = names.filter((group) => {
          const { keys } = groups[group];
          if (!same(prior.value, state.value, keys))
            kept = { ...kept, ...copy(prior.value, keys) };
          if (!same(value, prior.saved, keys)) return true;
          // A retry matching our local snapshot may perform no write. It
          // cannot acknowledge or supersede an earlier uncertain submission.
          if (prior.submitted && prior.awaiting?.includes(group)) {
            receipt = { ...receipt, ...copy(prior.submitted, keys) };
            return true;
          }
          return false;
        });
        return { ...prior, value: kept, submitted: receipt, awaiting };
      });
    },
  };
}
