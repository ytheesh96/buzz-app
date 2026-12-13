// Pasting the owner's clipboard into a taken-over agent desktop.
import { afterEach, test, vi } from "vitest";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import {
  MAX_PASTE_BYTES,
  attachPaste,
  isPasteKey,
  pastePayload,
} from "./paste.js";

const XK_Control_L = 0xffe3;
const XK_Super_L = 0xffeb;
const XK_v = 0x76;

afterEach(() => vi.useRealTimers());

/** A screen with noVNC's focusable canvas inside, and a fake RFB that records what it sends. */
function setup({ held = ["ControlLeft"], mine = true } = {}) {
  const dom = new JSDOM("<!doctype html><div id=screen></div>");
  const doc = dom.window.document;
  const screen = doc.getElementById("screen");
  const canvas = doc.createElement("canvas");
  canvas.tabIndex = -1;
  screen.appendChild(canvas);
  const canvasKeys = [];
  canvas.addEventListener("keydown", (e) => canvasKeys.push(e.key));
  const keysyms = { ControlLeft: XK_Control_L, MetaLeft: XK_Super_L };
  const sent = [];
  const rfb = {
    _keyboard: {
      _keyDownList: Object.fromEntries(held.map((c) => [c, keysyms[c]])),
    },
    clipboardPasteFrom: (text) => sent.push(["cut", text]),
    sendKey: (keysym, _code, down) => {
      if (down === undefined) {
        sent.push(["key", keysym, true], ["key", keysym, false]);
      } else sent.push(["key", keysym, down]);
    },
    focus: () => canvas.focus(),
  };
  const state = { mine, rfb };
  const errors = [];
  const dispose = attachPaste({
    screen,
    rfb: () => state.rfb,
    mine: () => state.mine,
    onError: (e) => errors.push(e),
  });
  const sink = screen.querySelector("[data-buzz-host-desktop-paste]");
  const keydown = (init) => {
    canvas.focus();
    canvas.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key: "v",
        code: "KeyV",
        ...init,
      }),
    );
  };
  const paste = (text) => {
    const e = new dom.window.Event("paste", {
      bubbles: true,
      cancelable: true,
    });
    e.clipboardData = { getData: (t) => (t === "text/plain" ? text : "") };
    doc.activeElement.dispatchEvent(e);
    return e;
  };
  return {
    doc,
    canvas,
    sink,
    sent,
    errors,
    state,
    keydown,
    paste,
    canvasKeys,
    dispose,
  };
}

test("the paste shortcut: Ctrl+V or Cmd+V, with or without Shift", () => {
  const k = (init) => isPasteKey({ key: "v", code: "KeyV", ...init });
  assert.equal(k({ ctrlKey: true }), true);
  assert.equal(k({ metaKey: true }), true);
  assert.equal(k({ ctrlKey: true, shiftKey: true, key: "V" }), true);
  assert.equal(k({ ctrlKey: true, key: "м" }), true); // Cyrillic layout, V key
  assert.equal(k({}), false);
  assert.equal(k({ ctrlKey: true, metaKey: true }), false);
  assert.equal(k({ ctrlKey: true, altKey: true }), false);
  assert.equal(k({ ctrlKey: true, repeat: true }), false);
  assert.equal(k({ ctrlKey: true, key: "c", code: "KeyC" }), false);
  assert.equal(k({ ctrlKey: true, key: "c", code: "KeyV" }), false); // Dvorak: that key is C
});

test("text only, capped at 64 KB of UTF-8", () => {
  assert.deepEqual(pastePayload("hi"), { text: "hi" });
  assert.deepEqual(pastePayload(""), { text: "" });
  assert.deepEqual(pastePayload(null), { text: "" });
  assert.deepEqual(pastePayload("a".repeat(MAX_PASTE_BYTES)), {
    text: "a".repeat(MAX_PASTE_BYTES),
  });
  const big = pastePayload("é".repeat(MAX_PASTE_BYTES / 2 + 1));
  assert.equal(big.text, "");
  assert.match(big.error, /too large/);
});

test("holding the desktop, Ctrl+V sends the clipboard text, then the V", () => {
  const t = setup();
  t.keydown({ ctrlKey: true });
  assert.deepEqual(t.canvasKeys, [], "noVNC never sees the V");
  assert.equal(t.doc.activeElement, t.sink, "the webview pastes into the sink");
  const e = t.paste("p@ss wörd");
  assert.equal(e.defaultPrevented, true);
  assert.equal(t.sink.value, "");
  assert.deepEqual(t.sent, [
    ["cut", "p@ss wörd"],
    ["key", XK_v, true],
    ["key", XK_v, false],
  ]);
  assert.equal(t.doc.activeElement, t.canvas, "keys go back to the desktop");
});

test("Ctrl+V without a Ctrl down remotely sends its own Ctrl", () => {
  const t = setup({ held: [] });
  t.keydown({ ctrlKey: true });
  t.paste("x");
  assert.deepEqual(t.sent, [
    ["cut", "x"],
    ["key", XK_Control_L, true],
    ["key", XK_v, true],
    ["key", XK_v, false],
    ["key", XK_Control_L, false],
  ]);
});

test("Cmd+V releases the remote Super key and pastes with Ctrl+V", () => {
  const t = setup({ held: ["MetaLeft"] });
  t.keydown({ metaKey: true });
  t.paste("x");
  assert.deepEqual(t.sent, [
    ["cut", "x"],
    ["key", XK_Super_L, false],
    ["key", XK_Control_L, true],
    ["key", XK_v, true],
    ["key", XK_v, false],
    ["key", XK_Control_L, false],
  ]);
});

test("watching only: the shortcut goes to noVNC (view-only) and nothing is sent", () => {
  const t = setup({ mine: false });
  t.keydown({ ctrlKey: true });
  assert.deepEqual(t.canvasKeys, ["v"]);
  assert.notEqual(t.doc.activeElement, t.sink);
  assert.deepEqual(t.sent, []);
});

test("control lost before the paste arrives: nothing is sent", () => {
  const t = setup();
  t.keydown({ ctrlKey: true });
  t.state.mine = false;
  t.paste("secret");
  assert.deepEqual(t.sent, []);
});

test("too large: an error, and neither the text nor the keys", () => {
  const t = setup();
  t.keydown({ ctrlKey: true });
  t.paste("a".repeat(MAX_PASTE_BYTES + 1));
  assert.deepEqual(t.sent, []);
  assert.equal(t.errors.length, 1);
});

test("an empty or non-text clipboard still sends the keys", () => {
  const t = setup();
  t.keydown({ ctrlKey: true });
  t.paste("");
  assert.deepEqual(t.sent, [
    ["key", XK_v, true],
    ["key", XK_v, false],
  ]);
});

test("no paste from the webview: the keys still go after a moment", () => {
  vi.useFakeTimers();
  const t = setup();
  t.keydown({ ctrlKey: true });
  assert.deepEqual(t.sent, []);
  vi.advanceTimersByTime(500);
  assert.deepEqual(t.sent, [
    ["key", XK_v, true],
    ["key", XK_v, false],
  ]);
  t.paste("late");
  assert.equal(t.sent.length, 2, "a late paste is ignored");
});

test("dispose removes the sink and the shortcut goes back to noVNC", () => {
  const t = setup();
  t.dispose();
  assert.equal(t.sink.isConnected, false);
  t.keydown({ ctrlKey: true });
  assert.deepEqual(t.canvasKeys, ["v"]);
});
