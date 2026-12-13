import { useLayoutEffect, useRef, useState } from "react";

/** Stable functions that call the latest of `callbacks`, which must keep the same keys. */
export function useLatestCallbacks<
  T extends { [K in keyof T]: (...args: never[]) => unknown },
>(callbacks: T): T {
  const latest = useRef(callbacks);
  useLayoutEffect(() => {
    latest.current = callbacks;
  });
  const [stable] = useState(
    () =>
      Object.fromEntries(
        (Object.keys(callbacks) as (keyof T)[]).map((key) => [
          key,
          (...args: never[]) => latest.current[key](...args),
        ]),
      ) as T,
  );
  return stable;
}

/** The previous list while `list` holds the same entries, else `list`. */
export function useEqualList<T>(
  list: readonly T[],
  same: (a: T, b: T) => boolean,
): readonly T[] {
  const [kept, setKept] = useState(list);
  if (
    kept !== list &&
    (kept.length !== list.length ||
      kept.some((item, index) => !same(item, list[index] as T)))
  ) {
    setKept(list);
    return list;
  }
  return kept;
}
