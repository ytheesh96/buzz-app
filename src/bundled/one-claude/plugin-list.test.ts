// @vitest-environment jsdom
import { renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { PluginManager } from "../../plugins/manager";
import { SELF_HOSTED_TYPE_KEY } from "../../features/agents/remote-machines";
import { provideReviews } from "./agent-lists";
import { keepPartsOn, useTypesToSetUp } from "./plugin-list";

it("turns a part back on once, and leaves everything else as it was", async () => {
  const listeners = new Set<() => void>();
  const plugins = [
    ["local.buzz-host", true, "bundled"],
    ["local.buzz-host.viewport", false, "bundled"],
    ["local.buzz-host.orchestrator", false, "external"],
    ["buzz.goose", false, "bundled"],
  ].map(([id, enabled, source]) => ({ enabled, source, manifest: { id } }));
  const change = vi.fn(async () => {});
  const manager = {
    snapshot: () => ({
      busy: false,
      configuration: { status: "ready", catalog: { plugins } },
    }),
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    change,
  } as unknown as PluginManager;
  const stop = keepPartsOn(manager);
  await vi.waitFor(() => expect(change).toHaveBeenCalled());
  for (const listener of [...listeners]) listener();
  await Promise.resolve();
  expect(change.mock.calls).toEqual([["enable", "local.buzz-host.viewport"]]);
  stop();
  expect(listeners.size).toBe(0);
});

it("leaves a background program that was stopped by hand off", async () => {
  const plugins = [
    {
      enabled: false,
      source: "bundled",
      manifest: { id: "local.buzz-host" },
    },
  ];
  const order: string[] = [];
  const manager = {
    snapshot: () => ({
      busy: false,
      configuration: { status: "ready", catalog: { plugins } },
    }),
    subscribe: () => () => {},
    change: async (_action: string, id: string) => void order.push(id),
  } as unknown as PluginManager;
  keepPartsOn(manager, {
    keepStopped: async () => {
      await Promise.resolve();
      order.push("kept");
    },
  });
  // Settled before the plugin that would start it comes back.
  await vi.waitFor(() => expect(order).toEqual(["kept", "local.buzz-host"]));
});

it("keeps Claude's sign-in for someone whose security reviews use it", async () => {
  const types = [
    { key: SELF_HOSTED_TYPE_KEY },
    { key: "buzz.claude-code/claude-code" },
  ];
  const { result } = renderHook(() => useTypesToSetUp(types));
  expect(result.current).toEqual(types.slice(0, 1));
  const model = { runtime: "buzz.claude-code", id: "" };
  const stop = provideReviews({
    snapshot: async () => ({
      defaults: null,
      agents: [{ binding: { provider: "p", policy: { review: { model } } } }],
    }),
  } as never);
  await waitFor(() => expect(result.current).toEqual(types));
  stop();
});
