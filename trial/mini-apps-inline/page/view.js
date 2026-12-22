// An app's picture in one of Buzz's pages, and the reader's hands on it.
// Everything here is Buzz's own code; the app's page runs in the box.
"use strict";
const say = (word, rest = "") =>
  webkit.messageHandlers.bench.postMessage(rest === "" ? word : `${word}\t${rest}`);
const log = (value) => say("log", typeof value === "string" ? value : JSON.stringify(value));

// wp_cursor_shape_device_v1, in its order from 1.
const CURSORS = "default context-menu help pointer progress wait cell crosshair text vertical-text alias copy move no-drop not-allowed grab grabbing e-resize n-resize ne-resize nw-resize s-resize se-resize sw-resize w-resize ew-resize ns-resize nesw-resize nwse-resize col-resize row-resize all-scroll zoom-in zoom-out".split(" ");

// Linux's key numbers, and what the box's one keyboard layout types with them.
const KEYS = new Map();
const add = (first, codes) => codes.forEach((code, at) => KEYS.set(code, first + at));
add(1, ["Escape", ..."1234567890".split("").map((n) => `Digit${n}`), "Minus", "Equal", "Backspace", "Tab"]);
add(16, [..."QWERTYUIOP".split("").map((k) => `Key${k}`), "BracketLeft", "BracketRight", "Enter", "ControlLeft"]);
add(30, [..."ASDFGHJKL".split("").map((k) => `Key${k}`), "Semicolon", "Quote", "Backquote", "ShiftLeft", "Backslash"]);
add(44, [..."ZXCVBNM".split("").map((k) => `Key${k}`), "Comma", "Period", "Slash", "ShiftRight", "NumpadMultiply", "AltLeft", "Space", "CapsLock"]);
add(59, ["F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10"]);
add(102, ["Home", "ArrowUp", "PageUp", "ArrowLeft", "ArrowRight", "End", "ArrowDown", "PageDown", "Insert", "Delete"]);
const TYPED = new Map();
const typed = (codes, plain, shifted) => codes.forEach((code, at) => TYPED.set(code, plain[at] + shifted[at]));
typed([..."1234567890"].map((n) => `Digit${n}`), "1234567890", "!@#$%^&*()");
typed([..."abcdefghijklmnopqrstuvwxyz"].map((k) => `Key${k.toUpperCase()}`), "abcdefghijklmnopqrstuvwxyz", "ABCDEFGHIJKLMNOPQRSTUVWXYZ");
typed(["Minus", "Equal", "BracketLeft", "BracketRight", "Semicolon", "Quote", "Backquote", "Backslash", "Comma", "Period", "Slash", "Space"], "-=[];'`\\,./ ", "_+{}:\"~|<>? ");
// With Ctrl, only these are the app's. The rest stay Buzz's shortcuts.
const EDITING = new Set(["KeyA", "KeyC", "KeyX", "KeyV", "KeyZ", "KeyY", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "Backspace", "Delete"]);

class AppView {
  constructor(place, { transport = "shared", scale } = {}) {
    this.place = place;
    this.transport = self.buzzFrameCopy ? transport : "fetch";
    this.scale = scale ?? Math.min(3, Math.ceil(devicePixelRatio));
    this.canvas = document.createElement("canvas");
    this.canvas.setAttribute("aria-hidden", "true");
    // Takes keys and input methods. It sits at the app's caret, unseen.
    this.keys = document.createElement("textarea");
    this.keys.setAttribute("aria-label", "Mini app. Shift Escape leaves it.");
    this.keys.rows = 1;
    Object.assign(this.keys.style, { position: "absolute", left: 0, top: 0, width: "2px", height: "16px", padding: 0, border: 0, opacity: 0, resize: "none", pointerEvents: "none" });
    place.style.position = "relative";
    place.append(this.canvas, this.keys);
    this.context = this.canvas.getContext("2d", { alpha: false });
    this.sides = 0;
    this.frames = 0;
    this.cost = 0;
    this.asked = 0;
    this.visible = true;
    this.shown = false;
    this.onframe = undefined;
    this.pointer();
    this.keyboard();
    // Out of sight, the app is told so and draws nothing.
    new IntersectionObserver(([seen]) => {
      this.visible = seen.isIntersecting;
      this.look();
    }, { rootMargin: "100px" }).observe(place);
    document.addEventListener("visibilitychange", () => this.look());
  }

  order(line) {
    if (this.live) say("order", line);
  }

  run(html, w, h) {
    this.size = { w, h };
    this.fit();
    this.live = true;
    this.shown = true;
    this.waiting = false;
    this.sides = 0;
    const style = getComputedStyle(document.documentElement);
    const look = ["--color-background-primary", "--color-background-secondary", "--color-text-primary", "--color-text-secondary", "--color-border-primary", "--color-border-secondary", "--color-ring-primary", "--font-sans"]
      .map((name) => `${name}: ${style.getPropertyValue(name)};`).join(" ");
    this.number = (this.number ?? 0) + 1;
    say("run", JSON.stringify({ run: this.number, html, size: { w, h, scale: this.scale }, dark: false, look }));
  }

  fit() {
    const { w, h } = this.size;
    Object.assign(this.canvas.style, { width: `${w}px`, height: `${h}px`, display: "block" });
  }

  resize(w, h) {
    if (this.size.w === w && this.size.h === h) return;
    this.size = { w, h };
    this.fit();
    this.order(`size ${w} ${h} ${this.scale}`);
  }

  /** At most four times a second, so an app can't make the list jump about. */
  grow(height) {
    if (this.fixed) return;
    this.wanted = height;
    this.growing ??= setTimeout(() => {
      this.growing = undefined;
      if (this.live) this.resize(this.size.w, Math.min(640, Math.max(160, this.wanted)));
    }, this.grown ? 250 : 0);
    this.grown = true;
  }

  look() {
    const shown = this.visible && document.visibilityState === "visible" && !this.away;
    if (shown === this.shown || !this.live) return;
    this.shown = shown;
    this.order(shown ? "show" : "hide");
    if (shown && !this.waiting) this.go();
  }

  /** Asks for the next picture: at most one a screen refresh, and never so
   * often that painting takes more than a third of this page's time. */
  go() {
    if (!this.live || !this.shown || this.waiting) return;
    const wait = Math.max(15, this.cost * 3) - (performance.now() - this.asked);
    if (wait > 1) {
      this.later ??= setTimeout(() => {
        this.later = undefined;
        this.go();
      }, wait);
      return;
    }
    this.waiting = true;
    this.asked = performance.now();
    this.order("go");
  }

  async frame({ w, h, x, y, dw, dh }) {
    this.waiting = false;
    const began = performance.now();
    if (this.canvas.width !== w || this.canvas.height !== h || this.whole) {
      if (this.canvas.width !== w || this.canvas.height !== h) {
        this.canvas.width = w;
        this.canvas.height = h;
      }
      [x, y, dw, dh] = [0, 0, w, h];
      this.whole = false;
    }
    let image;
    if (this.transport === "shared") {
      if (this.image?.width !== dw || this.image.height !== dh) this.image = new ImageData(dw, dh);
      image = this.image;
      if (!buzzFrameCopy(image.data.buffer, w, x, y, dw, dh)) return;
    } else {
      const answer = await fetch(`bench://localhost/frame/${w}/${x}/${y}/${dw}/${dh}`);
      image = new ImageData(new Uint8ClampedArray(await answer.arrayBuffer()), dw, dh);
    }
    this.context.putImageData(image, x, y);
    const took = performance.now() - began;
    this.cost = this.cost * 0.8 + took * 0.2;
    this.frames++;
    this.onframe?.({ image, x, y, w: dw, h: dh, took });
    this.go();
  }

  hear(event) {
    switch (event.kind) {
      case "started": this.waiting = false; this.go(); break; // Not for the app before.
      case "frame": void this.frame(event); break;
      case "cursor": if (this.verbose) log(`cursor ${CURSORS[event.shape - 1]}`); this.canvas.style.cursor = CURSORS[event.shape - 1] ?? "default"; break;
      case "reach": this.sides = event.sides; break;
      case "height": this.grow(event.height); break;
      case "caret": Object.assign(this.keys.style, { left: `${Math.min(event.x, this.size.w)}px`, top: `${Math.min(event.y, this.size.h)}px` }); break;
      case "copied": if (this.verbose) log(`copied ${event.text}`); say("clipboard", event.text); break;
      case "out": this.leave(event.forward); break;
      case "away": this.away = true; this.canvas.style.opacity = 0.25; this.keys.blur(); break;
      case "here": this.away = false; this.canvas.style.opacity = ""; this.whole = true; this.live = true; this.shown = true;
        if (this.size?.w) this.order(`size ${this.size.w} ${this.size.h} ${this.scale}`);
        // The picture as the other window left it, then a new one at this size.
        if (event.w) void this.frame({ w: event.w, h: event.h, x: 0, y: 0, dw: event.w, dh: event.h });
        this.waiting = false;
        this.go();
        break;
      // The app before may still report its end.
      case "ended": if (event.run !== undefined && event.run !== this.number) break; this.live = false; this.waiting = false; break;
    }
  }

  // Pointer and wheel.

  at(event) {
    const box = this.canvas.getBoundingClientRect();
    return `${(event.clientX - box.left).toFixed(1)} ${(event.clientY - box.top).toFixed(1)}`;
  }

  pointer() {
    const { canvas } = this;
    canvas.addEventListener("pointermove", (event) => this.order(`move ${this.at(event)}`));
    canvas.addEventListener("pointerleave", () => this.order("out"));
    const BUTTONS = [0x110, 0x112, 0x111];
    canvas.addEventListener("pointerdown", (event) => {
      if (!this.live) return;
      event.preventDefault();
      canvas.setPointerCapture(event.pointerId);
      this.clicked = true;
      this.keys.focus({ preventScroll: true });
      this.clicked = false;
      this.order(`move ${this.at(event)}`);
      this.order(`button ${BUTTONS[event.button] ?? 0} 1`);
    });
    canvas.addEventListener("mousedown", (event) => event.preventDefault());
    canvas.addEventListener("pointerup", (event) => this.order(`button ${BUTTONS[event.button] ?? 0} 0`));
    canvas.addEventListener("contextmenu", (event) => event.preventDefault());
    canvas.addEventListener("wheel", (event) => {
      // The app gets the wheel if what is under the pointer can go that way,
      // unless the list is already on the move.
      const vertical = Math.abs(event.deltaY) >= Math.abs(event.deltaX);
      const side = vertical ? (event.deltaY < 0 ? 1 : 2) : event.deltaX < 0 ? 4 : 8;
      const now = performance.now();
      const moving = now - (AppView.listMoved ?? -1e9) < 250;
      if (!this.live || moving || !(this.sides & side)) {
        AppView.listMoved = now;
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      this.order(`wheel ${(event.deltaX * WHEEL).toFixed(2)} ${(event.deltaY * WHEEL).toFixed(2)}`);
    }, { passive: false });
  }

  // Keys.

  keyboard() {
    const { keys } = this;
    const down = new Set();
    keys.addEventListener("focus", (event) => {
      this.place.classList.add("focused");
      // By Tab it starts at that end of the app. Otherwise, as when the reader
      // comes back to Buzz's window, it goes on where it was.
      const tab = performance.now() - (AppView.tabbed?.at ?? -1e9) < 100;
      this.order(!tab ? "focus" : AppView.tabbed.back ? "focus last" : "focus first");
    });
    keys.addEventListener("blur", () => {
      this.place.classList.remove("focused");
      for (const code of down) this.order(`key ${code} 0 0`);
      down.clear();
      this.order("blur");
    });
    const send = (event, on) => {
      const code = KEYS.get(event.code);
      if (!code) return;
      const mods = (event.shiftKey ? 1 : 0) | (event.getModifierState("CapsLock") ? 2 : 0) | (event.ctrlKey ? 4 : 0) | (event.altKey ? 8 : 0);
      on ? down.add(code) : down.delete(code);
      this.order(`key ${code} ${on} ${mods}`);
    };
    keys.addEventListener("keydown", (event) => {
      if (!this.live || event.isComposing || event.key === "Process" || event.key === "Dead") return;
      if (event.key === "Escape" && event.shiftKey) return this.leave(true);
      if (event.metaKey || (event.ctrlKey && !EDITING.has(event.code))) return;
      if (event.ctrlKey && event.code === "KeyV") return; // As the paste event.
      event.preventDefault();
      event.stopPropagation();
      if (event.ctrlKey && (event.code === "KeyC" || event.code === "KeyX")) this.order("copy");
      const own = TYPED.get(event.code)?.[event.shiftKey !== (event.getModifierState("CapsLock") && /^Key/.test(event.code)) ? 1 : 0];
      if (!event.ctrlKey && !event.altKey && [...event.key].length === 1 && event.key !== own) this.write(event.key);
      else send(event, 1);
    });
    keys.addEventListener("keyup", (event) => { if (down.has(KEYS.get(event.code))) send(event, 0); });
    keys.addEventListener("input", (event) => { if (!event.isComposing) this.write(keys.value); });
    keys.addEventListener("compositionend", () => this.write(keys.value));
    keys.addEventListener("paste", (event) => {
      event.preventDefault();
      this.order(`paste ${JSON.stringify(event.clipboardData.getData("text/plain").slice(0, 65536))}`);
      this.order("key 47 1 4");
      this.order("key 47 0 0");
    });
  }

  write(text) {
    this.keys.value = "";
    if (text) this.order(`text ${JSON.stringify(text)}`);
  }

  /** To what follows the app in Buzz, or comes before it. */
  leave(forward) {
    if (this.verbose) log(`left ${forward ? "forward" : "back"}`);
    const all = [...document.querySelectorAll("button, input, textarea, a[href], [tabindex='0']")].filter((node) => !node.disabled);
    const next = all[all.indexOf(this.keys) + (forward ? 1 : -1)];
    next ? next.focus() : this.keys.blur();
  }
}
addEventListener("keydown", (event) => {
  if (event.key === "Tab") AppView.tabbed = { at: performance.now(), back: event.shiftKey };
}, true);
/** From CSS pixels to what makes WebKit in the box scroll as far. */
let WHEEL = 0.25;
