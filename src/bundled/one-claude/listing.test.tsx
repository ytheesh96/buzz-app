// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  resetRemoteMachinesCache,
  updateRemoteMachine,
} from "../../features/agents/remote-machines";
import type { Agents } from "../../features/agents/service";
import { listedPlugin, pluginNote } from "../../app/plugin-rules";
import type { Catalog, PluginInfo } from "../../plugins/types";
import { useClaudeListing } from "./listing";
import { provideAgentLists } from "./agent-lists";
import { useTypesToSetUp } from "./plugin-list";
import { addMachine, computer, fresh, signedIn } from "./testing";
import { turnOnWindow } from "./turn-on";

beforeEach(() => {
  localStorage.clear();
  resetRemoteMachinesCache();
});
const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  cleanup();
  turnOnWindow.close();
});

const plugin = (id: string, enabled: boolean) =>
  ({
    source: "bundled",
    enabled,
    revision: "1",
    manifest: { id, name: id, apiVersion: 1, description: "Its own words." },
  }) as unknown as PluginInfo;

const catalog = (enabled: boolean): Catalog => ({
  profile: "",
  location: "",
  plugins: [plugin("buzz.claude-code", enabled), plugin("buzz.github", false)],
});

it("makes Claude's row about this computer and leaves the others alone", async () => {
  const pc = computer({
    answer: () => fresh({ on: true, signIn: signedIn() }),
  });
  const own = catalog(false);
  const { result } = renderHook(() => useClaudeListing(own, pc.state));
  await waitFor(() =>
    expect(result.current.catalog?.plugins[0]).toMatchObject({
      enabled: true,
      manifest: {
        description:
          "On for this computer. Agents answer even when Buzz is closed.",
      },
    }),
  );
  const other = result.current.catalog?.plugins[1] as PluginInfo;
  expect(other).toBe(own.plugins[1]);
  expect(result.current.toggle(other)).toBe(false);
});

it("opens the window instead of switching, and says Turn on while it needs Buzz", async () => {
  const pc = computer({
    program: false,
    plugin: true,
    answer: () => fresh(),
  });
  const own = catalog(true);
  const { result } = renderHook(() => useClaudeListing(own, pc.state));
  await waitFor(() =>
    expect(result.current.label(own.plugins[0] as PluginInfo)).toBe("Turn on"),
  );
  // Without its window, the plugin's own switch is all there is.
  expect(result.current.toggle(own.plugins[0] as PluginInfo)).toBe(false);
  stops.push(turnOnWindow.subscribe(() => {}));
  act(() => {
    expect(result.current.toggle(own.plugins[0] as PluginInfo)).toBe(true);
  });
  expect(turnOnWindow.snapshot()?.flow.machineId).toBeUndefined();
  expect(turnOnWindow.snapshot()).toBeDefined();
});

it.each([
  ["a sign-in", 1, "Sign in", /^Not signed in\./],
  ["an update", 0, "Update", /^Update this machine/],
])(
  "offers %s when that is what's missing",
  async (_what, claude, label, line) => {
    const pc = computer({
      claude,
      plugin: true,
      answer: () => fresh({ on: true, signIn: { signedIn: false } }),
    });
    const own = catalog(true);
    const { result } = renderHook(() => useClaudeListing(own, pc.state));
    const claudeRow = own.plugins[0] as PluginInfo;
    await waitFor(() => expect(result.current.label(claudeRow)).toBe(label));
    expect(result.current.catalog?.plugins[0]?.manifest.description).toMatch(
      line,
    );
    stops.push(turnOnWindow.subscribe(() => {}));
    act(() => {
      expect(result.current.toggle(claudeRow)).toBe(true);
    });
    expect(turnOnWindow.snapshot()?.update).toBe(claude ? undefined : true);
    expect(turnOnWindow.snapshot()?.flow.goal()).toBe(
      claude ? "sign-in" : "turn-on",
    );
  },
);

it("keeps the plain switch where nothing can run in the background", async () => {
  const pc = computer({
    program: false,
    supported: false,
    answer: () => fresh(),
  });
  const own = catalog(false);
  const { result } = renderHook(() => useClaudeListing(own, pc.state));
  await waitFor(() =>
    expect(pc.state.snapshot().here.state).toBe("unavailable"),
  );
  expect(result.current.catalog).toBe(own);
  expect(result.current.toggle(own.plugins[0] as PluginInfo)).toBe(false);
});

const agentsOn = (...types: string[]) =>
  ({
    snapshot: () => ({ agents: types.map((type) => ({ type })), running: [] }),
    subscribe: () => () => {},
  }) as unknown as Agents;

it("lists an AI that needs Buzz open only for someone who uses it", () => {
  const own: Catalog = {
    ...catalog(false),
    plugins: [
      "local.buzz-host",
      "local.buzz-host.orchestrator",
      "local.buzz-host.viewport",
      "buzz.codex",
      "buzz.goose",
      "buzz.pi",
      "buzz.acp",
      "buzz.github",
    ].map((id) => plugin(id, true)),
  };
  const pc = computer({ answer: () => fresh() });
  const { result } = renderHook(() => useClaudeListing(own, pc.state));
  const ids = () =>
    result.current.catalog?.plugins
      .filter((item) => listedPlugin(item) && !pluginNote(item))
      .map(({ manifest }) => manifest.id);
  expect(ids()).toEqual(["buzz.github"]);
  act(() => {
    stops.push(provideAgentLists(agentsOn("buzz.codex/codex", "other/x")));
  });
  expect(ids()).toEqual(["buzz.codex", "buzz.github"]);
  expect(
    result.current.catalog?.plugins.find(
      ({ manifest }) => manifest.id === "buzz.codex",
    )?.manifest.description,
  ).toBe("Answers only while Buzz is open.");
});

it("says which machine has an AI Buzz can't install", () => {
  const pc = computer({ answer: () => fresh() });
  const studio = addMachine("Studio");
  updateRemoteMachine(studio.id, { runtimes: ["claude", "hermes"] });
  const own: Catalog = {
    ...catalog(false),
    plugins: [plugin("local.buzz-host", true)],
  };
  const { result } = renderHook(() => useClaudeListing(own, pc.state));
  expect(
    result.current.catalog?.plugins.map((item) => [
      item.manifest.name,
      pluginNote(item),
    ]),
  ).toEqual([
    ["local.buzz-host", undefined],
    ["Hermes", "On Studio"],
    ["Antigravity", "Not on your machines"],
  ]);
});

it("sets up only the AIs someone uses, and Claude on its own page", () => {
  const types = [
    "local.buzz-host/omarchy",
    "block.builderlab/hosted",
    "buzz.claude-code/claude-code",
    "buzz.goose/goose",
  ].map((key) => ({ key }));
  const { result } = renderHook(() => useTypesToSetUp(types));
  const keys = () => result.current.map(({ key }) => key);
  expect(keys()).toEqual([
    "local.buzz-host/omarchy",
    "block.builderlab/hosted",
  ]);
  act(() => {
    stops.push(provideAgentLists(agentsOn("buzz.claude-code/claude-code")));
  });
  expect(keys()).toContain("buzz.claude-code/claude-code");
  expect(keys()).not.toContain("buzz.goose/goose");
  // Where nothing runs always on, everything is as it was.
  expect(
    renderHook(() => useTypesToSetUp(types.slice(1))).result.current,
  ).toHaveLength(3);
});
