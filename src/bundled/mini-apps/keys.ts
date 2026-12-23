/** Linux's key numbers by `KeyboardEvent.code`, and what the box's one keyboard
 * layout (US) types with them. */
export const KEYS = new Map<string, number>();
const TYPED = new Map<string, string>();

const letters = (row: string) => [...row].map((key) => `Key${key}`);
const add = (first: number, codes: readonly string[]) => {
  for (const [at, code] of codes.entries()) KEYS.set(code, first + at);
};
const digits = [..."1234567890"].map((key) => `Digit${key}`);
add(1, ["Escape", ...digits, "Minus", "Equal", "Backspace", "Tab"]);
add(16, [...letters("QWERTYUIOP"), "BracketLeft", "BracketRight", "Enter"]);
add(29, ["ControlLeft", ...letters("ASDFGHJKL"), "Semicolon", "Quote"]);
add(41, ["Backquote", "ShiftLeft", "Backslash", ...letters("ZXCVBNM")]);
add(51, ["Comma", "Period", "Slash", "ShiftRight", "NumpadMultiply"]);
add(56, ["AltLeft", "Space", "CapsLock"]);
add(
  59,
  [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((key) => `F${key}`),
);
add(96, ["NumpadEnter"]);
add(102, ["Home", "ArrowUp", "PageUp", "ArrowLeft", "ArrowRight", "End"]);
add(108, ["ArrowDown", "PageDown", "Insert", "Delete"]);

const types = (codes: readonly string[], plain: string, shifted: string) => {
  for (const [at, code] of codes.entries())
    TYPED.set(code, `${plain[at]}${shifted[at]}`);
};
const abc = "abcdefghijklmnopqrstuvwxyz";
types(digits, "1234567890", "!@#$%^&*()");
types(letters(abc.toUpperCase()), abc, abc.toUpperCase());
types(["Minus", "Equal", "BracketLeft", "BracketRight"], "-=[]", "_+{}");
types(["Semicolon", "Quote", "Backquote", "Backslash"], ";'`\\", ':"~|');
types(["Comma", "Period", "Slash", "Space"], ",./ ", "<>? ");

/** What the box would type for this key, or nothing for other keys. */
export function typedByBox(event: KeyboardEvent) {
  const caps = event.getModifierState("CapsLock") && /^Key/.test(event.code);
  return TYPED.get(event.code)?.[event.shiftKey !== caps ? 1 : 0];
}

/** With Ctrl, only these are the app's. The rest stay Buzz's shortcuts. */
export const EDITING = new Set([
  ...["KeyA", "KeyC", "KeyX", "KeyV", "KeyZ", "KeyY", "Home", "End"],
  ...["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Backspace", "Delete"],
]);
