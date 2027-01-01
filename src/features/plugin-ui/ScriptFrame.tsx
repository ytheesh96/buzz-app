import { type CSSProperties, useEffect, useRef } from "react";
import {
  bool,
  pluginProps,
  str,
  validator,
  valueFn,
} from "../../shared/design-system/plugin-props";
import type { PluginScriptFrameProps } from "./contract";

/** The page `src-tauri/src/script_frame.rs` serves, with its own policy. */
export const SCRIPT_FRAME_URL = "buzz-frame://localhost/script";
const START_TIMEOUT_MS = 10_000;
/** The page reports while it loads, so one that has loaded gets no longer. */
const REPORT_TIMEOUT_MS = 1_000;

const fill: CSSProperties = { display: "block", width: "100%", height: "100%" };

/** Each frame's window, and what its status messages do. A closed frame stays
 * here: messages it had already sent still arrive, and do nothing. */
const frames = new WeakMap<object, (status: unknown) => void>();

/** A frame's script can post to the app's window like any embed. It has a port
 * for that, so no other listener on the page gets to see those messages. */
function receive(event: MessageEvent) {
  const status = event.source && frames.get(event.source);
  // WebKit names no source once the frame is gone, only its opaque origin.
  const gone = !event.source && event.origin === "null";
  if (!status && !gone) return;
  event.stopImmediatePropagation();
  status?.((event.data as { scriptFrame?: unknown } | null)?.scriptFrame);
}
// From startup, so it comes before any listener a plugin adds.
if (typeof window !== "undefined")
  window.addEventListener("message", receive, true);

/** The native page's address; tests serve the same page elsewhere. */
type Props = PluginScriptFrameProps & { url?: string };

export function ScriptFrame({
  title,
  code,
  interactive,
  onConnect,
  onFailure,
  url = SCRIPT_FRAME_URL,
}: Props) {
  const place = useRef<HTMLDivElement>(null);
  const latest = useRef({ title, onConnect, onFailure });
  useEffect(() => {
    latest.current = { title, onConnect, onFailure };
    const frame = place.current?.querySelector("iframe");
    if (frame) frame.title = title;
  });
  const inert = !interactive;
  // Another script is another frame: nothing of the last one stays. So is a
  // change of input: a script keeps what a press allowed it, even when inert.
  useEffect(() => {
    const parent = place.current;
    if (!parent) return;
    // Its script can add entries to the page's history. Without this API Buzz
    // can't step past them, and closing the view around the frame would fail.
    if (!("navigation" in window)) {
      latest.current.onFailure?.("unavailable");
      return;
    }
    const frame = document.createElement("iframe");
    frame.setAttribute("sandbox", "allow-scripts");
    frame.referrerPolicy = "no-referrer";
    frame.title = latest.current.title;
    frame.inert = inert;
    Object.assign(frame.style, fill, { border: "0" });
    const { port1, port2 } = new MessageChannel();
    let state: "loading" | "sent" | "started" | "closed" = "loading";
    let disconnect: unknown;
    let loaded = false;
    const close = () => {
      if (state === "closed") return;
      state = "closed";
      clearTimeout(timer);
      frame.remove();
      try {
        if (typeof disconnect === "function") disconnect();
      } finally {
        port1.close();
      }
    };
    const fail = (reason: "unavailable" | "script" | "left") => {
      if (state === "closed") return;
      try {
        close();
      } finally {
        latest.current.onFailure?.(reason);
      }
    };
    const timer = setTimeout(() => fail("unavailable"), START_TIMEOUT_MS);
    // The page loads once. A second load means the frame left it,
    // or tried to: WebKit also reports some refused navigations as loads.
    frame.addEventListener("load", () => {
      if (loaded) {
        fail("left");
        return;
      }
      loaded = true;
      setTimeout(() => {
        if (state === "loading") fail("unavailable");
      }, REPORT_TIMEOUT_MS);
    });
    frame.src = url;
    parent.append(frame);
    const source = frame.contentWindow as Window;
    frames.set(source, (status) => {
      if (status === "ready" && state === "loading") {
        state = "sent";
        // The frame's origin is opaque, so no target origin can name it.
        source.postMessage({ code }, "*", [port2]);
      } else if (status === "started" && state === "sent") {
        state = "started";
        clearTimeout(timer);
        disconnect = latest.current.onConnect(port1);
      } else if (status === "failed" && state === "sent") fail("script");
    });
    return close;
  }, [code, url, inert]);
  return <div ref={place} style={fill} />;
}

export const plugin = pluginProps<Props>()({
  title: str.or(""),
  code: str.or(""),
  interactive: bool,
  // Not `valueFn`: the host calls what this returns.
  onConnect: validator<PluginScriptFrameProps["onConnect"]>((value) =>
    typeof value === "function"
      ? (value as PluginScriptFrameProps["onConnect"])
      : undefined,
  ).or(() => undefined),
  onFailure: valueFn,
});
