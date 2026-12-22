// "Scheduled wake-ups": a hosted agent's own Claude timers (CronCreate, ScheduleWakeup)
// as buzz-host's `timers.list` reports them, under its Attention tab. The owner
// sees what will wake the agent and can cancel a timer (`timers.cancel`).

import { ClockIcon } from "../../shared/design-system/icons";
import { Accordion } from "../../shared/design-system/ui/Accordion";
import { AlertDialog } from "../../shared/design-system/ui/AlertDialog";
import { Button } from "../../shared/design-system/ui/Button";
import { SettingsGroup } from "../../shared/design-system/ui/SettingsGroup";
import { watchOrPoll, whileVisible } from "./visible.js";
import styles from "./waiting.module.css";

/** Claude forgot the timer when its process ended; buzz-host still delivers it. */
const LOST = "Agent restarted · Buzz will deliver it";

const DAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];
const pad = (n) => String(n).padStart(2, "0");
const isNum = (s) => /^\d+$/.test(s);
const every = (n, unit) => (n === 1 ? `Every ${unit}` : `Every ${n} ${unit}s`);

/** A 5-field cron (local time) in words; the cron itself when it is not a common shape. */
export function cronText(cron) {
  const raw = String(cron ?? "").trim();
  const f = raw.split(/\s+/);
  if (f.length !== 5) return raw;
  const [min, hour, dom, mon, dow] = f;
  if (dom !== "*" || mon !== "*") return raw;
  const step = (s) => (/^\*\/\d+$/.test(s) ? Number(s.slice(2)) : null);
  if (hour === "*" && dow === "*") {
    if (min === "*") return "Every minute";
    if (step(min)) return every(step(min), "minute");
    if (isNum(min)) return `Every hour at :${pad(min)}`;
    return raw;
  }
  if (!isNum(min)) return raw;
  if (step(hour) && dow === "*")
    return `${every(step(hour), "hour")} at :${pad(min)}`;
  if (!isNum(hour)) return raw;
  const at = `${pad(hour)}:${pad(min)}`;
  if (dow === "*") return `Every day at ${at}`;
  if (dow === "1-5") return `Weekdays at ${at}`;
  if (isNum(dow) && Number(dow) <= 7)
    return `Every ${DAYS[Number(dow) % 7]} at ${at}`;
  return raw;
}

/** When a timer fires, in words: "One time", "Weekdays at 09:00". */
export function timerSchedule(timer) {
  if (timer.kind !== "cron" || timer.recurring === false) return "One time";
  const raw = String(timer.cron ?? "").trim();
  const text = cronText(raw);
  return text === raw ? `Custom schedule (${raw})` : text;
}

/** A future time (ms) relative to now: "in 5 min", "in 2 hr", "due now", "Late". */
export function relativeIn(at, now = Date.now()) {
  if (!at) return "";
  const secs = Math.round((at - now) / 1000);
  if (secs < 30) return secs < -90 ? "Late" : "due now";
  if (secs < 3600) return `in ${Math.max(1, Math.round(secs / 60))} min`;
  if (secs < 86400) return `in ${Math.round(secs / 3600)} hr`;
  const days = Math.round(secs / 86400);
  return `in ${days} ${days === 1 ? "day" : "days"}`;
}

/** A timer's time without seconds: "Mon 9:35 PM", or "Dec 30, 9:35 PM" beyond a week. */
export function timerClock(at, now = Date.now()) {
  if (!at) return "unknown";
  const near = Math.abs(at - now) < 6 * 86400_000;
  return new Date(at).toLocaleString([], {
    ...(near ? { weekday: "short" } : { month: "short", day: "numeric" }),
    hour: "numeric",
    minute: "2-digit",
  });
}

/** The app navigation target for a chat, in the viewer's current community, or null. */
export function chatTarget(channelId, relaySnapshot) {
  const viewer = String(relaySnapshot?.viewer ?? "").toLowerCase();
  const origin = relaySnapshot?.origin;
  if (
    !channelId ||
    relaySnapshot?.status !== "ready" ||
    !/^[0-9a-f]{64}$/.test(viewer) ||
    typeof origin !== "string" ||
    !origin
  )
    return null;
  return {
    version: 1,
    kind: "conversation",
    scope: { viewer, communityOrigin: origin },
    channelId,
  };
}

const SPOKEN_PROMPT = 80;
/** A prompt short enough to be part of a button's spoken name. */
const spokenPrompt = (prompt) => {
  const chars = [
    ...String(prompt ?? "")
      .replace(/\s+/g, " ")
      .trim(),
  ];
  return chars.length > SPOKEN_PROMPT
    ? `${chars.slice(0, SPOKEN_PROMPT).join("").trimEnd()}…`
    : chars.join("");
};

const promptIsCut = (prompt) =>
  spokenPrompt(prompt) !==
  String(prompt ?? "")
    .replace(/\s+/g, " ")
    .trim();

const timerKey = (timer) =>
  `${timer.scopeKey}\n${timer.sessionId}\n${timer.id}`;

export function createWaiting({ React, client, ctx }) {
  const h = React.createElement;

  const relaySnapshot = () => {
    try {
      return ctx.reflect?.get?.("relay")?.snapshot?.();
    } catch {
      return undefined;
    }
  };
  const openChat = (channelId) => {
    const target = chatTarget(channelId, relaySnapshot());
    if (!target || typeof ctx.navigation?.open !== "function") return;
    void Promise.resolve(ctx.navigation.open(target)).catch(() => {});
  };

  /** A row's two lines: what the agent asked for, and when it runs. */
  function TimerTitle({ timer, open }) {
    const lost = timer.lost === true;
    return h(
      "span",
      { className: styles.row },
      h(
        "span",
        { className: styles.icon },
        h(ClockIcon, { size: 16, "aria-hidden": true }),
      ),
      h(
        "span",
        { className: styles.lines },
        h(
          "span",
          {
            className: `${styles.prompt} text-body-sm`,
            "data-open": open || undefined,
          },
          timer.prompt,
        ),
        h(
          "span",
          {
            className: `text-caption ${lost ? "text-warning" : "text-subtle"}`,
          },
          lost ? LOST : timerSchedule(timer),
        ),
      ),
      h(
        "span",
        { className: `${styles.time} text-caption text-subtle` },
        relativeIn(timer.nextFireAt),
      ),
    );
  }

  function TimerDetails({ timer, onCancel }) {
    const place = timer.root ? "its thread" : "its chat";
    const canOpen =
      !!timer.channelId && chatTarget(timer.channelId, relaySnapshot());
    const late = timer.nextFireAt && timer.nextFireAt < Date.now();
    return h(
      "div",
      { className: `${styles.details} text-body-sm text-subtle` },
      // The row's spoken name is cut short; its visible text isn't.
      promptIsCut(timer.prompt) &&
        h("p", { className: "sr-only" }, `Full prompt: ${timer.prompt}`),
      timer.reason && h("p", null, `Why: ${timer.reason}`),
      timer.lost === true && h("p", null, timerSchedule(timer)),
      h(
        "p",
        null,
        `${late ? "Was due" : "Next"}: ${timerClock(timer.nextFireAt)} · in `,
        canOpen
          ? h(
              Button,
              {
                variant: "link",
                size: "text",
                onClick: () => openChat(timer.channelId),
              },
              place,
            )
          : place,
        timer.expiresAt ? ` · ends ${timerClock(timer.expiresAt)}` : "",
      ),
      h(
        Button,
        { size: "sm", variant: "outline", onClick: onCancel },
        "Cancel wake-up",
      ),
    );
  }

  /** Asks before cancelling; stays open with the reason when it fails. */
  function CancelDialog({ timer, onCancel, onClose, afterCancel }) {
    const cancelled = React.useRef(false);
    const [pending, setPending] = React.useState(false);
    const [error, setError] = React.useState("");
    const confirm = async () => {
      setPending(true);
      setError("");
      try {
        await onCancel(timer);
        cancelled.current = true;
        onClose();
      } catch (e) {
        setError(String(e.message ?? e));
        setPending(false);
      }
    };
    const repeats = timer.kind === "cron" && timer.recurring !== false;
    return h(
      AlertDialog,
      {
        title: "Cancel this wake-up?",
        description: repeats
          ? "The agent stops waking up on this schedule."
          : "The agent won't wake up for this.",
        pending,
        onClose,
        // The button that opened this goes away with its wake-up.
        finalFocus: () => (cancelled.current ? afterCancel.current : true),
        actions: h(
          React.Fragment,
          null,
          h(Button, { disabled: pending, onClick: onClose }, "Keep wake-up"),
          h(
            Button,
            {
              variant: "destructive",
              loading: pending,
              onClick: () => void confirm(),
            },
            "Cancel wake-up",
          ),
        ),
      },
      h("p", { className: "m-0 text-body-sm" }, timer.prompt),
      error &&
        h(
          "p",
          { role: "alert", className: "m-0 text-body-sm text-danger" },
          error,
        ),
    );
  }

  /** The agent's Claude timers: a section for its Attention tab. */
  function WaitingOn({ pubkey }) {
    const [state, setState] = React.useState({ timers: undefined, error: "" });
    const [open, setOpen] = React.useState([]);
    const [cancelling, setCancelling] = React.useState();
    const heading = React.useRef(null);
    const [note, setNote] = React.useState("");
    const refresh = React.useCallback(async () => {
      try {
        const r = await client.call(
          "timers.list",
          { pubkey },
          { timeoutMs: 30000 },
        );
        setState({ timers: r?.timers ?? [], error: "" });
      } catch (e) {
        const error = String(e.message ?? e);
        // A buzz-host without timers.list: show nothing.
        setState((s) => ({
          timers: /Unknown method/.test(error) ? null : s.timers,
          error: /Unknown method/.test(error) ? "" : error,
        }));
      }
    }, [pubkey]);
    React.useEffect(() => {
      void refresh();
      return watchOrPoll(client, {
        topics: ["timers"],
        pubkey,
        refresh,
        everyMs: 10000,
      });
    }, [refresh, pubkey]);
    // "in 3m" moves on between changes.
    const [, setClock] = React.useState(0);
    React.useEffect(
      () => whileVisible(() => setClock((n) => n + 1), 60_000),
      [],
    );
    const cancel = async (timer) => {
      const r = await client.call(
        "timers.cancel",
        {
          pubkey,
          scopeKey: timer.scopeKey,
          sessionId: timer.sessionId,
          id: timer.id,
        },
        { timeoutMs: 30000 },
      );
      setNote(
        r?.heldByClaude
          ? "Cancelled. If the agent still wakes up for it, Buzz stops that turn."
          : "",
      );
      await refresh();
    };
    const { timers, error } = state;
    if (timers === null) return null;
    const sorted = [...(timers ?? [])].sort(
      (a, b) => (a.nextFireAt ?? Infinity) - (b.nextFireAt ?? Infinity),
    );
    return h(
      "section",
      {
        "data-buzz-ui": "",
        className: `attention-page ${styles.section}`,
        "aria-label": "Scheduled wake-ups",
      },
      h(
        "div",
        null,
        h(
          "h3",
          { className: "text-label", ref: heading, tabIndex: -1 },
          "Scheduled wake-ups",
        ),
        h(
          "p",
          { className: "text-body-sm text-subtle" },
          "What this agent asked to be woken up for.",
        ),
      ),
      error &&
        h("p", { role: "alert", className: "text-body-sm text-danger" }, error),
      timers === undefined
        ? !error &&
            h(
              SettingsGroup,
              null,
              h(
                "p",
                {
                  role: "status",
                  className: `${styles.message} text-body-sm text-subtle`,
                },
                "Loading wake-ups…",
              ),
            )
        : h(
            SettingsGroup,
            null,
            sorted.length
              ? sorted.map((timer) => {
                  const key = timerKey(timer);
                  // One each, so the group draws its dividers between them.
                  return h(Accordion, {
                    key,
                    variant: "settings",
                    value: open.includes(key) ? [key] : [],
                    onValueChange: (next) =>
                      setOpen((now) => [
                        ...now.filter((other) => other !== key),
                        ...next,
                      ]),
                    items: [
                      {
                        value: key,
                        triggerLabel: [
                          spokenPrompt(timer.prompt),
                          timerSchedule(timer),
                          timer.lost === true && LOST,
                          relativeIn(timer.nextFireAt),
                        ]
                          .filter(Boolean)
                          .join(", "),
                        title: h(TimerTitle, {
                          timer,
                          open: open.includes(key),
                        }),
                        content: h(TimerDetails, {
                          timer,
                          onCancel: () => setCancelling(timer),
                        }),
                      },
                    ],
                  });
                })
              : h(
                  "p",
                  { className: `${styles.message} text-body-sm text-subtle` },
                  "Nothing scheduled. When this agent plans to wake itself up later, it shows here.",
                ),
          ),
      note &&
        h("p", { role: "status", className: "text-body-sm text-subtle" }, note),
      cancelling &&
        h(CancelDialog, {
          timer: cancelling,
          onCancel: cancel,
          afterCancel: heading,
          onClose: () => setCancelling(undefined),
        }),
    );
  }

  return { WaitingOn };
}
