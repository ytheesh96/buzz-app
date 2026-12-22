// Agent desktop: the desktop popup, the Desktop tab, and the in-chat preview.
import { agentListOf } from "../self-hosted-agents/agent-list.js";
import { buildTurns } from "../self-hosted-agents/activity.js";
import { onVisibility, pageVisible } from "../self-hosted-agents/visible.js";
import {
  CircleNotchIcon,
  DotsThreeIcon,
} from "../../shared/design-system/icons";
import { Badge } from "../../shared/design-system/ui/Badge";
import { Button } from "../../shared/design-system/ui/Button";
import { ChoiceRow } from "../../shared/design-system/ui/ChoiceRow";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import {
  MenuItem,
  MenuPopup,
  MenuRoot,
  MenuTrigger,
} from "../../shared/design-system/ui/Menu";
import { SurfaceButton } from "../../shared/design-system/ui/SurfaceButton";
import styles from "./desktop.module.css";
import { attachPaste } from "./paste.js";

/** How many turns' last screens are kept for their chat rows. */
const TURNS_KEPT = 40;
const HEX_PUBKEY = /^[0-9a-f]{64}$/i;

/** The removed Viewport page's id. A hidden page under it forwards old links to the popup. */
export const VIEWPORT_PAGE_ID = "desktops";

/** Route params of an old Viewport link (`{ pubkey?, take? }`), or null if invalid. */
export function parseViewportRoute(params) {
  if (!params || typeof params !== "object" || Array.isArray(params))
    return null;
  if (Object.keys(params).some((k) => k !== "pubkey" && k !== "take"))
    return null;
  const pubkey =
    typeof params.pubkey === "string" && HEX_PUBKEY.test(params.pubkey)
      ? params.pubkey.toLowerCase()
      : "";
  if (params.pubkey !== undefined && !pubkey) return null;
  if (
    params.take !== undefined &&
    typeof params.take !== "boolean" &&
    params.take !== "1" &&
    params.take !== "true"
  )
    return null;
  const take =
    params.take === true || params.take === "1" || params.take === "true";
  if (take && !pubkey) return null;
  return { pubkey, take };
}

export function validateViewportRoute(params) {
  return parseViewportRoute(params) !== null;
}

/** "<agent> <turn> <live|done> <threadRoot>" per desktop agent working on this request. */
export function previewKeys(snap, channelId, messageId, agents) {
  if (!snap?.turns || !messageId || !agents.size) return "";
  const latest = new Map();
  for (const t of snap.turns) {
    if (
      t.channelId !== channelId ||
      !agents.has(t.agent) ||
      !t.triggeringEventIds?.includes(messageId)
    )
      continue;
    const prev = latest.get(t.agent);
    if (!prev || t.timestamp > prev.timestamp) latest.set(t.agent, t);
  }
  return [...latest.values()]
    .map(
      (t) =>
        `${t.agent} ${t.turnId} ${t.state === "working" ? "live" : "done"} ${t.threadRootId ?? ""}`,
    )
    .join("\n");
}

// Lines the preview up under the activity bubble: an empty column as wide as
// the avatar beside Buzz's messages, then the gap Buzz leaves after it.
export const PREVIEW_ROW_CSS = [
  "[data-buzz-host-preview-row]{display:flex;gap:var(--space-2);width:min(100%,var(--timeline-measure,52rem));margin-inline:auto;padding-block:var(--space-half)}",
  "[data-buzz-host-preview-row]::before{content:'';flex:0 0 var(--size-message-avatar)}",
  "[data-buzz-host-preview-row]>div{flex:1;min-width:0}",
  "[data-buzz-host-preview-row=timeline]{gap:var(--space-3);padding-bottom:var(--space-2)}",
  "html[data-message-density=compact] [data-buzz-host-preview-row]{gap:var(--space-5);padding-block:var(--space-1) calc(var(--space-1) + var(--space-half))}",
].join("");

/** How a machine that isn't answering reads: this app's own connection errors
 * (features/agents/machine-connection.ts) and the network's codes. */
const NO_ANSWER =
  /^Connection to buzz-host closed|^buzz-host did not answer|^Nothing answered at this address|\b(ECONN(REFUSED|RESET|ABORTED)|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|EPIPE)\b/;

/** One plain line for why the desktop can't be shown. Any other error, such as
 * a permission or setup problem, is the machine's answer, so it stays. */
export function viewProblem(error) {
  return NO_ANSWER.test(error)
    ? "Its machine didn’t answer. Check that it’s on and connected."
    : error;
}

/** The short name buzz-host shows for a lease's holder: a hash of its viewer id. */
async function viewerHash(viewerId) {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(viewerId),
  );
  return [...new Uint8Array(bytes)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 12);
}

export function createDesktop({ React, client, ctx, uiKit, Icon }) {
  const { h, Note } = uiKit;

  // ----- Agent desktop: one inline live view per agent -----
  // Mounted in the desktop popup's stage (never monitor-wide browser
  // fullscreen). While someone has control, Esc goes to the remote desktop:
  // the stage stops it before the popup's Escape-to-close sees it.
  const viewers = new Map();
  // This app's own viewers that have taken over, by the hash buzz-host shows.
  const ownHolders = new Set();
  /** Who has control, from a lease buzz-host shows: "you", "other" or "". */
  const controlOf = (pubkey, lease) =>
    lease?.holder !== "human"
      ? ""
      : viewers.get(pubkey)?.snapshot().mine ||
          ownHolders.has(lease.viewer_hash)
        ? "you"
        : "other";
  function desktopViewer(pubkey) {
    let v = viewers.get(pubkey);
    if (!v) {
      v = createViewer(pubkey);
      viewers.set(pubkey, v);
    }
    return v;
  }
  ctx.effect(() => () => {
    for (const v of viewers.values()) v.dispose();
    viewers.clear();
  });

  function createViewer(pubkey) {
    const screen = document.createElement("div");
    screen.setAttribute("data-buzz-host-desktop-stage", "");
    screen.style.cssText =
      "width:100%;height:100%;min-width:0;min-height:0;overflow:hidden;background:#000;outline:none";
    let rfb = null;
    let viewerId = "";
    let connecting = null;
    // Bumped by disconnect(), so a connect() it overtook stands down and the
    // next open() starts a fresh one instead of reusing it.
    let generation = 0;
    let state = { status: "off", mine: false, error: "", busy: "" };
    const listeners = new Set();
    const set = (patch) => {
      state = { ...state, ...patch };
      for (const l of listeners) l();
    };

    // While the user has control, keep Escape inside the remote desktop so no
    // Buzz ancestor listener intercepts it. noVNC's canvas handles keydown
    // first (target phase) and sends XK_ESCAPE to Xvnc before bubbling here.
    screen.addEventListener("keydown", (e) => {
      if (state.mine && e.key === "Escape") {
        e.stopPropagation();
      }
    });
    screen.addEventListener("pointerdown", () => {
      if (state.mine) rfb?.focus();
    });
    // Ctrl/Cmd+V pastes the owner's clipboard text while they hold the desktop.
    const detachPaste = attachPaste({
      screen,
      rfb: () => rfb,
      mine: () => state.mine,
      onError: (error) => set({ error }),
    });

    function repaint(r) {
      try {
        const d = r._display; // noVNC's Display: draw the whole back buffer again
        if (d?.width && d?.height) {
          d._damage(0, 0, d.width, d.height);
          d.flip();
        }
      } catch {}
    }
    function rescale(r) {
      if (rfb !== r) return;
      try {
        r.scaleViewport = true; // rescales to the current box
      } catch {}
      repaint(r);
    }
    function refit() {
      const r = rfb;
      if (!r) return;
      // After layout, and again once any panel transition settles (WebKitGTK canvas repaint).
      requestAnimationFrame(() => requestAnimationFrame(() => rescale(r)));
      setTimeout(() => rescale(r), 250);
    }

    function connect() {
      if (rfb) return Promise.resolve();
      if (connecting) return connecting;
      const gen = ++generation;
      const stale = () => gen !== generation;
      const attempt = (async () => {
        set({ status: "connecting", error: "" });
        try {
          // noVNC is large, so it loads with the first desktop opened.
          const [v, { default: RFB }] = await Promise.all([
            client.call("desktop.view", { pubkey }, { timeoutMs: 60000 }),
            import("@novnc/novnc"),
          ]);
          if (stale()) return; // disconnected meanwhile
          const desktopPath = v.ticket
            ? `/desktop?ticket=${encodeURIComponent(v.ticket)}`
            : v.path;
          const candidates = await client.resolveUrlsForAgent(
            pubkey,
            desktopPath,
          );
          if (!candidates.length) {
            throw new Error(
              "No buzz-host server URL configured for this agent desktop.",
            );
          }
          if (stale()) return; // disconnected while resolving routes

          const startCandidate = (index) => {
            const candidate = candidates[index];
            let connected = false;
            let r;
            try {
              r = new RFB(screen, candidate.url, {
                wsProtocols: ["binary"],
                shared: true,
              });
            } catch (err) {
              if (index + 1 < candidates.length) {
                startCandidate(index + 1);
                return;
              }
              throw err;
            }
            r.viewOnly = true;
            r.scaleViewport = true;
            r.resizeSession = false;
            r.background = "black";
            r.addEventListener("connect", () => {
              if (rfb !== r) return;
              connected = true;
              set({ status: "live" });
              refit();
            });
            r.addEventListener("disconnect", (e) => {
              if (rfb !== r) return;
              if (
                !connected &&
                index + 1 < candidates.length &&
                state.status === "connecting"
              ) {
                rfb = null;
                try {
                  startCandidate(index + 1);
                  return;
                } catch {}
              }
              rfb = null;
              viewerId = "";
              set({
                status: "off",
                mine: false,
                error: e.detail?.clean
                  ? ""
                  : "The desktop closed. It may have stopped, or someone else opened it.",
              });
            });
            rfb = r;
          };

          viewerId = v.viewer;
          startCandidate(0);
        } catch (e) {
          if (stale()) return; // a newer connect() owns the view now
          rfb = null;
          viewerId = "";
          set({ status: "off", error: String(e.message ?? e) });
          throw e;
        } finally {
          if (connecting === attempt) connecting = null;
        }
      })();
      connecting = attempt;
      return attempt;
    }

    function disconnect() {
      generation++;
      connecting = null;
      const r = rfb;
      rfb = null;
      viewerId = "";
      try {
        r?.disconnect(); // buzz-host hands control back when the view closes
      } catch {}
      set({ status: "off", mine: false });
    }

    async function lease(take) {
      if (!viewerId) return;
      if (take)
        try {
          ownHolders.add(await viewerHash(viewerId));
        } catch {} // No Web Crypto: `mine` alone says who has control.
      const r = await client.call(
        "desktop.lease",
        { pubkey, viewer: viewerId, take },
        { timeoutMs: 20000 },
      );
      if (rfb) rfb.viewOnly = !r.mine;
      set({ mine: r.mine });
      if (r.mine) rfb?.focus();
    }

    const act = (label, task) => {
      set({ busy: label, error: "" });
      return Promise.resolve()
        .then(task)
        .catch((e) => set({ error: String(e.message ?? e) }))
        .finally(() => set({ busy: "" }));
    };

    function open({ take = false } = {}) {
      return act(take ? "take" : "watch", async () => {
        await connect();
        if (take && !state.mine) await lease(true);
      });
    }

    const takeOver = () =>
      act("take", async () => {
        await connect();
        await lease(true);
      });

    const handBack = () =>
      act("back", async () => {
        await lease(false);
      });

    function attach(host) {
      if (!host) return () => {};
      if (screen.parentNode !== host) host.replaceChildren(screen);
      let observer = null;
      if (typeof ResizeObserver === "function") {
        observer = new ResizeObserver(() => refit());
        observer.observe(host);
      }
      refit();
      return () => {
        observer?.disconnect();
        if (screen.parentNode === host) screen.remove();
        disconnect();
      };
    }

    return {
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      snapshot: () => state,
      attach,
      refit,
      open,
      connect: () => open({ take: false }),
      disconnect,
      takeOver,
      handBack,
      dispose() {
        detachPaste();
        screen.remove();
        disconnect();
        listeners.clear();
      },
    };
  }

  // ----- Desktop popup: the live desktop with a side pane to steer the agent -----
  // One popup at a time. `turn` names the conversation the agent works in, and
  // the turn it was opened from ({ channelId, threadRootId, turnId }); a message sent from the side pane goes to
  // exactly that scope, so it steers the running turn instead of starting a
  // separate session.
  const popupStore = (() => {
    let state = null;
    const listeners = new Set();
    return {
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      snapshot: () => state,
      set(next) {
        state = next;
        for (const l of listeners) l();
      },
    };
  })();
  // The app overlay mounts one popup host for the whole app. Without it (a
  // build that doesn't bundle this plugin), the component that opened the
  // popup draws it while it stays mounted.
  let overlayHost = false;
  let opened = 0;

  function openDesktop(pubkey, { take = false, turn, owner } = {}) {
    if (typeof pubkey !== "string" || !HEX_PUBKEY.test(pubkey)) return;
    popupStore.set({
      key: ++opened,
      pubkey: pubkey.toLowerCase(),
      take: take === true,
      turn: turn?.channelId
        ? {
            channelId: turn.channelId,
            threadRootId: turn.threadRootId || "",
            turnId: turn.turnId || "",
          }
        : null,
      owner,
    });
  }
  const closeDesktop = () => popupStore.set(null);
  // Identifies the component that opened the popup, for the no-overlay fallback.
  const usePopupOwner = () => React.useRef({}).current;

  function relaySnapshot() {
    try {
      return ctx.reflect?.get?.("relay")?.snapshot?.();
    } catch {
      return undefined;
    }
  }

  /** The owner's DM with `pubkey`, if the session knows one. */
  function directMessageWith(session, pubkey) {
    try {
      const viewer = session?.viewer;
      const { channels } = session.channels.list();
      return channels.find((c) => {
        if (c.channelType !== "dm") return false;
        // `participants` lists the DM's other members; `members` everyone.
        if (c.participants?.length)
          return c.participants.length === 1 && c.participants[0] === pubkey;
        const members = c.members ?? [];
        return (
          members.includes(pubkey) &&
          members.every((m) => m === pubkey || m === viewer) &&
          members.length <= 2
        );
      });
    } catch {
      return undefined;
    }
  }

  function DesktopPopupHost({ owner } = {}) {
    const popup = React.useSyncExternalStore(
      popupStore.subscribe,
      popupStore.snapshot,
    );
    if (!popup) return null;
    if (owner !== undefined ? popup.owner !== owner : !overlayHost) return null;
    return h(DesktopPopup, { key: popup.key, ...popup, close: closeDesktop });
  }

  function DesktopPopup({ pubkey, take, turn, close }) {
    const { ui } = ctx.conversation;
    // Watched, not only read: it says who has control now.
    const agents = React.useSyncExternalStore(
      desktopAgents.watch,
      desktopAgents.snapshot,
    );
    const name = agents.get(pubkey)?.name || pubkey.slice(0, 8);
    const viewer = desktopViewer(pubkey);
    const view = React.useSyncExternalStore(viewer.subscribe, viewer.snapshot);
    const stageRef = React.useRef(null);
    const [paneOpen, setPaneOpen] = React.useState(true);
    const [stopping, setStopping] = React.useState(false);
    const [stopError, setStopError] = React.useState("");
    const [stopNote, setStopNote] = React.useState("");
    const [stoppingDesktop, setStoppingDesktop] = React.useState(false);
    const [confirmStop, setConfirmStop] = React.useState(false);
    const relay = relaySnapshot();
    const session = relay?.session;
    const scope = relay?.scope ?? session?.scope;
    // buzz-host stops whatever runs in the conversation, so Stop turn is only
    // offered while that is still the turn this popup was opened from.
    const activity = session?.agentActivity;
    const turnRuns = () =>
      Boolean(
        turn?.turnId &&
          activity
            ?.snapshot()
            ?.turns?.some(
              (t) =>
                t.agent === pubkey &&
                t.turnId === turn.turnId &&
                t.state === "working",
            ),
      );
    const turnLive = React.useSyncExternalStore(
      activity?.subscribe ?? noSubscribe,
      turnRuns,
    );
    // Where the side pane reads and posts: the turn's own scope, else the
    // owner's DM with the agent.
    const chat = React.useMemo(() => {
      if (turn)
        return {
          channelId: turn.channelId,
          threadRootId: turn.threadRootId || undefined,
        };
      const dm = session && directMessageWith(session, pubkey);
      return dm ? { channelId: dm.id, channelName: dm.name || name } : null;
    }, [turn, session, pubkey, name]);

    React.useEffect(() => {
      const el = stageRef.current;
      if (!el) return undefined;
      const detach = viewer.attach(el);
      void viewer.open({ take });
      return detach;
    }, [viewer, take]);
    React.useEffect(() => {
      viewer.refit();
    }, [paneOpen, viewer]);

    const stop = async () => {
      if (!turnRuns()) return;
      setStopping(true);
      setStopError("");
      setStopNote("");
      try {
        const answer = await client.call(
          "interrupt",
          {
            pubkey,
            channelId: turn.channelId,
            threadRootId: turn.threadRootId || undefined,
            // The host stops only this turn. Older ones ignore it.
            turnId: turn.turnId,
          },
          { timeoutMs: 20000 },
        );
        if (answer?.reason === "turn-changed")
          setStopNote("That turn already ended.");
      } catch (e) {
        setStopError(String(e.message ?? e));
      } finally {
        setStopping(false);
      }
    };

    // Stops the desktop itself (Xfce, its browser and apps), not the turn; it
    // starts again the next time the agent uses it.
    const stopDesktop = async () => {
      setStoppingDesktop(true);
      setStopError("");
      setStopNote("");
      try {
        viewer.disconnect();
        await client.call("desktop.stop", { pubkey }, { timeoutMs: 30000 });
        close?.();
      } catch (e) {
        setStopError(String(e.message ?? e));
      } finally {
        setStoppingDesktop(false);
      }
    };

    const live = view.status === "live";
    const working = Boolean(view.busy);
    const entry = agents.get(pubkey);
    const status = stoppingDesktop
      ? { tone: "neutral", text: "Stopping desktop…" }
      : stopping
        ? { tone: "neutral", text: "Stopping turn…" }
        : !live
          ? undefined
          : view.mine
            ? { tone: "success", text: "You have control" }
            : controlOf(pubkey, entry?.lease) === "other"
              ? { tone: "neutral", text: "Someone else has control" }
              : { tone: "success", text: "Live" };
    const actions = h(
      React.Fragment,
      null,
      status &&
        h(
          "span",
          { "data-buzz-host-popup-status": "", role: "status" },
          h(
            Badge,
            { tone: status.tone },
            h("span", {
              "aria-hidden": "true",
              className: styles.dot,
              "data-on-badge": "",
            }),
            status.text,
          ),
        ),
      live &&
        h(
          Button,
          {
            size: "sm",
            variant: "prominent",
            loading: view.busy === "take" || view.busy === "back",
            disabled: view.busy === "watch",
            onClick: () =>
              void (view.mine ? viewer.handBack() : viewer.takeOver()),
          },
          view.mine ? "Hand back" : "Take over",
        ),
      // Two different stops, each saying what it stops.
      h(
        MenuRoot,
        null,
        h(MenuTrigger, {
          render: h(IconButton, {
            size: "compact",
            "aria-label": "More desktop actions",
            icon: h(DotsThreeIcon, { size: 20 }),
          }),
        }),
        h(
          MenuPopup,
          { align: "end" },
          turnLive &&
            h(
              MenuItem,
              { disabled: stopping, onClick: () => void stop() },
              h(ChoiceRow, {
                label: "Stop turn",
                description: `${name} stops what it’s doing now`,
              }),
            ),
          h(
            MenuItem,
            {
              tone: "danger",
              disabled: stoppingDesktop || working,
              // It loses the agent's open apps, so it asks first.
              onClick: () =>
                ui.AlertDialog ? setConfirmStop(true) : void stopDesktop(),
            },
            h(ChoiceRow, {
              label: ui.AlertDialog ? "Stop desktop…" : "Stop desktop",
              description: "Closes its apps and browser",
            }),
          ),
        ),
      ),
      ui.AlertDialog &&
        h(ui.AlertDialog, {
          open: confirmStop,
          onOpenChange: setConfirmStop,
          title: `Stop ${name}’s desktop?`,
          description:
            "Closes its apps and browser, and anything open in them. It starts again the next time it’s used.",
          actions: h(
            React.Fragment,
            null,
            h(Button, { onClick: () => setConfirmStop(false) }, "Cancel"),
            h(
              Button,
              {
                variant: "destructive",
                onClick: () => {
                  setConfirmStop(false);
                  void stopDesktop();
                },
              },
              "Stop desktop",
            ),
          ),
        }),
    );

    const waiting = stoppingDesktop
      ? `Stopping ${name}’s desktop…`
      : view.status === "connecting"
        ? `Connecting to ${name}’s desktop…`
        : "";
    const stage = h(
      "div",
      {
        "data-buzz-host-popup-stage": view.mine ? "control" : "",
        className: styles.stage,
      },
      // noVNC's host; React never manages its children.
      h("div", {
        ref: stageRef,
        className: styles.screen,
        style: {
          display: live || view.status === "connecting" ? "block" : "none",
        },
      }),
      waiting &&
        h(
          "div",
          { className: `${styles.message} text-body-sm`, role: "status" },
          h(CircleNotchIcon, {
            className: styles.spinner,
            size: 28,
            "aria-hidden": "true",
          }),
          waiting,
        ),
      view.status === "off" &&
        !waiting &&
        h(
          "div",
          { className: styles.message },
          h(
            "p",
            { className: "m-0 text-label", role: view.error && "alert" },
            view.error ? "Can’t show the desktop" : "The desktop is closed",
          ),
          view.error &&
            h(
              "p",
              {
                className: "m-0 text-body-sm text-subtle",
                // What went wrong, for a report.
                title: view.error,
              },
              viewProblem(view.error),
            ),
          h(
            Button,
            {
              variant: "prominent",
              loading: view.busy === "watch",
              disabled: working,
              onClick: () => void viewer.open(),
            },
            view.error ? "Try again" : "Open desktop",
          ),
        ),
      // Errors while the desktop is up (a paste that failed, a take-over or
      // hand-back that didn't go through) show over the stage; the off state
      // shows the viewer's own error above.
      ((view.status !== "off" && view.error) || stopError || stopNote) &&
        h(
          "div",
          { className: styles.stageErrors },
          view.status !== "off" &&
            view.error &&
            h(Note, { tone: "error" }, view.error),
          stopError && h(Note, { tone: "error" }, stopError),
          stopNote && h("div", { role: "status" }, h(Note, null, stopNote)),
        ),
    );

    let pane =
      chat && session && scope
        ? h(ui.Chat, {
            session,
            scope,
            channelId: chat.channelId,
            channelName: chat.channelName,
            threadRootId: chat.threadRootId,
            label: `Message ${name}`,
          })
        : null;

    const title = `${name}’s desktop`;
    if (pane && InPopupPane)
      pane = h(InPopupPane.Provider, { value: true }, pane);
    return h(ui.ReviewViewer, {
      title,
      actions,
      stage,
      aside: pane
        ? {
            title: "Conversation",
            icon: h(Icon, { name: "chat", size: 20 }),
            open: paneOpen,
            onOpenChange: setPaneOpen,
            content: pane,
          }
        : undefined,
      onClose: close,
    });
  }

  // ----- Desktop, in the agent's Settings / Desktop tab -----
  function DesktopSettings({ ui, agent }) {
    const pubkey = agent.pubkey;
    const name = agent.name || "the agent";
    const machine = client.machineFor?.(pubkey);
    const desktopUnsupported =
      machine?.capabilities?.desktop === false ||
      machine?.platform === "darwin";
    const viewer = desktopViewer(pubkey);
    const view = React.useSyncExternalStore(viewer.subscribe, viewer.snapshot);
    const popupOwner = usePopupOwner();
    const [info, setInfo] = React.useState();
    const [busy, setBusy] = React.useState("");
    const [error, setError] = React.useState("");
    const refresh = React.useCallback(
      async (signal) => {
        if (desktopUnsupported) return;
        try {
          setInfo(
            await client.call(
              "desktop.status",
              { pubkey },
              { signal, timeoutMs: 30000 },
            ),
          );
          setError("");
        } catch (e) {
          if (!signal?.aborted) setError(String(e.message ?? e));
        }
      },
      [pubkey, desktopUnsupported],
    );
    React.useEffect(() => {
      if (desktopUnsupported) return undefined;
      const controller = new AbortController();
      refresh(controller.signal);
      return () => controller.abort();
    }, [refresh, desktopUnsupported]);
    if (desktopUnsupported) {
      const hostName = machine?.name || "this machine";
      const subtitle = `${name} runs on ${hostName} (macOS). Virtual Linux desktops in Viewport are only available on Linux hosts.`;
      return h(
        ui.SettingsGroup,
        null,
        h(ui.PreferenceRow, {
          title: "Desktop unavailable on macOS",
          subtitle,
        }),
      );
    }
    const act = async (label, task) => {
      setBusy(label);
      setError("");
      try {
        await task();
      } catch (e) {
        setError(String(e.message ?? e));
      } finally {
        setBusy("");
      }
    };
    const toggle = () =>
      act("toggle", async () => {
        const enabled = !info.enabled;
        if (!enabled) viewer.disconnect();
        setInfo(
          await client.call(
            "desktop.set",
            { pubkey, enabled },
            { timeoutMs: 90000 },
          ),
        );
      });
    const stop = () =>
      act("stop", async () => {
        viewer.disconnect();
        await client.call("desktop.stop", { pubkey }, { timeoutMs: 30000 });
        await refresh();
      });

    const on = info?.enabled === true;
    const working = Boolean(busy || view.busy);
    const state = !info
      ? ""
      : info.lease?.holder === "human"
        ? " Someone has taken over."
        : info.running
          ? " Running now."
          : " Stopped; it starts when used.";
    const rows = [
      {
        key: "desktop",
        title: "Desktop",
        subtitle: error
          ? error
          : !info
            ? "Reading from buzz-host…"
            : busy === "toggle"
              ? `Restarting ${name}…`
              : on
                ? `${name} has its own Linux desktop on your server (Xfce and a browser) and uses it through computer tools, never your screen.${state} Turning it off stops it and restarts ${name}.`
                : `Off: ${name} has no computer tools. Turning it on restarts ${name} and adds about 65 tools to its sessions.`,
        trailing: info
          ? h(
              "button",
              {
                type: "button",
                role: "switch",
                "aria-checked": on,
                "aria-label": `Desktop for ${name}`,
                "data-buzz-ui": "",
                className: "buzz-switch-control",
                "data-checked": on ? "" : undefined,
                "data-unchecked": on ? undefined : "",
                "data-disabled": working ? "" : undefined,
                disabled: working,
                onClick: () => void toggle(),
              },
              h("span", {
                className: "buzz-switch-thumb",
                "data-checked": on ? "" : undefined,
              }),
            )
          : error
            ? h(
                ui.Button,
                { size: "sm", type: "button", onClick: () => refresh() },
                "Retry",
              )
            : null,
      },
      on && {
        key: "open",
        title: "Open desktop",
        subtitle: `Opens ${name}'s desktop in a popup, beside your messages with ${name}. Take over there to use it yourself, for example to sign in to a site for the agent.`,
        action: {
          label: "Open",
          onClick: () => openDesktop(pubkey, { owner: popupOwner }),
        },
      },
      on &&
        info.running && {
          key: "stop",
          title: "Stop desktop",
          subtitle:
            "Closes its apps and browser. It starts again the next time it's used.",
          action: {
            label: busy === "stop" ? "Stopping…" : "Stop",
            onClick: () => void stop(),
          },
        },
    ].filter(Boolean);

    const popupHost =
      !overlayHost && h(DesktopPopupHost, { owner: popupOwner });
    return h(
      ui.SettingsGroup,
      null,
      popupHost,
      ...rows.map((row) =>
        h(ui.PreferenceRow, {
          key: row.key,
          title: row.title,
          subtitle: row.subtitle,
          trailing:
            row.trailing ??
            (row.action &&
              h(
                ui.Button,
                { size: "sm", disabled: working, onClick: row.action.onClick },
                row.action.label,
              )),
        }),
      ),
    );
  }

  // ----- In-chat preview of the agent's desktop -----
  // Agents with a desktop, by pubkey: { name, running, lease }. `running`:
  // its desktop is up; `lease`: who has control of it.
  const desktopAgents = (() => {
    let agents = new Map();
    const listeners = new Set();
    let off = null;
    // Card status dots want fresher running state than previews' names.
    let watchers = 0;
    let offWatch = null;
    const same = (a, b) =>
      a &&
      b &&
      a.name === b.name &&
      a.running === b.running &&
      a.lease?.holder === b.lease?.holder &&
      a.lease?.viewer_hash === b.lease?.viewer_hash;
    const update = (r) => {
      const next = new Map(
        (r?.agents ?? [])
          .filter(
            (a) =>
              a.desktop &&
              a.desktopSupported !== false &&
              typeof a.pubkey === "string",
          )
          .map((a) => [
            a.pubkey.toLowerCase(),
            {
              name: a.name || "",
              running: a.desktopRunning === true,
              lease: a.desktopLease,
            },
          ]),
      );
      if (
        next.size !== agents.size ||
        [...next].some(([p, a]) => !same(agents.get(p), a))
      ) {
        agents = next;
        for (const l of [...listeners]) l();
      }
    };
    const list = () => agentListOf(client);
    const subscribe = (listener) => {
      listeners.add(listener);
      off ??= list().subscribe(update);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          off?.();
          off = null;
        }
      };
    };
    return {
      subscribe,
      /** Like `subscribe`, and polls every 15 s while anyone watches and the window is visible. */
      watch(listener) {
        const unsubscribe = subscribe(listener);
        if (watchers++ === 0)
          // A listener of its own: the list keys subscribers by listener.
          offWatch = list().subscribe((r) => update(r), { everyMs: 15000 });
        return () => {
          unsubscribe();
          if (--watchers === 0) {
            offWatch?.();
            offWatch = null;
          }
        };
      },
      snapshot: () => agents,
    };
  })();
  // Set inside the popup's own side pane: the desktop is already open beside it.
  const InPopupPane = React.createContext ? React.createContext(false) : null;
  const useInPopupPane =
    InPopupPane && React.useContext
      ? () => React.useContext(InPopupPane)
      : () => false;
  const stills = new Map(); // turnId -> the last still seen (survives a row remount)
  const turnStarts = new Map(); // turnId -> ms
  // Keeps the latest TURNS_KEPT turns: a still is a picture of tens of KB.
  const keep = (map, turnId, value) => {
    map.delete(turnId);
    map.set(turnId, value);
    if (map.size > TURNS_KEPT) map.delete(map.keys().next().value);
  };
  const noSubscribe = () => () => {};

  function PreviewRow({ layout, children }) {
    return h(
      "div",
      { "data-buzz-host-preview-row": layout ?? "timeline" },
      h("style", null, PREVIEW_ROW_CSS),
      h("div", null, children),
    );
  }

  function DesktopPreview(props) {
    const inPane = useInPopupPane();
    if (inPane) return null;
    return h(DesktopPreviewRows, props);
  }
  function DesktopPreviewRows(props) {
    const { session, channelId, message } = props;
    const agents = React.useSyncExternalStore(
      desktopAgents.subscribe,
      desktopAgents.snapshot,
    );
    const activity = session?.agentActivity;
    const keys = React.useSyncExternalStore(
      activity?.subscribe ?? noSubscribe,
      () => previewKeys(activity?.snapshot(), channelId, message?.id, agents),
    );
    if (!keys) return null;
    return h(
      React.Fragment,
      null,
      ...keys.split("\n").map((k) =>
        h(PreviewCard, {
          key: k.split(" ").slice(0, 2).join(" "),
          entry: k,
          session,
          channelId,
          layout: props.messageLayout,
        }),
      ),
    );
  }

  // What a card draws of a still: its picture, who has control, and its minute.
  const minuteOf = (still) => Math.floor(still.at / 60000);
  const sameStill = (a, b) =>
    Boolean(a) &&
    a.image === b.image &&
    a.lease?.holder === b.lease?.holder &&
    a.lease?.viewer_hash === b.lease?.viewer_hash &&
    minuteOf(a) === minuteOf(b);

  function PreviewCard({ entry, session, channelId, layout }) {
    const [pubkey, turnId, phase, threadRootId] = entry.split(" ");
    const live = phase === "live";
    // When the turn started: from its activity records, else when first seen here.
    const since = React.useMemo(() => {
      if (!turnStarts.has(turnId)) {
        let at;
        try {
          at = buildTurns(
            session.agentActivity.snapshot().records,
            pubkey,
          ).find((t) => t.id === turnId)?.at;
        } catch {}
        keep(
          turnStarts,
          turnId,
          Number.isFinite(at) ? at - 2000 : Date.now() - 5000,
        );
      }
      return turnStarts.get(turnId);
    }, [turnId, pubkey, session]);
    const [still, setStill] = React.useState(() => stills.get(turnId));
    const popupOwner = usePopupOwner();
    const turn = { channelId, threadRootId, turnId };
    const open = (take = false) =>
      openDesktop(pubkey, { take, turn, owner: popupOwner });
    // The agent uses its desktop, but its first picture isn't here yet.
    const [loading, setLoading] = React.useState(false);
    const agents = React.useSyncExternalStore(
      desktopAgents.subscribe,
      desktopAgents.snapshot,
    );
    const name = agents.get(pubkey)?.name || "Agent";

    React.useEffect(() => {
      if (!live) return undefined;
      let stopped = false;
      let reading = false;
      let timer;
      const tick = async () => {
        clearTimeout(timer);
        if (stopped || reading || !pageVisible()) return;
        reading = true;
        let wait = 2500;
        try {
          const prev = stills.get(turnId);
          const read = (after) =>
            client.call(
              "desktop.snapshot",
              {
                pubkey,
                width: 480,
                since: after,
                etag: prev?.etag,
                channelId,
                threadRootId: threadRootId || undefined,
              },
              { timeoutMs: 15000 },
            );
          let used = true;
          if (!prev) {
            // Nothing is newer than this, so it answers at once, with no
            // picture: whether the agent has used its desktop this turn.
            const { running, lastUse } = await read(Number.MAX_SAFE_INTEGER);
            if (stopped) return;
            used = Boolean(running && lastUse?.at >= since);
            setLoading(used);
          }
          // Not used yet: it may be later in the turn, so look again.
          const r = used ? await read(since) : undefined;
          if (stopped) return;
          if (
            r?.running &&
            r.lastUse?.at >= since &&
            (r.image || (r.same && prev))
          ) {
            const next = {
              ...prev,
              ...(r.image
                ? {
                    image: r.image,
                    etag: r.etag,
                    width: r.width,
                    height: r.height,
                  }
                : {}),
              at: r.at,
              lease: r.lease,
            };
            keep(stills, turnId, next);
            setStill((shown) => (sameStill(shown, next) ? shown : next));
            wait = 1500;
          }
        } catch {
          wait = 5000;
        } finally {
          reading = false;
        }
        if (!stopped) timer = setTimeout(tick, wait);
      };
      const stopWatching = onVisibility(tick);
      tick();
      return () => {
        stopped = true;
        stopWatching();
        clearTimeout(timer);
      };
    }, [live, pubkey, turnId, since, channelId, threadRootId]);

    const picture = still?.image;
    if (!picture && !(live && loading)) return null;
    const control = live ? controlOf(pubkey, still?.lease) : "";
    const status = !live
      ? `Finished · ${new Date(still.at).toLocaleTimeString([], {
          hour: "numeric",
          minute: "2-digit",
        })}`
      : control === "you"
        ? "You have control"
        : control === "other"
          ? "Someone else has control"
          : "Using its desktop";
    return h(
      PreviewRow,
      { layout },
      h(
        "div",
        {
          className: styles.card,
          "data-buzz-host-preview": live ? "live" : "last",
        },
        picture
          ? h(
              SurfaceButton,
              {
                className: styles.picture,
                onClick: () => open(),
                "aria-label": `Open ${name}’s desktop`,
                style: { aspectRatio: `${still.width} / ${still.height}` },
              },
              h("img", {
                src: picture,
                alt: `${name}’s screen`,
                draggable: false,
              }),
              live &&
                h(
                  "span",
                  { className: `${styles.expand} text-caption` },
                  "Open",
                ),
            )
          : h("div", {
              className: styles.picture,
              "data-loading": "",
              "aria-hidden": "true",
            }),
        h(
          "div",
          { className: styles.cardRow },
          h(
            "div",
            { className: styles.cardText },
            h("p", { className: "m-0 text-label-sm" }, `${name}’s desktop`),
            h(
              "p",
              { className: "m-0 text-caption text-subtle" },
              live &&
                h("span", {
                  "aria-hidden": "true",
                  className: styles.dot,
                  "data-control": control || undefined,
                }),
              status,
            ),
          ),
          live && !control
            ? h(
                Button,
                {
                  size: "sm",
                  variant: "prominent",
                  onClick: () => open(true),
                  "aria-label": `Take over ${name}’s desktop`,
                },
                "Take over",
              )
            : h(
                Button,
                {
                  size: "sm",
                  onClick: () => open(),
                  "aria-label": `Open ${name}’s desktop`,
                },
                "Open",
              ),
        ),
      ),
      !overlayHost && h(DesktopPopupHost, { owner: popupOwner }),
    );
  }

  // ----- On agent cards -----
  /** A dot beside the agent's name while its desktop is running. */
  function DesktopStatusDot({ agent }) {
    const agents = React.useSyncExternalStore(
      desktopAgents.watch,
      desktopAgents.snapshot,
    );
    const pubkey =
      typeof agent?.pubkey === "string" ? agent.pubkey.toLowerCase() : "";
    const entry = agents.get(pubkey);
    if (!entry?.running) return null;
    const control = controlOf(pubkey, entry.lease);
    const label =
      control === "you"
        ? "You have control of its desktop"
        : control === "other"
          ? "Someone else has control of its desktop"
          : "Its desktop is running";
    return h("span", {
      role: "img",
      "aria-label": label,
      title: label,
      "data-buzz-host-desktop-dot": control ? "control" : "live",
      className: styles.dot,
    });
  }
  /** Whether the "Open desktop" card action applies (the agent has a desktop). */
  const hasDesktop = (agent) =>
    typeof agent?.pubkey === "string" &&
    desktopAgents.snapshot().has(agent.pubkey.toLowerCase());

  // ----- The removed Viewport page's old links -----
  // A hidden page under the old id opens the popup for the link's agent, then
  // goes back. Without the app overlay it draws the popup itself and goes
  // back when it closes.
  function ForwardPage({ navigation: pageNav }) {
    const params =
      pageNav?.target?.kind === "page"
        ? pageNav.target.route?.params
        : undefined;
    const route = React.useMemo(() => parseViewportRoute(params), [params]);
    const owner = usePopupOwner();
    const popup = React.useSyncExternalStore(
      popupStore.subscribe,
      popupStore.snapshot,
    );
    const opened = React.useRef(false);
    const back = React.useCallback(() => {
      try {
        ctx.navigation?.back?.();
      } catch {}
    }, []);
    React.useEffect(() => {
      // Back/Forward onto this visit: nothing to forward again.
      if (pageNav?.traversal === true || !route?.pubkey) {
        back();
        return;
      }
      openDesktop(route.pubkey, {
        take: route.take,
        owner: overlayHost ? undefined : owner,
      });
      opened.current = true;
      if (overlayHost) back();
    }, [pageNav?.entryId]);
    React.useEffect(() => {
      if (opened.current && !overlayHost && !popup) back();
    }, [popup, back]);
    return h(
      "div",
      {
        style: {
          display: "grid",
          placeItems: "center",
          height: "100%",
          padding: "var(--space-4)",
        },
      },
      h(
        "span",
        { className: "text-body-sm text-secondary" },
        route?.pubkey
          ? "Opening the agent’s desktop…"
          : "Desktops now open from the agent’s card or chat.",
      ),
      !overlayHost && h(DesktopPopupHost, { owner }),
    );
  }

  return {
    DesktopStatusDot,
    ForwardPage,
    hasDesktop,
    subscribeDesktopAgents: desktopAgents.subscribe,
    desktopViewer,
    openDesktop,
    closeDesktop,
    DesktopSettings,
    DesktopPreview,
    DesktopPopupHost,
    /** Call once the app mounts `DesktopPopupHost` as an overlay. */
    setOverlayHost() {
      overlayHost = true;
    },
  };
}
