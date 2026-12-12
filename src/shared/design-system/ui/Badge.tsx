import type { ReactNode, ComponentProps } from "react";
import { node, oneOf, pluginProps } from "../plugin-props";

/** Non-interactive metadata; counts retain the dedicated CountBadge semantics. */
export function Badge({
  children,
  size = "xs",
  tone = "neutral",
}: {
  children: ReactNode;
  size?: "xs";
  tone?: "neutral" | "success" | "warning" | "danger";
}) {
  return (
    <span
      data-buzz-ui=""
      className="buzz-badge"
      data-size={size}
      data-tone={tone}
    >
      {children}
    </span>
  );
}

export const plugin = pluginProps<ComponentProps<typeof Badge>>()({
  children: node,
  tone: oneOf("neutral", "success").or("neutral"),
});
