// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => false,
  invoke: vi.fn(),
}));

import {
  addRemoteMachine,
  mergeAgentMachines,
  resetRemoteMachinesCache,
  setAgentMachine,
  updateRemoteMachine,
  useRemoteMachineNamesForAgents,
} from "./remote-machines";

beforeEach(() => {
  localStorage.clear();
  resetRemoteMachinesCache();
});

afterEach(() => {
  localStorage.clear();
  resetRemoteMachinesCache();
});

it("names each agent's machine and re-renders only when one of those names changes", () => {
  const box = addRemoteMachine({ name: "Box", url: "wss://box.example:8447" });
  const other = addRemoteMachine({
    name: "Other",
    url: "wss://other.example:8447",
  });
  setAgentMachine("aa", box.id);
  setAgentMachine("bb", other.id);

  let renders = 0;
  const { result } = renderHook(
    ({ keys }: { keys: string[] }) => {
      renders++;
      return useRemoteMachineNamesForAgents(keys);
    },
    { initialProps: { keys: ["aa", "cc"] } },
  );
  expect([...result.current]).toEqual([["aa", "Box"]]);
  const before = renders;

  // Discovery rewriting machines and hosts this row doesn't show.
  act(() => {
    updateRemoteMachine(box.id, { platform: "linux" });
    updateRemoteMachine(other.id, { name: "Other renamed" });
    mergeAgentMachines(other.id, ["bb", "dd"]);
  });
  expect(renders).toBe(before);

  act(() => {
    updateRemoteMachine(box.id, { name: "Box renamed" });
  });
  expect(renders).toBe(before + 1);
  expect(result.current.get("aa")).toBe("Box renamed");

  act(() => {
    setAgentMachine("cc", other.id);
  });
  expect(result.current.get("cc")).toBe("Other renamed");
});

it("returns the same empty map for no agents", () => {
  const { result, rerender } = renderHook(() =>
    useRemoteMachineNamesForAgents([]),
  );
  const first = result.current;
  rerender();
  expect(result.current).toBe(first);
  expect(first.size).toBe(0);
});
