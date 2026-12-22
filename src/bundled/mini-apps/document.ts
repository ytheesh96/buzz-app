import page from "./page.html?raw";

/** The most a mini app's own code may take: the usual message limit. */
export const MAX_BYTES = 64 * 1024;

export const tooLarge = (code: string) =>
  new TextEncoder().encode(code).length > MAX_BYTES;

/** The page's `<title>`, for the message card. Untrusted: show it as text. */
export function pageTitle(code: string) {
  const title = /<title>([^<]{1,200})<\/title>/i.exec(code)?.[1];
  // Control and formatting characters could reorder the words around it.
  const plain = title?.replace(/[\s\p{C}]+/gu, " ").trim();
  return plain ? [...plain].slice(0, 80).join("") : "Mini app";
}

/** MCP Apps variable names, and the Buzz roles that fill them. */
const COLORS = {
  "--color-background-primary": "--surface-panel",
  "--color-background-secondary": "--surface-inset",
  "--color-text-primary": "--text-standard",
  "--color-text-secondary": "--text-subtle",
  "--color-text-danger": "--text-danger",
  "--color-border-primary": "--border-standard",
  "--color-border-secondary": "--border-prominent",
  "--color-ring-primary": "--border-focus",
} as const;

export type HostContext = Readonly<{
  theme: "light" | "dark";
  styles: Readonly<{ variables: Readonly<Record<string, string>> }>;
  displayMode: "inline";
  availableDisplayModes: readonly ["inline"];
  platform: "desktop";
}>;

/** What a mini app may know about Buzz's look, read where its message is. */
export function hostContext(node: HTMLElement): HostContext {
  const style = getComputedStyle(node);
  const canvas = document
    .createElement("canvas")
    .getContext("2d", { willReadFrequently: true });
  const variables: Record<string, string> = {
    "--font-sans": "system-ui, sans-serif",
    "--font-mono": "ui-monospace, monospace",
    "--border-radius-md": "8px",
  };
  for (const [name, role] of Object.entries(COLORS)) {
    const value = style.getPropertyValue(role).trim();
    if (!canvas || !value) continue;
    // Buzz's roles use color functions and translucency; a pixel over the
    // panel gives the plain color the reader sees.
    canvas.fillStyle = style.getPropertyValue("--surface-panel").trim();
    canvas.fillRect(0, 0, 1, 1);
    canvas.fillStyle = value;
    canvas.fillRect(0, 0, 1, 1);
    const [r = 0, g = 0, b = 0] = canvas.getImageData(0, 0, 1, 1).data;
    variables[name] = `rgb(${r}, ${g}, ${b})`;
  }
  return {
    theme:
      document.documentElement.dataset.colorMode === "dark" ? "dark" : "light",
    styles: { variables },
    displayMode: "inline",
    availableDisplayModes: ["inline"],
    platform: "desktop",
  };
}

/** The page as it runs: Buzz's look and height reporting (`page.html`), then
 * the author's code. None of it guards anything; the native box does. */
export function miniAppDocument(code: string, context: HostContext) {
  const variables = Object.entries(context.styles.variables)
    .map(([name, value]) => `${name}: ${value};`)
    .join(" ");
  // Functions, so nothing in a value is read as a replacement pattern.
  return page
    .replace(
      "/* THEME */",
      () => `color-scheme: ${context.theme}; ${variables}`,
    )
    .concat(code);
}
