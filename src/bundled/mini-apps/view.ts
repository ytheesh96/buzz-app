import { EDITING, KEYS, typedByBox } from "./keys";
import { copyOut, type AppEvent } from "./native";
import { listOf, sight } from "./sight";
import { noteClipboardWrite } from "../../shared/clipboard";

/** `wp_cursor_shape_device_v1`, in its order from 1. */
const CURSORS =
  "default context-menu help pointer progress wait cell crosshair text vertical-text alias copy move no-drop not-allowed grab grabbing e-resize n-resize ne-resize nw-resize s-resize se-resize sw-resize w-resize ew-resize ns-resize nesw-resize nwse-resize col-resize row-resize all-scroll zoom-in zoom-out".split(
    " ",
  );
/** Left, middle, right, by Linux's numbers. */
const BUTTONS = [0x110, 0x112, 0x111];
/** From CSS pixels to what makes WebKit in the box scroll as far. */
const WHEEL = 0.25;
/** The longest side of a picture and its most pixels, in device pixels (`SIDE`
 * and `ROOM` in `pictures.rs`). */
const SIDE = 3200;
const PIXELS = SIDE * 2000;
const MOST_TEXT = 64 * 1024;

/** When the list last scrolled by wheel, and the last Tab. */
let listMoved = -1e9;
let tabbed = { at: -1e9, back: false };
if (typeof window !== "undefined")
  window.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Tab")
        tabbed = { at: performance.now(), back: event.shiftKey };
    },
    true,
  );

/** App `id`'s picture in `place`, and the reader's hands on it. All of
 * this is Buzz's; the app's page runs in the box and sees only `send`'s lines. */
export class AppView {
  readonly canvas = document.createElement("canvas");
  /** Takes keys and input methods. It sits at the app's caret, unseen. */
  readonly keys = document.createElement("textarea");
  private readonly context = this.canvas.getContext("2d", { alpha: false });
  private readonly down = new Set<number>();
  private readonly pressed = new Set<number>();
  private readonly gone = new AbortController();
  private readonly sized = new ResizeObserver(() => this.resize());
  private image: ImageData | undefined;
  /** What the app was last told to be, and what before that. */
  private size = { w: 0, h: 0, scale: 0 };
  private before = this.size;
  /** And how the view before this one showed the picture. */
  private first = this.size;
  /** Device pixels per CSS pixel of the picture on the canvas. */
  private drawn = 0;
  /** A picture came at just the size this view gave, so `drawn` is no guess. */
  private sure = false;
  /** Which ways what's under the pointer can scroll. */
  private sides = 0;
  /** A picture was asked for and hasn't come. */
  private waiting = false;
  private asked = 0;
  /** What painting costs this page, in ms. */
  private cost = 0;
  private later = 0;
  /** Large pictures in a row, and whether they come so fast that the app is
   * drawn at one pixel per CSS pixel until it holds still. */
  private streak = 0;
  private moving = false;
  private still = 0;
  private readonly watch: number;
  private shown = true;
  /** The app was told that it has the keyboard. */
  private held = false;

  constructor(
    private readonly id: number,
    private readonly place: HTMLElement,
    private readonly send: (line: string) => void,
    label: string,
    private readonly painted: (height: number) => void = () => {},
    /** Escape is Buzz's here, not the app's: it closes what the app is in. */
    private readonly escapes = false,
  ) {
    this.canvas.setAttribute("aria-hidden", "true");
    this.keys.setAttribute("aria-label", label);
    this.keys.rows = 1;
    this.keys.spellcheck = false;
    place.append(this.canvas, this.keys);
    this.pointer();
    this.keyboard();
    this.sized.observe(place);
    // Out of sight, the app is told so and draws nothing. The message list draws
    // a row out of sight and then moves it in, which neither a scroll event nor
    // WebKit's observer reports dependably. So this looks for itself.
    // Nor does every move to a screen of another density report itself.
    this.watch = window.setInterval(() => {
      this.look();
      if (this.shown) this.resize();
    }, 200);
    this.on(document, "visibilitychange", () => this.look());
    this.on(window, "resize", () => this.resize());
  }

  destroy() {
    if (document.activeElement === this.keys) this.keys.blur();
    this.letGo();
    this.gone.abort();
    clearTimeout(this.later);
    clearTimeout(this.still);
    clearInterval(this.watch);
    this.sized.disconnect();
    this.canvas.remove();
    this.place.style.backgroundColor = "";
    this.keys.remove();
  }

  private on<T extends Event>(
    target: EventTarget,
    kind: string,
    act: (event: T) => void,
    options: AddEventListenerOptions = {},
  ) {
    target.addEventListener(kind, act as EventListener, {
      ...options,
      signal: this.gone.signal,
    });
  }

  /** The app is as large as its place, at the screen's pixel density. */
  private resize() {
    const sharp = Math.min(2, Math.max(1, Math.ceil(devicePixelRatio)));
    const scale = this.moving ? 1 : sharp;
    // The app may still draw as for the denser screen it came from.
    const dense = this.sure ? Math.max(sharp, this.drawn) : 2;
    const most = Math.floor(SIDE / dense);
    const w = Math.min(most, this.place.clientWidth);
    const h = Math.min(
      most,
      Math.floor(PIXELS / dense ** 2 / Math.max(1, w)),
      this.place.clientHeight,
    );
    if (w < 40 || h < 40) return;
    const { size } = this;
    if (size.w === w && size.h === h && size.scale === scale) return;
    this.before = size;
    this.size = { w, h, scale };
    this.send(`size ${w} ${h} ${scale}`);
    this.go();
  }

  /** The reader sees any of its picture. Only then does it draw. */
  seen() {
    return sight(this.place).seen;
  }

  /** The width of its place. */
  across() {
    return this.place.clientWidth;
  }

  /** Another height would push what the reader reads below it. */
  cut() {
    return sight(this.place).cut;
  }

  private look() {
    const shown = this.seen();
    if (shown === this.shown) return;
    this.shown = shown;
    this.send(shown ? "show" : "hide");
    if (!shown) return;
    this.takeKeys();
    this.go();
  }

  /** Asks for the next picture: at most one a screen refresh, and never so
   * often that painting takes more than a third of this page's time. */
  private go() {
    if (!this.shown || this.waiting || this.gone.signal.aborted) return;
    const wait = Math.max(15, this.cost * 3) - (performance.now() - this.asked);
    clearTimeout(this.later);
    if (wait > 1) {
      this.later = window.setTimeout(() => this.go(), wait);
      return;
    }
    this.waiting = true;
    this.asked = performance.now();
    this.send("go");
  }

  private pace(event: { w: number; h: number; dw: number; dh: number }) {
    if (devicePixelRatio <= 1) return;
    const settle = (moving: boolean) => {
      this.streak = 0;
      if (this.moving === moving) return;
      this.moving = moving;
      this.resize();
    };
    // A blinking caret or a small spinner needn't blur the rest.
    if (event.dw * event.dh * 4 < event.w * event.h) return;
    clearTimeout(this.still);
    this.still = window.setTimeout(() => settle(false), 200);
    if (++this.streak > 8) settle(true);
  }

  /** From now on the app is shown here: first the picture as another view of it
   * left it, then new ones. */
  resume(w: number, h: number, scale = 0, sides = 0) {
    this.sides = sides;
    this.shown = this.seen();
    this.send(this.shown ? "show" : "hide");
    this.waiting = false;
    this.sure = false;
    this.before = this.size = { w: 0, h: 0, scale: 0 };
    this.first = scale ? { w: w / scale, h: h / scale, scale } : this.size;
    this.takeKeys();
    this.resize();
    this.go();
    // Only now does this view know how large the picture should look.
    if (w && h) this.paint(w, h, 0, 0, w, h);
  }

  /** Device pixels per CSS pixel of the picture it shows, or 0. */
  density() {
    return this.drawn;
  }

  /** Device pixels per CSS pixel of a picture. It may be from before the last
   * size, or drawn for another view of the app. */
  private scaleOf(w: number, h: number) {
    for (const size of [this.size, this.before, this.first])
      if (size.w * size.scale === w && size.h * size.scale === h)
        return size.scale;
    const { w: across } = this.size;
    if (!across) return devicePixelRatio > 1 ? 2 : 1;
    return Math.min(2, Math.max(1, Math.round(w / across)));
  }

  private paint(
    w: number,
    h: number,
    x: number,
    y: number,
    dw: number,
    dh: number,
  ) {
    const { canvas } = this;
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
      [x, y, dw, dh] = [0, 0, w, h];
      this.drawn = 0;
    }
    const scale = this.scaleOf(w, h);
    if (this.drawn !== scale) {
      this.drawn = scale;
      canvas.style.width = `${w / scale}px`;
      canvas.style.height = `${h / scale}px`;
    }
    if (this.image?.width !== dw || this.image.height !== dh)
      this.image = new ImageData(dw, dh);
    const { buffer } = this.image.data;
    if (!globalThis.buzzFrameCopy?.(this.id, buffer, w, x, y, dw, dh)) return;
    this.context?.putImageData(this.image, x, y);
    // Until the app has drawn itself larger, its own color is around it.
    if (dw === w && dh === h) {
      const [r, g, b] = this.image.data.subarray(4 * w * (h - 1));
      this.place.style.backgroundColor = `rgb(${r}, ${g}, ${b})`;
    }
    this.painted(Number.parseFloat(canvas.style.height));
  }

  /** The picture, while another view of the app is in charge. */
  copy(event: AppEvent & { kind: "frame" }) {
    if (this.shown)
      this.paint(event.w, event.h, event.x, event.y, event.dw, event.dh);
  }

  hear(event: AppEvent) {
    if (event.kind === "frame") {
      this.waiting = false;
      const { w, h, scale } = this.size;
      this.sure ||= w * scale === event.w && h * scale === event.h;
      const began = performance.now();
      this.paint(event.w, event.h, event.x, event.y, event.dw, event.dh);
      this.pace(event);
      this.cost = this.cost * 0.8 + (performance.now() - began) * 0.2;
      this.go();
    } else if (event.kind === "cursor") {
      this.canvas.style.cursor = CURSORS[event.shape - 1] ?? "default";
    } else if (event.kind === "reach") {
      this.sides = event.sides;
    } else if (event.kind === "caret") {
      this.keys.style.left = `${Math.min(event.x, this.size.w - 2)}px`;
      this.keys.style.top = `${Math.min(event.y, this.size.h - 16)}px`;
    } else if (event.kind === "copied") {
      noteClipboardWrite();
      copyOut(event.text);
    } else if (
      event.kind === "out" &&
      // Only an app that has the keyboard can hand it on.
      document.activeElement === this.keys
    ) {
      this.leave(event.forward);
    }
  }

  private at(event: MouseEvent) {
    const box = this.canvas.getBoundingClientRect();
    const x = (event.clientX - box.left).toFixed(1);
    return `move ${x} ${(event.clientY - box.top).toFixed(1)}`;
  }

  private pointer() {
    const { canvas } = this;
    const button = (event: PointerEvent, down: 0 | 1) => {
      const number = BUTTONS[event.button] ?? 0;
      if (down) this.pressed.add(number);
      else this.pressed.delete(number);
      this.send(`button ${number} ${down}`);
    };
    this.on<PointerEvent>(canvas, "pointermove", (event) =>
      this.send(this.at(event)),
    );
    this.on(canvas, "pointerleave", () => this.send("out"));
    this.on<PointerEvent>(canvas, "pointerdown", (event) => {
      event.preventDefault();
      canvas.setPointerCapture(event.pointerId);
      this.keys.focus({ preventScroll: true });
      this.send(this.at(event));
      button(event, 1);
    });
    this.on<PointerEvent>(canvas, "pointerup", (event) => button(event, 0));
    this.on(canvas, "pointercancel", () => {
      this.pressed.clear();
      this.send("out");
    });
    // Buzz's own menus and selection are for the message around it.
    for (const kind of ["mousedown", "contextmenu"])
      this.on(canvas, kind, (event) => {
        event.preventDefault();
        event.stopPropagation();
      });
    this.on<WheelEvent>(
      canvas,
      "wheel",
      (event) => {
        // The app gets the wheel if what is under the pointer can go that way,
        // unless the list is already on the move. Large or in a window it is in
        // none, though a narrow viewer can scroll as a whole.
        const { deltaX: x, deltaY: y } = event;
        const side =
          Math.abs(y) >= Math.abs(x) ? (y < 0 ? 1 : 2) : x < 0 ? 4 : 8;
        const now = performance.now();
        if (
          !(this.sides & side) ||
          (now - listMoved < 250 && !this.escapes && listOf(this.place))
        ) {
          listMoved = now;
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        // The view may have come under a pointer that hasn't moved since, and
        // the box turns the wheel only where it knows the pointer to be.
        this.send(this.at(event));
        const line = event.deltaMode === 0 ? 1 : 40;
        const part = (delta: number) => (delta * line * WHEEL).toFixed(2);
        this.send(`wheel ${part(x)} ${part(y)}`);
      },
      { passive: false },
    );
  }

  private key(event: KeyboardEvent, on: 0 | 1) {
    const code = KEYS.get(event.code);
    if (!code) return;
    const mods =
      (event.shiftKey ? 1 : 0) |
      (event.getModifierState("CapsLock") ? 2 : 0) |
      (event.ctrlKey ? 4 : 0) |
      (event.altKey ? 8 : 0);
    if (on) this.down.add(code);
    else this.down.delete(code);
    this.send(`key ${code} ${on} ${mods}`);
  }

  private keyboard() {
    const { keys } = this;
    this.on(keys, "focus", () => {
      this.held = true;
      // By Tab it starts at that end of the app. Otherwise, as when the reader
      // comes back to Buzz's window, it goes on where it was.
      const tab = performance.now() - tabbed.at < 100;
      this.send(!tab ? "focus" : tabbed.back ? "focus last" : "focus first");
    });
    this.on(keys, "blur", () => this.release());
    this.on<KeyboardEvent>(keys, "keydown", (event) => {
      if (event.isComposing || event.key === "Process" || event.key === "Dead")
        return;
      const { code, ctrlKey: control } = event;
      if (event.metaKey || (control && !EDITING.has(code))) return;
      if (event.key === "Escape" && this.escapes) return;
      event.stopPropagation();
      if (event.key === "Escape" && event.shiftKey) {
        event.preventDefault();
        this.leave(true);
        return;
      }
      // Comes as the paste event.
      if (control && code === "KeyV") return;
      event.preventDefault();
      if (control && (code === "KeyC" || code === "KeyX")) this.send("copy");
      const other =
        [...event.key].length === 1 && event.key !== typedByBox(event);
      if (!control && !event.altKey && other) this.write(event.key);
      else this.key(event, 1);
    });
    this.on<KeyboardEvent>(keys, "keyup", (event) => {
      if (this.down.has(KEYS.get(event.code) ?? 0)) this.key(event, 0);
    });
    this.on<InputEvent>(keys, "input", (event) => {
      if (!event.isComposing) this.write(keys.value);
    });
    this.on(keys, "compositionend", () => this.write(keys.value));
    this.on<ClipboardEvent>(keys, "paste", (event) => {
      event.preventDefault();
      event.stopPropagation();
      const text = event.clipboardData?.getData("text/plain") ?? "";
      this.send(`paste ${JSON.stringify(text.slice(0, MOST_TEXT))}`);
      // Ctrl+V.
      this.send("key 47 1 4");
      this.send("key 47 0 0");
    });
  }

  /** Takes the reader's hands off the app. A view that is taken out of the page
   * never hears of a blur, of the pointer leaving or of a button let go. */
  letGo() {
    this.release();
    for (const button of this.pressed) this.send(`button ${button} 0`);
    this.pressed.clear();
    this.send("out");
  }

  /** Tells the app that it has the keyboard again if only another view of it
   * took that away: the field here kept the focus, so no event says so. Not out
   * of sight, where the view that is seen would take it back, and so on. */
  private takeKeys() {
    if (!this.shown || this.held) return;
    if (document.activeElement !== this.keys || !document.hasFocus()) return;
    this.held = true;
    this.send("focus");
  }

  /** The app no longer has the keyboard, nor any key held down. */
  private release() {
    if (!this.held) return;
    this.held = false;
    for (const code of this.down) this.send(`key ${code} 0 0`);
    this.down.clear();
    this.send("blur");
  }

  private write(text: string) {
    this.keys.value = "";
    if (text) this.send(`text ${JSON.stringify(text)}`);
  }

  /** To what follows the app in Buzz, or comes before it. */
  private leave(forward: boolean) {
    const viewer = this.place.closest("[role='dialog']");
    const all = [
      ...(viewer ?? document).querySelectorAll<HTMLElement>(
        "button, input, textarea, a[href], [tabindex='0']",
      ),
    ].filter((node) => !node.matches(":disabled") && node.offsetParent);
    const next = all[all.indexOf(this.keys) + (forward ? 1 : -1)];
    if (next) next.focus();
    else if (viewer) all.at(forward ? 0 : -1)?.focus();
    else this.keys.blur();
  }
}
