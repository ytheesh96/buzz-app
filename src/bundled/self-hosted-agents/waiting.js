// "Waiting on": a hosted agent's own Claude timers (CronCreate, ScheduleWakeup)
// as buzz-host's `timers.list` reports them, under its Attention tab. The owner
// sees what will wake the agent and can cancel a timer (`timers.cancel`).

import { watchOrPoll, whileVisible } from "./visible.js";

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

/** What kind of timer it is, in words. */
export function timerSchedule(timer) {
  if (timer.kind === "cron")
    return timer.recurring === false
      ? `Once (${cronText(timer.cron)})`
      : cronText(timer.cron);
  return "Wake-up";
}

/** A future time (ms) relative to now: "in 5m", "in 2h", "due now". */
export function relativeIn(at, now = Date.now()) {
  if (!at) return "";
  const secs = Math.round((at - now) / 1000);
  if (secs < 30) return secs < -90 ? "overdue" : "due now";
  if (secs < 3600) return `in ${Math.max(1, Math.round(secs / 60))}m`;
  if (secs < 86400) return `in ${Math.round(secs / 3600)}h`;
  return `in ${Math.round(secs / 86400)}d`;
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

export function createWaiting({ React, client, ctx, Icon, Btn }) {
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
    if (!target || typeof ctx.navigation?.open !== "function") return false;
    void Promise.resolve(ctx.navigation.open(target)).catch(() => {});
    return true;
  };

  function TimerRow({ timer, onCancel }) {
    const [open, setOpen] = React.useState(false);
    const [confirming, setConfirming] = React.useState(false);
    const [busy, setBusy] = React.useState(false);
    const [note, setNote] = React.useState("");
    const schedule = timerSchedule(timer);
    const lost = timer.lost === true;
    const cancel = async () => {
      setBusy(true);
      setNote("");
      try {
        const r = await onCancel(timer);
        if (r?.heldByClaude)
          setNote(
            "Cancelled. Claude still holds it; if it fires, Buzz stops that turn.",
          );
      } catch (e) {
        setNote(String(e.message ?? e));
      }
      setBusy(false);
      setConfirming(false);
    };
    const canOpen =
      !!timer.channelId && chatTarget(timer.channelId, relaySnapshot());
    return h(
      "li",
      {
        className: "attention-timeline-event",
        "data-lost": lost ? "" : undefined,
      },
      h(
        "details",
        { open },
        h(
          "summary",
          {
            className: "attention-activity-row",
            "aria-label": `${schedule}: ${timer.prompt}`,
            onClick: (event) => {
              event.preventDefault();
              setOpen(!open);
            },
          },
          h(Icon, { name: timer.kind === "cron" ? "clock" : "chat" }),
          h(
            "span",
            {
              className:
                "attention-activity-summary text-body-sm text-secondary",
            },
            lost &&
              h(
                "span",
                { style: { color: "var(--text-warning, #b45309)" } },
                "Lost · ",
              ),
            `${schedule} · ${timer.prompt}`,
          ),
          h(
            "span",
            {
              className: "attention-activity-time text-caption text-subtle",
              title: timer.nextFireAt
                ? new Date(timer.nextFireAt).toLocaleString()
                : undefined,
            },
            relativeIn(timer.nextFireAt),
          ),
          h(Icon, { name: "caret" }),
        ),
        open &&
          h(
            "div",
            {
              className: "text-body-sm",
              style: {
                display: "grid",
                gap: "var(--space-2)",
                padding: "var(--space-1) var(--space-3) var(--space-3)",
              },
            },
            h(
              "p",
              {
                className: "m-0 text-primary",
                style: { whiteSpace: "pre-wrap", overflowWrap: "anywhere" },
              },
              timer.prompt,
            ),
            timer.reason &&
              h("p", { className: "m-0 text-subtle" }, `Why: ${timer.reason}`),
            lost &&
              h(
                "p",
                {
                  className: "m-0",
                  style: { color: "var(--text-warning, #b45309)" },
                },
                "The Claude process that set this wake-up is gone. Buzz delivers it to the chat when it is due.",
              ),
            h(
              "p",
              { className: "m-0 text-subtle" },
              `${timer.tool ?? (timer.kind === "cron" ? "CronCreate" : "ScheduleWakeup")} · next ${timer.nextFireAt ? new Date(timer.nextFireAt).toLocaleString() : "unknown"}${timer.expiresAt ? ` · expires ${new Date(timer.expiresAt).toLocaleDateString()}` : ""} · runs in `,
              canOpen
                ? h(
                    "a",
                    {
                      href: "#",
                      style: {
                        color: "inherit",
                        textDecoration: "underline",
                        cursor: "pointer",
                      },
                      onClick: (event) => {
                        event.preventDefault();
                        openChat(timer.channelId);
                      },
                    },
                    timer.root ? "its thread" : "its chat",
                  )
                : timer.root
                  ? "its thread"
                  : "its chat",
            ),
            h(
              "div",
              {
                style: {
                  display: "flex",
                  gap: "var(--space-2)",
                  alignItems: "center",
                },
              },
              confirming
                ? [
                    h(
                      "span",
                      { key: "q", className: "text-secondary" },
                      "Cancel this timer?",
                    ),
                    h(
                      Btn,
                      {
                        key: "yes",
                        size: "sm",
                        variant: "destructive",
                        disabled: busy,
                        onClick: () => void cancel(),
                      },
                      busy ? "Cancelling…" : "Yes, cancel it",
                    ),
                    h(
                      Btn,
                      {
                        key: "no",
                        size: "sm",
                        disabled: busy,
                        onClick: () => setConfirming(false),
                      },
                      "Keep",
                    ),
                  ]
                : h(
                    Btn,
                    { size: "sm", onClick: () => setConfirming(true) },
                    "Cancel",
                  ),
            ),
            note &&
              h("p", { role: "status", className: "m-0 text-subtle" }, note),
          ),
      ),
    );
  }

  /** The agent's Claude timers: a section for its Attention tab. */
  function WaitingOn({ pubkey }) {
    const [state, setState] = React.useState({ timers: undefined, error: "" });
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
      await refresh();
      return r;
    };
    const { timers, error } = state;
    if (timers === null || (timers === undefined && !error)) return null;
    const sorted = [...(timers ?? [])].sort(
      (a, b) => (a.nextFireAt ?? Infinity) - (b.nextFireAt ?? Infinity),
    );
    return h(
      "section",
      {
        "data-buzz-ui": "",
        className: "attention-page",
        "aria-label": "Waiting on",
      },
      h(
        "div",
        { className: "attention-content" },
        h(
          "h5",
          { className: "attention-section-label text-caption text-subtle" },
          "Waiting on",
        ),
        error &&
          h(
            "p",
            { role: "alert", className: "text-body-sm text-danger" },
            error,
          ),
        timers &&
          (sorted.length
            ? h(
                "ol",
                {
                  className: "attention-timeline",
                  "aria-label": "Claude timers",
                },
                ...sorted.map((timer) =>
                  h(TimerRow, {
                    key: `${timer.scopeKey}\n${timer.sessionId}\n${timer.id}`,
                    timer,
                    onCancel: cancel,
                  }),
                ),
              )
            : h(
                "p",
                { className: "m-0 text-body-sm text-subtle" },
                "Nothing scheduled. When this agent sets a Claude timer (a wake-up or a cron), it shows here.",
              )),
      ),
    );
  }

  return { WaitingOn };
}
