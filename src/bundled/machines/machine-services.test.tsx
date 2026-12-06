// @vitest-environment jsdom
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type {
  RemoteMachine,
  RemoteMachineStatus,
} from "../../features/agents/remote-machines";
import { useCheckNewMachines } from "./machine-services";

afterEach(cleanup);

const machine = (id: string) => ({ id, name: id }) as unknown as RemoteMachine;
type Statuses = Readonly<Record<string, RemoteMachineStatus>>;
const ONLINE = { state: "online", activeRoute: "wss" } as RemoteMachineStatus;

it("checks a machine added after startup, once", () => {
  const refresh = vi.fn(() => Promise.resolve(undefined));
  const known = machine("omarchy");
  const { rerender } = renderHook(
    ({ machines, statuses }) =>
      useCheckNewMachines(machines, statuses, refresh),
    {
      initialProps: {
        machines: [known],
        statuses: { omarchy: ONLINE } as Statuses,
      },
    },
  );
  expect(refresh).not.toHaveBeenCalled();

  // An accepted invite adds a machine nobody has checked yet.
  const shared = machine("default");
  rerender({
    machines: [known, shared],
    statuses: { omarchy: ONLINE },
  });
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(refresh).toHaveBeenCalledWith("default");

  // The page renders again before the check reports back: no second check.
  rerender({
    machines: [known, shared],
    statuses: { omarchy: ONLINE },
  });
  expect(refresh).toHaveBeenCalledTimes(1);
});

it("checks a machine the relay heartbeat reports online without a route, once", () => {
  const refresh = vi.fn(() => Promise.resolve(undefined));
  const props = {
    machines: [machine("omarchy"), machine("m1")],
    statuses: {
      omarchy: { state: "online" },
      m1: { state: "online", activeRoute: "iroh", activePath: "direct" },
    } as Statuses,
  };
  const { rerender } = renderHook(
    ({ machines, statuses }) =>
      useCheckNewMachines(machines, statuses, refresh),
    { initialProps: props },
  );
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(refresh).toHaveBeenCalledWith("omarchy");

  // Still no route on the next render (the check is in flight): no second check.
  rerender(props);
  expect(refresh).toHaveBeenCalledTimes(1);
});
