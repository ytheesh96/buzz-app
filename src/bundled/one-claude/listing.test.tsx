// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
import { resetRemoteMachinesCache } from "../../features/agents/remote-machines";
import type { Catalog, PluginInfo } from "../../plugins/types";
import { useClaudeListing } from "./listing";
import { computer, fresh } from "./testing";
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
  plugins: [plugin("buzz.claude-code", enabled), plugin("buzz.goose", false)],
});

it("makes Claude's row about this computer and leaves the others alone", async () => {
  const pc = computer({ answer: () => fresh({ on: true }) });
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
  const goose = result.current.catalog?.plugins[1] as PluginInfo;
  expect(goose).toBe(own.plugins[1]);
  expect(result.current.toggle(goose)).toBe(false);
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
