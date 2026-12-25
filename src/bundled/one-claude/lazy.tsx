// Claude's page and windows, loaded on first use.
import type { ComponentProps } from "react";
import { lazyComponent } from "../../shared/lazy-component";
import type { ClaudePage as Page } from "./ClaudePage";
import type { ClaudeWindows as Windows } from "./ClaudeWindows";

export const ClaudePage = lazyComponent<ComponentProps<typeof Page>>(() =>
  import("./ClaudePage").then((module) => module.ClaudePage),
);

export const ClaudeWindows = lazyComponent<ComponentProps<typeof Windows>>(
  () => import("./ClaudeWindows").then((module) => module.ClaudeWindows),
  { inline: false },
);
