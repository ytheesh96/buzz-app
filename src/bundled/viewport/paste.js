// Paste the owner's clipboard into an agent desktop they have taken over.
//
// noVNC turns Ctrl+V into a bare key event, so the agent's desktop pasted its
// own (empty) clipboard. While the owner holds the desktop, the paste shortcut
// is diverted to a hidden textarea instead: the webview's own paste lands
// there and hands over the text, with no clipboard permission involved. The
// text goes to Xvnc as RFB cut text (it then owns CLIPBOARD and PRIMARY on the
// agent's display), and the shortcut follows as Ctrl+V.
//
// Only plain text, only while the owner holds the desktop, and never the other
// way: Xvnc runs with -SendCutText=0, and this module never reads the agent's
// clipboard. buzz-host's bridge drops cut text from a viewer without the lease.

/** The largest paste sent, in UTF-8 bytes. */
export const MAX_PASTE_BYTES = 64 * 1024;

/** How long to wait for the webview's paste before sending the keys without it. */
const PASTE_WAIT_MS = 400;

const XK_Control_L = 0xffe3;
const XK_v = 0x0076;

/** Whether a keydown is the local paste shortcut: Ctrl+V or Cmd+V (Shift allowed). */
export function isPasteKey(e) {
  if (e.altKey || e.repeat || e.ctrlKey === e.metaKey) return false;
  if (e.key === "v" || e.key === "V") return true;
  // Non-Latin layouts: the V key position still means paste.
  return e.code === "KeyV" && !/^[a-z]$/i.test(e.key ?? "");
}

/** The text to send, or an error for a paste that is too large. */
export function pastePayload(text) {
  if (typeof text !== "string" || !text) return { text: "" };
  if (new TextEncoder().encode(text).length > MAX_PASTE_BYTES)
    return {
      text: "",
      error: `That clipboard text is too large to paste into the desktop (limit ${MAX_PASTE_BYTES / 1024} KB).`,
    };
  return { text };
}

/** Send the paste shortcut to the desktop as Ctrl+V. Cmd+V becomes Ctrl+V,
 *  and the held Super key is released first so the agent's apps see a paste. */
export function sendPasteKeys(rfb, { meta }) {
  const down = rfb._keyboard?._keyDownList ?? {};
  if (meta) {
    for (const code of ["MetaLeft", "MetaRight"]) {
      if (!(code in down)) continue;
      rfb.sendKey(down[code], code, false);
      delete down[code];
    }
  }
  const ctrlHeld = !meta && ("ControlLeft" in down || "ControlRight" in down);
  if (!ctrlHeld) rfb.sendKey(XK_Control_L, "ControlLeft", true);
  rfb.sendKey(XK_v, "KeyV");
  if (!ctrlHeld) rfb.sendKey(XK_Control_L, "ControlLeft", false);
}

/**
 * Wire clipboard paste into a desktop viewer.
 * @param opts.screen   the element noVNC renders into
 * @param opts.rfb      () => the connected noVNC RFB, or null
 * @param opts.mine     () => whether this viewer holds the desktop
 * @param opts.onError  (message) => void
 * @returns dispose
 */
export function attachPaste({ screen, rfb, mine, onError }) {
  const doc = screen.ownerDocument ?? document;
  const sink = doc.createElement("textarea");
  sink.setAttribute("aria-hidden", "true");
  sink.setAttribute("data-buzz-host-desktop-paste", "");
  sink.tabIndex = -1;
  sink.style.cssText =
    "position:fixed;left:0;top:0;width:1px;height:1px;opacity:0;pointer-events:none;border:0;padding:0;resize:none";
  screen.appendChild(sink);

  let pending = null;
  let timer = null;

  const finish = (text) => {
    const p = pending;
    if (!p) return;
    pending = null;
    clearTimeout(timer);
    sink.value = "";
    const r = rfb();
    if (!r || !mine()) return;
    r.focus({ preventScroll: true });
    const { text: t, error } = pastePayload(text);
    if (error) return onError(error);
    if (t) r.clipboardPasteFrom(t);
    sendPasteKeys(r, p);
  };

  const onKeyDown = (e) => {
    if (!mine() || !rfb() || !isPasteKey(e)) return;
    // Keep noVNC (on the canvas below) from sending this V. No preventDefault:
    // the webview's paste is what reads the clipboard, into the sink.
    e.stopPropagation();
    if (pending) finish(null);
    pending = { meta: e.metaKey };
    sink.value = "";
    sink.focus({ preventScroll: true });
    timer = setTimeout(() => finish(null), PASTE_WAIT_MS);
  };
  const onPaste = (e) => {
    e.preventDefault();
    e.stopPropagation();
    finish(e.clipboardData?.getData("text/plain") ?? null);
  };
  // A key released before the paste arrived: the webview isn't pasting. noVNC
  // didn't see that release, so pass it on, or the key stays down remotely.
  const onSinkKeyUp = (e) => {
    finish(null);
    const r = rfb();
    const down = r?._keyboard?._keyDownList;
    if (!down || !(e.code in down)) return;
    r.sendKey(down[e.code], e.code, false);
    delete down[e.code];
  };

  screen.addEventListener("keydown", onKeyDown, true);
  sink.addEventListener("paste", onPaste);
  sink.addEventListener("keyup", onSinkKeyUp);
  return () => {
    clearTimeout(timer);
    pending = null;
    screen.removeEventListener("keydown", onKeyDown, true);
    sink.removeEventListener("paste", onPaste);
    sink.removeEventListener("keyup", onSinkKeyUp);
    sink.remove();
  };
}
