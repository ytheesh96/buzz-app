import {
  type ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type {
  Agent,
  Agents,
  SessionUsage,
} from "../../features/agents/service";
import { relayOrigin } from "../../features/communities/destination";
import { PROCESS_LIMIT } from "../../features/host/service";
import { ownerUsage } from "../../features/agents/owner-view";
import { followChannels, ownerReads } from "../../features/agents/reads";
import {
  type UsageCache,
  usageCache,
  usageCacheGeneration,
} from "../../features/agents/session-usage";
import type { Navigation } from "../../features/navigation/controller";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  ArrowsClockwiseIcon,
  ChartBarIcon,
  InfoIcon,
} from "../../shared/design-system/icons";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { Button } from "../../shared/design-system/ui/Button";
import { EmptyState } from "../../shared/design-system/ui/EmptyState";
import { Header, InlineHeader } from "../../shared/design-system/ui/Header";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { Input, type InputProps } from "../../shared/design-system/ui/Input";
import { NavigationItem } from "../../shared/design-system/ui/NavigationItem";
import { Select } from "../../shared/design-system/ui/Select";
import { readView, writeView } from "../../shared/view-state";
import { agentTarget } from "../agents/routes";
import styles from "./Usage.module.css";
import { DailyCostChart, type Series } from "./DailyCostChart";
import { amount, cost, count, percent } from "./format";
import { loadPrices } from "./pricing";
import { loadSummary, saveSummary, summarize, type Summary } from "./saved";
import {
  type AgentUsage,
  dayCount,
  dayStart,
  DEFAULT_DAYS,
  lastDays,
  merge,
  modelName,
  type Period,
  since,
  stats,
  type Total,
} from "./stats";

const RANGES = {
  "1": "Today",
  "7": "Last 7 days",
  "30": "Last 30 days",
  "90": "Last 3 months",
  custom: "Custom",
} as const;
type Range = keyof typeof RANGES;
/** The period shown until another is chosen. */
const DEFAULT_RANGE = String(DEFAULT_DAYS) as Range;
/** The days a custom period starts with, ending today. */
const CUSTOM_DAYS = 30;
/** How far back a custom period can start: the usage kept goes back a year. */
const OLDEST_DAYS = 365;
/** How long after a failed read it is tried once more, before it is reported:
 * a read can fail while the computer is busy, as when the app starts. */
const RETRY_MS = 500;
/** The least time between screen updates while agents are read: a harness can
 * report many times a second, and each update sums every session again. */
const UPDATE_MS = 250;
/** The chart's series colors. */
const SERIES = 4;
const ALL = "all";

type Filters = {
  /** The nearest of the periods earlier versions offer, which read it. */
  days: 7 | 30;
  range: Range;
  /** A custom period's first and last days, as `YYYY-MM-DD`. */
  from: string;
  to: string;
  agent: string;
  harness: string;
};
const filtersKey = "usage:filters";
const isRange = (value: unknown): value is Range =>
  typeof value === "string" && Object.hasOwn(RANGES, value);
/** A local day as `YYYY-MM-DD`, as a date input has it. */
const dateOf = (at: number) => {
  const date = new Date(at);
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
};
/** A `YYYY-MM-DD`'s local midnight, or undefined when it is not one. */
const dayOf = (value: unknown) => {
  const match =
    typeof value === "string" && /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return undefined;
  const at = new Date(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
  ).getTime();
  return dateOf(at) === value ? at : undefined;
};
/** The custom period's days, kept within `oldest <= start <= end <= today`. */
function customDays(from: unknown, to: unknown, today: number) {
  const oldest = dayStart(today, OLDEST_DAYS);
  const end = Math.max(Math.min(dayOf(to) ?? today, today), oldest);
  const start = Math.max(
    Math.min(dayOf(from) ?? dayStart(end, CUSTOM_DAYS - 1), end),
    oldest,
  );
  return { from: dateOf(start), to: dateOf(end) };
}
/** The days the filters show, ending today unless custom. */
function periodOf({ range, from, to }: Filters, today: number): Period {
  if (range === "custom") {
    const days = customDays(from, to, today);
    return {
      start: dayOf(days.from) ?? today,
      end: dayStart(dayOf(days.to) ?? today, -1),
    };
  }
  return lastDays(today, Number(range));
}
/** Saved choices are per device/viewer/community; a field that is missing or
 * not one of its kind uses its default. Without a scope, none are kept. */
function readFilters(scope: string | undefined, today: number): Filters {
  const saved = scope ? readView<unknown>(scope, filtersKey, undefined) : {};
  const field = (key: keyof Filters): unknown =>
    saved && typeof saved === "object"
      ? (saved as Record<string, unknown>)[key]
      : undefined;
  const agent = field("agent");
  const harness = field("harness");
  const days = field("days");
  const range = field("range");
  const chosen = isRange(range)
    ? range
    : days === 7 || days === 30
      ? (String(days) as Range)
      : DEFAULT_RANGE;
  return {
    days: chosen === "1" || chosen === "7" ? 7 : 30,
    range: chosen,
    ...customDays(field("from"), field("to"), today),
    agent: typeof agent === "string" ? agent : ALL,
    harness: typeof harness === "string" ? harness : ALL,
  };
}

type Load = Readonly<{
  usage: readonly AgentUsage[];
  /** Agents whose sessions could not be read this time. */
  failed: readonly Agent[];
  /** Why each agent that failed could not be read, by `keyOf`. */
  reasons: ReadonlyMap<string, string>;
  /** Agents whose sessions are still being read. */
  pending: readonly Agent[];
  /** Agents being read from earlier than before, by `keyOf`: what was found
   * of them falls short of the period. */
  widening?: ReadonlySet<string> | undefined;
  /** Whether the price data failed to load, so costs are not estimated. */
  unpriced: boolean;
  /** When the last read of every agent ended. */
  at?: number | undefined;
}>;
/** Each membership's own: the same agent in another community reads apart. */
const keyOf = (agent: Agent) => `${agent.key}:${agent.type}`;
/** The agent as a read sees it: a rename or new configuration reads again. */
const readKey = (agent: Agent) =>
  JSON.stringify([keyOf(agent), agent.name, agent.config]);

/** Where an agent's own things open: as its owner, in its community. */
export const scopeOf = (agent: Agent) => ({
  viewer: agent.owner,
  communityOrigin: relayOrigin(agent.relay),
});

/** What Usage last showed, by view scope, so reopening it shows that at
 * once while it reads again; and from when each agent, by `readKey`, has been
 * read or tried. Both last until the app restarts or the scope's usage cache
 * is cleared. */
const kept = new Map<
  string,
  {
    load?: Load | undefined;
    covered: Map<string, number>;
    generation: number;
  }
>();
/** Without a scope, nothing is kept past the page. */
const keptFor = (scope: string | undefined) => {
  const generation = scope ? usageCacheGeneration(scope) : 0;
  const found = scope ? kept.get(scope) : undefined;
  const entry = (found?.generation === generation && found) || {
    covered: new Map<string, number>(),
    generation,
  };
  if (scope) kept.set(scope, entry);
  return entry;
};

/** Reads each agent's sessions from its type, from `from`, again when the
 * agents or `reload` change, and for agents not yet read from that far back
 * when `from` moves earlier; earlier results stay shown meanwhile. Each
 * agent's read is shown as it finishes, and what it has so far as its type
 * gives it, merged over what earlier ones found, so a slow harness holds up
 * only its own agents; an agent that cannot be read keeps what was found
 * before. */
function useUsage(
  agents: Agents,
  keys: string,
  reload: number,
  from: number,
  scope: string | undefined,
) {
  const [store] = useState(() => keptFor(scope));
  const [load, setShown] = useState(store.load);
  const published = useRef(0);
  const waiting = useRef<ReturnType<typeof setTimeout>>(undefined);
  const publish = () => {
    clearTimeout(waiting.current);
    waiting.current = undefined;
    published.current = Date.now();
    setShown(store.load);
  };
  /** Keeps what `next` gives at once, and shows it with whatever else arrives
   * within `UPDATE_MS` of the last update, or right away when `now`. */
  const setLoad = (
    next: (current: Load | undefined) => Load | undefined,
    now = false,
  ) => {
    store.load = next(store.load);
    const wait = published.current + UPDATE_MS - Date.now();
    if (now || wait <= 0) publish();
    else waiting.current ??= setTimeout(publish, wait);
  };
  const asked = useRef<{ keys: string; reload: number }>(undefined);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Refresh reads the same agents again.
  useEffect(() => {
    const fresh =
      asked.current?.keys !== keys || asked.current.reload !== reload;
    asked.current = { keys, reload };
    const wanted = new Set(keys.split("\n"));
    const types = agents.types();
    const present = agents
      .snapshot()
      .agents.filter((agent) => wanted.has(readKey(agent)));
    // A longer period reads only the agents not read that far back.
    const targets = present.filter(
      (agent) =>
        fresh || (store.covered.get(readKey(agent)) ?? Infinity) > from,
    );
    if (!fresh && !targets.length) {
      setLoad(
        (current) =>
          current?.pending.length ? { ...current, pending: [] } : current,
        true,
      );
      return;
    }
    const controller = new AbortController();
    const pending = new Set(targets.map(keyOf));
    const failed = new Map<string, string>();
    const here = new Set(present.map(keyOf));
    const read = new Set(targets.map(keyOf));
    const widening = new Set(
      targets
        .filter(
          (agent) => (store.covered.get(readKey(agent)) ?? Infinity) > from,
        )
        .map(keyOf),
    );
    // What agents no longer here found goes, as on a switch of community.
    setLoad(
      (current) =>
        current && {
          ...current,
          usage: current.usage.filter((entry) => here.has(keyOf(entry.agent))),
          failed: current.failed.filter((agent) => here.has(keyOf(agent))),
          pending: targets,
          widening,
          // Until these reads end, this isn't a finished result to save.
          at: undefined,
        },
      true,
    );
    // Without price data, estimates show as unknown rates rather than wrong.
    const prices = loadPrices().then(
      () => false,
      () => true,
    );
    const withRead = (
      current: Load | undefined,
      agent: Agent,
      sessions?: readonly SessionUsage[],
    ) =>
      present.flatMap((target) => {
        const kept = current?.usage.find(
          (entry) => keyOf(entry.agent) === keyOf(target),
        );
        if (keyOf(target) !== keyOf(agent) || !sessions)
          return kept ? [kept] : [];
        return [
          {
            agent: target,
            harness: target.type,
            sessions: merge(kept?.sessions ?? [], sessions),
          },
        ];
      });
    // What a read under way has so far: its agent stays pending.
    const show = (agent: Agent, sessions: readonly SessionUsage[]) =>
      prices.then((unpriced) => {
        if (controller.signal.aborted || !pending.has(keyOf(agent))) return;
        setLoad((current) => ({
          failed: [],
          reasons: new Map(),
          pending: present.filter((target) => pending.has(keyOf(target))),
          widening,
          unpriced,
          ...current,
          usage: withRead(current, agent, sessions),
        }));
      });
    const settle = (
      agent: Agent,
      sessions?: readonly SessionUsage[],
      error?: unknown,
    ) => {
      const key = keyOf(agent);
      pending.delete(key);
      if (!sessions)
        failed.set(
          key,
          error instanceof Error ? error.message : String(error ?? ""),
        );
      return prices.then((unpriced) => {
        if (controller.signal.aborted) return;
        // A failed read too: Try again reads it again, not a change of period.
        store.covered.set(
          readKey(agent),
          Math.min(store.covered.get(readKey(agent)) ?? Infinity, from),
        );
        setLoad(
          (current) => ({
            usage: withRead(current, agent, sessions),
            // Earlier failures stay named until every read ends, so the Try
            // again that started them stays put.
            failed: present.filter(
              (target) =>
                failed.has(keyOf(target)) ||
                ((pending.size > 0 || !read.has(keyOf(target))) &&
                  !!current?.failed.some(
                    (agent) => keyOf(agent) === keyOf(target),
                  )),
            ),
            reasons: new Map([...(current?.reasons ?? []), ...failed]),
            pending: present.filter((target) => pending.has(keyOf(target))),
            widening,
            unpriced,
            at: pending.size ? current?.at : Date.now(),
          }),
          !pending.size,
        );
      });
    };
    // Nothing to read, as while the agents load: what was shown stays.
    if (!targets.length)
      setLoad(
        (current) =>
          current ?? {
            usage: [],
            failed: [],
            reasons: new Map(),
            pending: [],
            unpriced: false,
          },
        true,
      );
    const attempt = (agent: Agent, retry: boolean) => {
      const read = types.find((type) => type.key === agent.type)?.usage;
      const owned = (sessions: readonly SessionUsage[]) =>
        ownerUsage(
          sessions,
          agents.conversationReads?.(agent.key) ??
            ownerReads(agents.relay(agent.key), agent.pubkey),
        );
      (read
        ? read(agent, {
            since: from,
            signal: controller.signal,
            // The page is open on these, so a start may stop an idle chat.
            waiting: true,
            partial: (sessions) => void show(agent, owned(sessions)),
          })
        : Promise.reject(new Error("No usage"))
      ).then(
        (sessions) => settle(agent, owned(sessions)),
        (error: unknown) => {
          if (controller.signal.aborted) return;
          if (!read || !retry) return settle(agent, undefined, error);
          const again = setTimeout(() => attempt(agent, false), RETRY_MS);
          controller.signal.addEventListener(
            "abort",
            () => clearTimeout(again),
            { once: true },
          );
        },
      );
    };
    for (const agent of targets) attempt(agent, true);
    return () => {
      controller.abort();
      clearTimeout(waiting.current);
      waiting.current = undefined;
    };
  }, [agents, keys, reload, from]);
  return { load, covered: store.covered };
}

/** The last saved results for `key`, in the usage cache of `agent`'s community
 * and viewer, and `fresh` results saved there for the next time. */
function useSaved(
  agent: Agent | undefined,
  key: string,
  /** A cache taken before the reads it keeps: one cleared since writes
   * nothing. */
  taken: string,
  fresh: Readonly<{ summary: Summary; complete: boolean }> | undefined,
) {
  const relay = agent?.relay;
  const owner = agent?.owner;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `taken` takes it again for new reads.
  const cache = useMemo(
    () => (relay && owner ? usageCache({ relay, owner }) : undefined),
    [relay, owner, taken],
  );
  // Another community's cache is another cache: its results don't show here.
  const [found, setFound] = useState<{
    cache: UsageCache;
    key: string;
    summary: Summary | undefined;
  }>();
  useEffect(() => {
    if (!cache) return;
    let left = false;
    void loadSummary(cache, key).then(
      (summary) => {
        if (!left) setFound({ cache, key, summary });
      },
      // A cache that can't be read shows nothing, and isn't taken for empty:
      // nothing is saved over what it may hold.
      () => {},
    );
    return () => {
      left = true;
    };
  }, [cache, key]);
  const current =
    found && found.cache === cache && found.key === key ? found : undefined;
  const written = useRef("");
  useEffect(() => {
    if (!cache || !current || !fresh) return;
    // Results missing a failed agent don't replace ones saved before.
    if (!fresh.complete && current.summary) return;
    const version = `${key} ${fresh.summary.savedAt}`;
    if (written.current === version) return;
    written.current = version;
    saveSummary(cache, key, fresh.summary);
    setFound({ cache, key, summary: fresh.summary });
  }, [cache, current, fresh, key]);
  return current?.summary;
}

/** `now` with each one of `before` still there in its old place, and new ones
 * in the places left, then at the end. */
function keepPlaces(before: readonly string[], now: readonly string[]) {
  const here = new Set(now);
  const held = new Set(before);
  const fresh = now.filter((id) => !held.has(id));
  const kept = before.flatMap((id) =>
    here.has(id) ? [id] : fresh.splice(0, 1),
  );
  return [...kept, ...fresh];
}

/** `items` in the order given, or, while `hold`, each staying where it was. */
function useHeld<T>(
  items: readonly T[],
  idOf: (item: T) => string,
  hold: boolean,
): T[] {
  const before = useRef<readonly string[]>([]);
  const byId = new Map(items.map((item) => [idOf(item), item]));
  const ids = hold
    ? keepPlaces(before.current, [...byId.keys()])
    : [...byId.keys()];
  before.current = ids;
  return ids.flatMap((id) => {
    const item = byId.get(id);
    return item === undefined ? [] : [item];
  });
}

/** A day of a custom period: what is typed stays as typed until it is a day
 * from `min` to `max`, which is chosen, and goes back to `value` on leaving. */
function DateInput({
  min,
  max,
  value,
  onDate,
  ...props
}: Omit<InputProps, "type" | "value" | "onChange"> & {
  min: string;
  max: string;
  value: string;
  onDate: (day: string) => void;
}) {
  const [draft, setDraft] = useState<string>();
  return (
    <Input
      {...props}
      type="date"
      controlSize="sm"
      surface="panel"
      min={min}
      max={max}
      value={draft ?? value}
      onChange={(event) => {
        const day = event.target.value;
        const chosen = dayOf(day) !== undefined && min <= day && day <= max;
        setDraft(chosen ? undefined : day);
        if (chosen) onDate(day);
      }}
      onBlur={() => setDraft(undefined)}
    />
  );
}

/** Whether `active` has held for a second: loading feedback waits that long,
 * so a quick read shows its result without a loading state first. */
function useLasted(active: boolean) {
  const [lasted, setLasted] = useState(false);
  useEffect(() => {
    setLasted(false);
    if (!active) return;
    const timer = setTimeout(() => setLasted(true), 1000);
    return () => clearTimeout(timer);
  }, [active]);
  return active && lasted;
}

export function UsagePage({
  agents,
  open,
  viewScope,
}: {
  agents: Agents;
  open: Navigation["open"];
  /** Where the filters are kept, per viewer and community. */
  viewScope?: string | undefined;
}) {
  const snapshot = useSyncExternalStore(
    agents.subscribe,
    agents.snapshot,
    agents.snapshot,
  );
  const types = useSyncExternalStore(
    agents.subscribe,
    agents.types,
    agents.types,
  );
  // Today as the page opened or was last refreshed: a period ends with it.
  const [today, setToday] = useState(() => dayStart(Date.now()));
  const [filters, setFilters] = useState(() => readFilters(viewScope, today));
  const { range, agent: chosenAgent, harness: chosenHarness } = filters;
  const period = useMemo(() => periodOf(filters, today), [filters, today]);
  const days = dayCount(period);
  // Only a choice is saved. One that is gone, filtering nothing, stays saved
  // for when it applies again.
  function choose(patch: Partial<Filters>) {
    const merged = { ...filters, ...patch };
    const next = {
      ...merged,
      ...customDays(merged.from, merged.to, today),
      days: merged.range === "1" || merged.range === "7" ? 7 : 30,
    } as const;
    setFilters(next);
    if (viewScope) writeView(viewScope, filtersKey, next);
  }
  const [reload, setReload] = useState(0);
  // The custom period's dates, labelled inline like the selects beside them.
  const dates = useId();
  const harnesses = types.filter((type) => type.usage);
  // Only agents here run sessions on this computer.
  const targets = snapshot.agents.filter(
    (agent) =>
      agent.place === "here" &&
      harnesses.some((type) => type.key === agent.type),
  );
  const keys = targets.map(readKey).join("\n");
  const { load, covered } = useUsage(
    agents,
    snapshot.status === "ready" ? keys : "",
    reload,
    since(period),
    viewScope,
  );
  const usedHarnesses = harnesses.filter((type) =>
    targets.some((agent) => agent.type === type.key),
  );
  // A choice that is gone, with its menu perhaps, filters nothing.
  const agentFilter = targets.some((agent) => agent.pubkey === chosenAgent)
    ? chosenAgent
    : ALL;
  const harnessFilter = usedHarnesses.some((type) => type.key === chosenHarness)
    ? chosenHarness
    : ALL;
  // Colors follow the harness, not its rank or the filters; harnesses past
  // the chart's colors share the last as Other.
  const own =
    usedHarnesses.length > SERIES
      ? usedHarnesses.slice(0, SERIES - 1)
      : usedHarnesses;
  const rest = usedHarnesses.slice(own.length);
  const series: Series[] = [
    ...own.map((type, index) => ({
      key: type.key,
      label: type.title,
      color: `var(--chart-series-${index + 1})`,
      harnesses: [type.key],
    })),
    ...(rest.length
      ? [
          {
            key: "other",
            label: "Other",
            color: `var(--chart-series-${SERIES})`,
            harnesses: rest.map((type) => type.key),
          },
        ]
      : []),
  ];
  const colorOf = (harness: string) =>
    series.find((entry) => entry.harnesses.includes(harness))?.color ??
    `var(--chart-series-${SERIES})`;
  const titleOf = (harness: string) =>
    harnesses.find((type) => type.key === harness)?.title ?? harness;
  const shown = useMemo(() => {
    if (!load) return undefined;
    const readable = new Map(
      types.flatMap((type) =>
        type.usageDays ? [[type.key, dayStart(today, type.usageDays - 1)]] : [],
      ),
    );
    const included = (agent: Agent) =>
      (agentFilter === ALL || agent.pubkey === agentFilter) &&
      (harnessFilter === ALL || agent.type === harnessFilter);
    const failed = load.failed.filter(included);
    const reading = load.pending.filter(included);
    return {
      reading,
      // Agents not yet read, or whose earlier read falls short of the period.
      missing: reading.filter(
        (agent) =>
          load.widening?.has(keyOf(agent)) ||
          !load.usage.some((entry) => keyOf(entry.agent) === keyOf(agent)),
      ),
      result: stats(
        load.usage.filter((entry) => included(entry.agent)),
        period,
        new Set(failed.map((agent) => agent.type)),
        readable,
      ),
      unread: failed.length > 0,
      // Some of the agents shown failed, and none of them had anything read.
      nothing:
        failed.length > 0 && !load.usage.some((entry) => included(entry.agent)),
    };
  }, [load, agentFilter, harnessFilter, period, types, today]);
  const loading = !load || load.pending.length > 0;
  const refresh = useRef<HTMLButtonElement>(null);
  const retrying = useRef(false);
  // A retry that succeeds removes its button: focus moves to Refresh, unless
  // it moved elsewhere.
  useEffect(() => {
    if (!retrying.current || loading) return;
    retrying.current = false;
    if (
      !load?.failed.length &&
      !load?.unpriced &&
      document.activeElement === document.body
    )
      refresh.current?.focus();
  }, [load, loading]);

  const reading = shown?.reading ?? [];
  const missing = shown?.missing ?? [];
  const savedKey = JSON.stringify([
    range,
    ...(range === "custom" ? [filters.from, filters.to] : []),
    agentFilter,
    harnessFilter,
  ]);
  // Only results of a finished read that reaches back far enough are saved.
  const fresh = useMemo(() => {
    if (!load?.at || load.pending.length || load.unpriced || !shown) return;
    const from = since(period);
    const short = targets.some(
      (agent) => !((covered.get(readKey(agent)) ?? Infinity) <= from),
    );
    // Nor are reads that all failed, which would save nothing as nothing spent.
    if (short || !targets.length || shown.nothing) return;
    return {
      summary: summarize(shown.result, period, load.at),
      complete: !shown.unread,
    };
  }, [load, shown, period, targets, covered]);
  const saved = useSaved(
    targets[0],
    savedKey,
    `${reload} ${since(period)}`,
    fresh,
  );
  // Saved results stand in until every agent is read again, or when none
  // could be.
  // An empty one says nothing a read can't, and would pass for a new one.
  const stale =
    saved?.result.sessions &&
    // Yesterday's "Today" is not today's.
    (range !== "1" || saved.period.start === period.start) &&
    (!load || missing.length > 0 || shown?.nothing)
      ? saved
      : undefined;
  // A saved session keeps its title and link only while the owner can still
  // read its channel, which the community's channel list tells.
  const [, relisted] = useState(0);
  const readsOf = (agent: Agent) =>
    agents.conversationReads?.(agent.key) ??
    ownerReads(agents.relay(agent.key), agent.pubkey);
  const showingSaved = !!stale;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `readsOf` reads through `agents`.
  useEffect(() => {
    if (!showingSaved) return;
    const changed = () => relisted((count) => count + 1);
    const stops = targets.map((agent) =>
      followChannels(
        () => readsOf(agent),
        (listener) =>
          agents.relay(agent.key)?.subscribe(listener) ?? (() => {}),
        changed,
      ),
    );
    return () => {
      for (const stop of stops) stop();
    };
  }, [agents, targets, showingSaved]);
  const result = stale
    ? {
        ...stale.result,
        costliest: stale.result.costliest.map((entry) => ({
          ...entry,
          session: ownerUsage(
            [entry.session],
            readsOf(entry.agent),
          )[0] as SessionUsage,
        })),
      }
    : (shown?.result ??
      // Filters already shown stay, though nothing has been read since.
      (load ? undefined : stats([], period, new Set())));
  // Totals wait for every agent; after a moment, what was read shows, with
  // the totals marked as still coming.
  const partial = missing.length > 0;
  const waited = useLasted(partial);
  // A result kept from the last visit shows at once.
  const [revealed, setRevealed] = useState(() => (load?.usage.length ?? 0) > 0);
  // With nothing read yet, there are no totals to show even in part.
  const ready =
    !!shown &&
    (!partial ||
      (!!(load?.usage.length || load?.failed.length) && (waited || revealed)));
  // Once shown, the dashboard and its filters stay while later reads run.
  useEffect(() => {
    if (ready || stale) setRevealed(true);
  }, [ready, stale]);
  const total = targets.filter(
    (agent) =>
      (agentFilter === ALL || agent.pubkey === agentFilter) &&
      (harnessFilter === ALL || agent.type === harnessFilter),
  ).length;
  const failed = load?.failed ?? [];
  // Said once when every failed read gave it.
  const reasons = new Set(
    failed.map((agent) => load?.reasons.get(keyOf(agent))),
  );
  const shared = reasons.size === 1 ? [...reasons][0] : undefined;
  const reason =
    shared === PROCESS_LIMIT
      ? "Buzz is running as many programs as it can"
      : shared;
  const failure =
    failed.length || load?.unpriced ? (
      <p className={styles.notice} role="status">
        {failed.length > 0 && (
          <>
            Couldn’t read the sessions of{" "}
            {failed.length > 3
              ? `${failed.length} agents`
              : failed.map((agent) => agent.name).join(", ")}
            {reason ? `: ${reason.replace(/\.$/, "")}. ` : ". "}
            {failed.some((agent) =>
              load?.usage.some((entry) => keyOf(entry.agent) === keyOf(agent)),
            ) && "Showing what was read before. "}
          </>
        )}
        {load?.unpriced && "Couldn’t load prices to estimate costs. "}
        <Button
          size="sm"
          variant="ghost"
          loading={loading}
          onClick={() => {
            retrying.current = true;
            setReload((value) => value + 1);
          }}
        >
          Try again
        </Button>
      </p>
    ) : undefined;

  let body: ReactNode;
  // Only the desktop app runs agents, and reads their sessions.
  if (snapshot.status === "unavailable")
    body = (
      <EmptyState
        icon={<ChartBarIcon size="1.5rem" />}
        title="Usage runs in the desktop app"
        description="It reads the sessions your agents run on your computer."
      />
    );
  else if (snapshot.status === "error")
    body = (
      <EmptyState
        icon={<ChartBarIcon size="1.5rem" />}
        title="Agents aren’t available"
        description={snapshot.error || "Try again in a moment."}
      />
    );
  else if (
    snapshot.status !== "ready" ||
    (targets.length && !ready && !stale && !(revealed && result))
  )
    body = <p className={styles.status}>Reading your agents’ sessions…</p>;
  else if (!targets.length || !result)
    body = (
      <EmptyState
        icon={<ChartBarIcon size="1.5rem" />}
        title="No agent usage to show"
        description="Usage reads the sessions your Claude Code, Codex and goose agents run on this computer. Add one from Agents to see what it spends."
        action={
          <Button
            onClick={() =>
              void open({
                version: 1,
                kind: "page",
                pluginId: "buzz.agents",
                pageId: "agents",
              })
            }
          >
            Open Agents
          </Button>
        }
      />
    );
  else
    body = (
      <Dashboard
        days={days}
        {...describe(range, period)}
        result={result}
        blank={!ready && !stale}
        unread={!stale && (shown?.unread ?? false)}
        series={
          harnessFilter === ALL
            ? series
            : series.filter((entry) => entry.harnesses.includes(harnessFilter))
        }
        colorOf={colorOf}
        titleOf={titleOf}
        open={open}
        filters={
          <div className={styles.filters}>
            <Select
              label="Period"
              size="sm"
              value={range}
              groups={[
                {
                  label: "Period",
                  options: Object.entries(RANGES).map(([value, label]) => ({
                    value,
                    label,
                  })),
                },
              ]}
              onValueChange={(value) => {
                if (isRange(value)) choose({ range: value });
              }}
            />
            {range === "custom" && (
              <>
                <div className="buzz-select text-body">
                  <label className="text-primary" htmlFor={`${dates}-from`}>
                    From
                  </label>
                  <DateInput
                    id={`${dates}-from`}
                    min={dateOf(dayStart(today, OLDEST_DAYS))}
                    max={filters.to}
                    value={filters.from}
                    onDate={(from) => choose({ from })}
                  />
                </div>
                <div className="buzz-select text-body">
                  <label className="text-primary" htmlFor={`${dates}-to`}>
                    To
                  </label>
                  <DateInput
                    id={`${dates}-to`}
                    min={filters.from}
                    max={dateOf(today)}
                    value={filters.to}
                    onDate={(to) => choose({ to })}
                  />
                </div>
              </>
            )}
            {targets.length > 1 && (
              <Select
                label="Agent"
                size="sm"
                value={agentFilter}
                groups={[
                  {
                    label: "Agent",
                    options: [
                      { value: ALL, label: "All agents" },
                      ...targets.map((agent) => ({
                        value: agent.pubkey,
                        label: agent.name,
                      })),
                    ],
                  },
                ]}
                onValueChange={(agent) => choose({ agent })}
              />
            )}
            {usedHarnesses.length > 1 && (
              <Select
                label="Harness"
                size="sm"
                value={harnessFilter}
                groups={[
                  {
                    label: "Harness",
                    options: [
                      { value: ALL, label: "All harnesses" },
                      ...usedHarnesses.map((type) => ({
                        value: type.key,
                        label: type.title,
                      })),
                    ],
                  },
                ]}
                onValueChange={(harness) => choose({ harness })}
              />
            )}
          </div>
        }
        notice={failure}
        progress={
          partial && !stale
            ? { done: total - reading.length, total }
            : undefined
        }
        waiting={stale ? [] : missing}
        updating={!stale && reading.length > 0}
        saved={
          stale && {
            at: stale.savedAt,
            done: load ? total - reading.length : 0,
            total,
            reading: loading,
          }
        }
        order={targets.map(keyOf)}
      />
    );

  return (
    <section aria-label="Usage">
      <Header
        title="Usage"
        subtitle="Estimated cost of your agents’ sessions on this computer."
        actions={
          targets.length > 0 && (
            <IconButton
              hint="familiar"
              ref={refresh}
              size="sm"
              variant="ghost"
              icon={<ArrowsClockwiseIcon size="1rem" aria-hidden="true" />}
              aria-label="Refresh usage"
              title="Refresh usage"
              loading={loading}
              onClick={() => {
                setToday(dayStart(Date.now()));
                setReload((value) => value + 1);
              }}
            />
          )
        }
      />
      <div aria-busy={loading}>{body}</div>
    </section>
  );
}

const shortDate = (at: number) =>
  new Date(at).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
/** How the copy names the period and the one before it. */
function describe(range: Range, period: Period) {
  const days = dayCount(period);
  const before = days === 1 ? "the previous day" : `the previous ${days} days`;
  if (range === "custom") {
    const first = shortDate(period.start);
    const last = shortDate(dayStart(period.end, 1));
    return days === 1
      ? { label: first, during: `on ${first}`, before }
      : {
          label: `${first} – ${last}`,
          during: `from ${first} to ${last}`,
          before,
        };
  }
  if (days === 1) return { label: "Today", during: "today", before };
  const label = RANGES[range];
  return { label, during: `in the ${label.toLowerCase()}`, before };
}

function Dashboard({
  days,
  label,
  during,
  before: previous,
  result,
  blank,
  unread,
  series,
  colorOf,
  titleOf,
  open,
  filters,
  notice,
  progress,
  waiting,
  updating,
  saved,
  order,
}: {
  days: number;
  /** The period, as its heading names it. */
  label: string;
  /** The period, as a sentence ends with it. */
  during: string;
  /** The period before it, of as many days. */
  before: string;
  result: ReturnType<typeof stats>;
  /** Whether there is nothing to show yet for the filters chosen. */
  blank: boolean;
  /** Whether a read of an agent shown failed. */
  unread: boolean;
  series: readonly Series[];
  colorOf(harness: string): string;
  titleOf(harness: string): string;
  open: Navigation["open"];
  filters: ReactNode;
  notice: ReactNode;
  /** While agents are read for the period: how many are done. Everything shown
   * meanwhile is what was read so far, and says so. */
  progress: { done: number; total: number } | undefined;
  /** The agents still read for the period: their costs may yet rise. */
  waiting: readonly Agent[];
  /** Whether agents are being read, so rows keep their places. */
  updating: boolean;
  /** When the results shown are saved ones: from when, and how far the read
   * replacing them is. */
  saved:
    | { at: number; done: number; total: number; reading: boolean }
    | undefined;
  /** The agents' `keyOf`, in the order rows first take while reading. */
  order: readonly string[];
}) {
  const top = result.agents[0];
  const spent = result.cost.value ?? 0;
  const before = result.previousCost?.value ?? 0;
  // Compared only when both periods were read and fully counted.
  const change =
    before > 0 && !result.cost.partial && !result.previousCost?.partial
      ? (spent - before) / before
      : undefined;
  const maxAgent = Math.max(
    ...result.agents.map((entry) => entry.cost.value ?? 0),
    0,
  );
  const unfinished = new Set(waiting.map(keyOf));
  const listed = new Set(result.agents.map((entry) => keyOf(entry.agent)));
  const unlisted = waiting.filter((agent) => !listed.has(keyOf(agent)));
  const rows = [
    ...result.agents.map((entry) => ({ agent: entry.agent, entry })),
    ...unlisted.map((agent) => ({ agent, entry: undefined })),
  ];
  const place = (row: (typeof rows)[number]) => order.indexOf(keyOf(row.agent));
  const agentRows = useHeld(
    updating ? [...rows].sort((a, b) => place(a) - place(b)) : rows,
    (row) => keyOf(row.agent),
    updating,
  );
  const costliest = useHeld(
    result.costliest,
    ({ agent, session }) => `${agent.pubkey}:${session.id}`,
    updating,
  );
  const left = progress
    ? `${count(progress.total - progress.done, "agent")} left`
    : "";
  const harnessCount = new Set(result.agents.map((entry) => entry.harness))
    .size;
  return (
    <div className={styles.body}>
      {filters}
      {notice}
      {blank ? (
        <p className={styles.status}>Reading your agents’ sessions…</p>
      ) : !result.sessions && !progress && unread ? (
        <EmptyState
          icon={<ChartBarIcon size="1.5rem" />}
          title="No sessions read"
          description="The sessions that couldn’t be read may include some from this period. Try again to read them."
        />
      ) : !result.sessions && !progress ? (
        <EmptyState
          icon={<ChartBarIcon size="1.5rem" />}
          title="No sessions in this period"
          description="Your agents ran no sessions here in the selected period. Choose a longer period or another agent."
        />
      ) : (
        <>
          {saved && (
            <p className={styles.summary} role="status">
              {saved.reading && "Updating… "}
              Showing results saved {savedDate(saved.at)}.
              {saved.reading &&
                ` ${saved.done} of ${saved.total} agents read so far.`}
            </p>
          )}
          {progress ? (
            <p className={styles.summary} role="status">
              Reading your agents’ sessions: {progress.done} of {progress.total}{" "}
              done…
            </p>
          ) : (
            <p className={styles.summary}>
              {result.agents.length === 1 && top ? (
                <>
                  <b>{top.agent.name}</b> ran{" "}
                  <b>{count(result.sessions, "session")}</b>
                </>
              ) : (
                <>
                  Your <b>{result.agents.length} agents</b> ran{" "}
                  <b>{count(result.sessions, "session")}</b>
                </>
              )}
              {harnessCount > 1 && (
                <>
                  {" "}
                  across <b>{harnessCount} harnesses</b>
                </>
              )}{" "}
              {during}.
              {top && result.agents.length > 1 && spent > 0 && (
                <>
                  {" "}
                  <b>{top.agent.name}</b> accounts for{" "}
                  <b>{percent((top.cost.value ?? 0) / spent)}</b> of the{" "}
                  {result.cost.partial ? "counted cost" : "cost"}
                  {top.model && (
                    <>
                      , mostly on <b>{modelName(top.model)}</b>
                    </>
                  )}
                  .
                </>
              )}
            </p>
          )}
          <section className={styles.hero} aria-label="Estimated cost">
            <p className={styles.label}>
              Estimated cost{progress && " so far"} · {label}
            </p>
            <p className={styles.heroValue}>{amount(result.cost, cost)}</p>
            <p className={styles.meta}>
              {progress ? (
                <span>Partial total: {left}</span>
              ) : change === undefined ? null : Math.abs(change) < 0.005 ? (
                <span>No change from {previous}</span>
              ) : (
                <span className={styles.delta}>
                  {change > 0 ? (
                    <ArrowUpIcon size="0.875rem" aria-hidden="true" />
                  ) : (
                    <ArrowDownIcon size="0.875rem" aria-hidden="true" />
                  )}
                  {percent(Math.abs(change))} {change > 0 ? "more" : "less"}{" "}
                  than {previous}
                </span>
              )}
              {!progress && days > 1 && result.cost.value !== undefined && (
                <span>{cost(spent / days)} a day</span>
              )}
              {!progress && result.cost.partial && <span>Partial</span>}
            </p>
            <p className={styles.footnote} role="note">
              <InfoIcon size="0.875rem" aria-hidden="true" />
              Best-effort estimate from local session files at published API
              prices, not your bill.
            </p>
          </section>
          <div className={styles.tiles}>
            <Tile
              label="Tokens"
              value={amount(result.tokens, count)}
              detail={
                progress
                  ? `So far: ${left}`
                  : partly(
                      result.tokens,
                      `${amount(result.output, count)} output`,
                    )
              }
            />
            <Tile
              label="Cache hit rate"
              value={result.cacheHit ? amount(result.cacheHit, percent) : "—"}
              detail={
                progress
                  ? `So far: ${left}`
                  : result.cacheHit?.partial
                    ? "Of the prompts with cache counts"
                    : "Prompt tokens read from cache"
              }
            />
            <Tile
              label="Sessions"
              value={String(result.sessions)}
              detail={
                progress
                  ? `So far: ${left}`
                  : `By ${count(result.agents.length, "agent")}`
              }
            />
          </div>
          <section className={styles.section}>
            <InlineHeader
              title={result.weekly ? "Weekly cost" : "Daily cost"}
              {...(progress && {
                subtitle: `Filling in as agents finish: ${progress.done} of ${progress.total}`,
              })}
            />
            <DailyCostChart
              days={result.days}
              weekly={result.weekly}
              series={series}
            />
          </section>
          <div className={styles.columns}>
            <section className={styles.section}>
              <InlineHeader title="By agent" />
              <ul className={styles.list} aria-label="By agent">
                {agentRows.map(({ agent, entry }) =>
                  entry ? (
                    <li key={entry.agent.pubkey}>
                      <NavigationItem
                        icon={
                          <Avatar
                            src={entry.agent.picture}
                            alt=""
                            fallback={entry.agent.name}
                            size="small"
                          />
                        }
                        label={
                          <span className={styles.agentText}>
                            <span className={styles.name}>
                              {entry.agent.name}
                            </span>
                            <span className={styles.label}>
                              {[
                                titleOf(entry.harness),
                                unfinished.has(keyOf(entry.agent))
                                  ? "Reading…"
                                  : entry.model && modelName(entry.model),
                              ]
                                .filter(Boolean)
                                .join(" · ")}
                            </span>
                            <span className={styles.track} aria-hidden="true">
                              <span
                                className={styles.bar}
                                style={{
                                  inlineSize: `${maxAgent ? ((entry.cost.value ?? 0) / maxAgent) * 100 : 0}%`,
                                  background: colorOf(entry.harness),
                                }}
                              />
                            </span>
                          </span>
                        }
                        trailing={<Amount total={entry.cost} />}
                        aria-label={`${entry.agent.name}, ${titleOf(entry.harness)}, ${costLabel(entry.cost)}${unfinished.has(keyOf(entry.agent)) ? " so far" : ""}. Open in Agents`}
                        onClick={() =>
                          void open({
                            ...agentTarget(entry.agent.pubkey),
                            scope: scopeOf(entry.agent),
                          })
                        }
                      />
                    </li>
                  ) : (
                    <li key={agent.pubkey} className={styles.agentRow}>
                      <Avatar
                        src={agent.picture}
                        alt=""
                        fallback={agent.name}
                        size="small"
                      />
                      <div className={styles.agentText}>
                        <span className={styles.name}>{agent.name}</span>
                        <span className={styles.label}>
                          {titleOf(agent.type)} · Reading…
                        </span>
                        <span className={styles.track} aria-hidden="true" />
                      </div>
                      <span className={styles.value}>—</span>
                    </li>
                  ),
                )}
              </ul>
            </section>
            <section className={styles.section}>
              <InlineHeader
                title="Costliest sessions"
                {...(progress && { subtitle: `So far: ${left}` })}
              />
              <ul className={styles.list}>
                {costliest.map(({ agent, session, cost: total }) => {
                  const channelId = session.channelId;
                  // A watch's or timer's turn has no conversation to open.
                  const name =
                    session.title ??
                    (channelId ? "Untitled session" : "No conversation");
                  const label = (
                    <span className={styles.sessionText}>
                      <span className={styles.name}>{name}</span>
                      <span className={styles.label}>
                        {[
                          agent.name,
                          new Date(session.lastAt).toLocaleDateString(
                            undefined,
                            { month: "short", day: "numeric" },
                          ),
                          session.gaps.length > 0 && "partly read",
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                    </span>
                  );
                  return (
                    <li key={`${agent.pubkey}:${session.id}`}>
                      {channelId ? (
                        <NavigationItem
                          label={label}
                          trailing={<Amount total={total} />}
                          aria-label={`${name}, ${agent.name}, ${costLabel(total)}. Open conversation`}
                          onClick={() =>
                            void open({
                              version: 1,
                              kind: "conversation",
                              scope: scopeOf(agent),
                              channelId,
                              ...(session.root
                                ? {
                                    messageId: session.root,
                                    threadRootId: session.root,
                                  }
                                : {}),
                            })
                          }
                        />
                      ) : (
                        <div className={styles.staticRow}>
                          {label}
                          <Amount total={total} />
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          </div>
          {!progress && result.routines.length > 0 && (
            <section className={styles.section} aria-label="By routine">
              <InlineHeader title="By routine" />
              <ul className={styles.list}>
                {result.routines.map(
                  ({ agent, wake, cost: total, sessions }) => (
                    <li
                      key={agent && wake ? `${agent.pubkey}:${wake}` : "other"}
                    >
                      <div className={styles.staticRow}>
                        <span className={styles.sessionText}>
                          <span className={styles.name}>{wake ?? "Other"}</span>
                          <span className={styles.label}>
                            {[agent?.name, count(sessions, "session")]
                              .filter(Boolean)
                              .join(" · ")}
                          </span>
                        </span>
                        <Amount total={total} />
                      </div>
                    </li>
                  ),
                )}
              </ul>
              <p className={styles.footnote} role="note">
                <InfoIcon size="0.875rem" aria-hidden="true" />
                Other includes Claude Code, goose and Pi turns run while Usage
                was off, and the timers and watches of an agent with one session
                per community.
              </p>
            </section>
          )}
        </>
      )}
    </div>
  );
}

const savedDate = (at: number) =>
  new Date(at).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

const partly = (total: Total, text: string) =>
  total.partial ? `${text} · partial` : text;
const costLabel = (total: Total) =>
  total.value === undefined
    ? "cost unavailable"
    : partly(total, cost(total.value));

/** A cost in a list row: `—` when unknown, marked when partial. */
function Amount({ total }: { total: Total }) {
  return (
    <span className={styles.value} title={costLabel(total)}>
      {total.value === undefined
        ? "—"
        : `${cost(total.value)}${total.partial ? "+" : ""}`}
    </span>
  );
}

function Tile({
  label,
  value,
  detail,
}: {
  label: string;
  value: string;
  detail: string;
}) {
  return (
    <div className={styles.tile}>
      <p className={styles.label}>{label}</p>
      <p className={styles.tileValue}>{value}</p>
      <p className={styles.label}>{detail}</p>
    </div>
  );
}
