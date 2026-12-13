// Codex items as Activity steps, for the Codex runtime (runtime.ts).

/** A started Codex item as a step, named in the shared step vocabulary.
 * Shapes follow codex app-server v2 `ThreadItem` / `CommandAction` (camelCase).
 * `origin` marks a call in the `buzz` tool namespace or to a `buzz` MCP
 * server. */
export function codexStep(
  item: Record<string, unknown> | undefined,
): { tool: string; target?: string; origin?: "buzz" } | undefined {
  const text = (value: unknown) =>
    typeof value === "string" && value ? value : undefined;
  const step = (tool: string, target?: unknown) => {
    const on = text(target);
    return on ? { tool, target: on } : { tool };
  };
  const file = (value: unknown) => text(value)?.split("/").at(-1);
  switch (item?.type) {
    case "commandExecution": {
      const actions = Array.isArray(item.commandActions)
        ? (item.commandActions as Record<string, unknown>[])
        : [];
      const action = actions[0];
      if (action?.type === "read")
        return step("Read", text(action.name) ?? file(action.path));
      if (action?.type === "search") return step("Grep", action.query);
      if (action?.type === "listFiles") return step("ListFiles", action.path);
      return step(
        "Shell",
        programs(text(action?.command) ?? text(item.command)),
      );
    }
    case "fileChange": {
      const first = Array.isArray(item.changes)
        ? (item.changes[0] as { path?: unknown } | undefined)
        : undefined;
      return step("Edit", file(first?.path));
    }
    case "mcpToolCall":
    case "dynamicToolCall": {
      if (!text(item.tool)) return undefined;
      const from = item.type === "mcpToolCall" ? item.server : item.namespace;
      return {
        tool: String(item.tool),
        ...(from === "buzz" ? { origin: "buzz" as const } : {}),
      };
    }
    case "collabAgentToolCall":
      return step("Agent", item.prompt);
    case "webSearch":
      return step("WebSearch", item.query);
    case "imageView":
      return step("ImageView", file(item.path));
    case "plan":
      return step("TodoWrite");
    case "contextCompaction":
      return step("Compacting");
    case "reasoning":
      return step("Thinking");
    case "agentMessage":
      return step("Writing reply");
    default:
      return undefined;
  }
}

/** The programs a shell command runs ("mktemp, xargs"), without the login-shell
 * wrapper, arguments or quoted scripts. Raw commands stay in the transcript. */
export function programs(command: string | undefined): string | undefined {
  if (!command) return undefined;
  const inner =
    /^(?:\S*\/)?(?:ba|z)?sh\s+-l?c\s+(["'])([\s\S]*)\1\s*$/.exec(
      command.trim(),
    )?.[2] ?? command;
  const segments: string[] = [];
  let current = "";
  let quote: string | undefined;
  for (const char of inner) {
    if (quote) {
      if (char === quote) quote = undefined;
      current += char;
    } else if (char === "'" || char === '"') {
      quote = char;
      current += char;
    } else if (char === "|" || char === ";" || char === "&" || char === "\n") {
      segments.push(current);
      current = "";
    } else current += char;
  }
  segments.push(current);
  const names = new Set<string>();
  for (const segment of segments) {
    const word = segment
      .trim()
      .split(/\s+/)
      .find((token) => token && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(token));
    const name = word
      ?.replace(/^["']|["']$/g, "")
      .split("/")
      .at(-1);
    if (name && /^[\w.+-]+$/.test(name)) names.add(name);
  }
  const list = [...names];
  if (!list.length) return undefined;
  return list.length > 3
    ? `${list.slice(0, 3).join(", ")} and ${list.length - 3} more`
    : list.join(", ");
}
