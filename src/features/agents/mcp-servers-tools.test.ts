// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import {
  claudeToolArgs,
  claudeToolName,
  claudeToolRefusal,
  codexTools,
  deniedTools,
  isServer,
  listOf,
  type McpList,
  type McpServer,
  mcpToolNames,
  recordMcpTools,
  toolAllowed,
} from "./mcp-servers";

afterEach(() => localStorage.clear());

const files: McpServer = {
  name: "files",
  enabled: true,
  slot: "00000000000000aa",
  transport: "stdio",
  command: "files-mcp",
  args: [],
  env: [],
};
const allow = (...names: string[]): McpServer => ({
  ...files,
  tools: { mode: "allow", names },
});
const deny = (...names: string[]): McpServer => ({
  ...files,
  tools: { mode: "deny", names },
});

it("tools: optional allow/deny; a bad one makes the server invalid (as buzz-host's port)", () => {
  expect(isServer(allow("read_*"))).toBe(true);
  expect(isServer(deny())).toBe(true);
  expect(isServer({ ...files, tools: { mode: "all", names: [] } })).toBe(false);
  expect(isServer(allow("bad name"))).toBe(false);
  expect(isServer({ ...files, tools: ["read_file"] })).toBe(false);
  expect(
    isServer(allow(...Array.from({ length: 257 }, (_, i) => `t${i}`))),
  ).toBe(false);
  // A list keeps the field as read.
  expect(
    listOf({ servers: [allow("x")], enabledInherited: [] })?.servers[0],
  ).toEqual(allow("x"));
});

it("toolAllowed: patterns, an empty allow list allows none, no field allows all", () => {
  expect(toolAllowed(files, "anything")).toBe(true);
  expect(toolAllowed(allow("read_*", "list"), "read_file")).toBe(true);
  expect(toolAllowed(allow("read_*", "list"), "list_all")).toBe(false);
  expect(toolAllowed(allow(), "read_file")).toBe(false);
  expect(toolAllowed(deny("delete_?ile"), "delete_file")).toBe(false);
  expect(toolAllowed(deny("a.b"), "aXb")).toBe(true);
});

it("claudeToolArgs: drops tools by name, since launches bypass permissions", () => {
  const list: McpList = {
    servers: [
      deny("delete_*", "drop"),
      {
        ...allow("read_file", "list_*"),
        name: "docs",
        slot: "00000000000000bb",
      },
      { ...files, name: "plain", slot: "00000000000000cc" },
    ],
    enabledInherited: [],
  };
  const known = {
    files: ["delete_file", "read_file"],
    docs: ["read_file", "write_file", "list_dir"],
  };
  expect(claudeToolArgs(list, known)).toEqual([
    "--disallowedTools",
    "mcp__files__drop,mcp__files__delete_file,mcp__docs__write_file",
    "--allowedTools",
    "mcp__docs__read_file",
  ]);
  expect(claudeToolArgs({ servers: [files], enabledInherited: [] })).toEqual(
    [],
  );
  expect(claudeToolName("s", "a.b/c")).toBe("mcp__s__a_b_c");
});

it("deniedTools and codexTools: exact names always; patterns only reach known tools", () => {
  expect(deniedTools(deny("x*"))).toEqual([]);
  expect(deniedTools(deny("x*"), ["xa", "y"])).toEqual(["xa"]);
  expect(codexTools(files)).toEqual({});
  expect(codexTools(deny("drop"), ["drop", "keep"])).toEqual({
    disabled_tools: ["drop"],
  });
  expect(codexTools(allow("read", "list_*"))).toEqual({
    enabled_tools: ["read"],
  });
  expect(codexTools(allow("list_*"), ["list_a", "x"])).toEqual({
    enabled_tools: ["list_a"],
  });
});

it("recordMcpTools: remembers each listed server's tools, adding only", () => {
  const list: McpList = { servers: [files], enabledInherited: [] };
  recordMcpTools("a", list, [
    "Bash",
    "mcp__files__read",
    "mcp__other__x",
    "mcp__files__write",
  ]);
  expect(mcpToolNames("a")).toEqual({ files: ["read", "write"] });
  // A session started without `write` doesn't forget it.
  recordMcpTools("a", list, ["mcp__files__read", "mcp__files__stat"]);
  expect(mcpToolNames("a")).toEqual({ files: ["read", "stat", "write"] });
  expect(mcpToolNames("b")).toEqual({});
});

it("claudeToolRefusal: the longest server name owns a tool; patterns match Claude's names", () => {
  const list: McpList = {
    servers: [
      allow("get.issue", "list_*"),
      { ...deny("x"), name: "files__b", slot: "00000000000000bb" },
    ],
    enabledInherited: [],
  };
  expect(claudeToolRefusal(list, "mcp__files__get_issue")).toBeUndefined();
  expect(claudeToolRefusal(list, "mcp__files__list_dir")).toBeUndefined();
  expect(claudeToolRefusal(list, "mcp__files__write")).toMatch(
    /turned off write of the files/,
  );
  // `files__b`'s tools are its own, not `files`'.
  expect(claudeToolRefusal(list, "mcp__files__b__y")).toBeUndefined();
  expect(claudeToolRefusal(list, "mcp__files__b__x")).toMatch(
    /x of the files__b/,
  );
  expect(claudeToolRefusal(list, "mcp__other__x")).toBeUndefined();
  recordMcpTools("c", list, ["mcp__files__b__y", "mcp__files__read"]);
  expect(mcpToolNames("c")).toEqual({ files: ["read"], files__b: ["y"] });
});
