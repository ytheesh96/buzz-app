import { describe, expect, it } from "vitest";
import { agentHostLocation, agentRunsHere } from "./agent-host-location";
import type { LocalHostStatus } from "./local-buzz-host";
import type { RemoteMachine } from "./remote-machines";

const m1 = {
  id: "m1",
  name: "M1",
  url: "wss://m1.example.ts.net",
  token: "t",
  machineId: "machine-m1",
} as unknown as RemoteMachine;
const omarchy = {
  id: "omarchy",
  name: "Omarchy",
  url: "wss://omarchy.example.ts.net",
  token: "t",
  machineId: "machine-omarchy",
} as unknown as RemoteMachine;
const status = (over: Partial<LocalHostStatus> = {}): LocalHostStatus => ({
  supported: true,
  installKind: "external",
  running: true,
  healthy: true,
  guestPort: 8447,
  loopbackUrl: "ws://127.0.0.1:8447",
  machineId: "machine-m1",
  tailscaleAvailable: true,
  tailscaleServeActive: true,
  hasUpToken: false,
  agents: [],
  ...over,
});
const krabi = "82fc9bbd".padEnd(64, "0");

describe("agentRunsHere", () => {
  it("is true for an agent on the machine this computer adopted", () => {
    expect(
      agentRunsHere(krabi, m1, { desktop: true, status: status() }, [
        m1,
        omarchy,
      ]),
    ).toBe(true);
  });
  it("is true for an agent this computer's host lists, without a machine", () => {
    const local = {
      desktop: true,
      status: status({
        machineId: "unknown",
        agents: [{ pubkey: krabi, name: "Krabi", runtime: "x", state: "on" }],
      }),
    };
    expect(agentRunsHere(krabi.toUpperCase(), undefined, local, [])).toBe(true);
  });
  it("is false for an agent on another machine", () => {
    expect(
      agentRunsHere(krabi, omarchy, { desktop: true, status: status() }, [
        m1,
        omarchy,
      ]),
    ).toBe(false);
  });
  it("is false without a local host or outside the desktop app", () => {
    expect(
      agentRunsHere(
        krabi,
        m1,
        { desktop: true, status: status({ installKind: "none" }) },
        [m1],
      ),
    ).toBe(false);
    expect(
      agentRunsHere(krabi, m1, { desktop: true, status: null }, [m1]),
    ).toBe(false);
    expect(
      agentRunsHere(krabi, m1, { desktop: false, status: status() }, [m1]),
    ).toBe(false);
  });
});

describe("agentHostLocation", () => {
  it("names this computer, another machine, or falls back to Remote", () => {
    expect(agentHostLocation(true, "M1").label).toBe("This computer");
    expect(agentHostLocation(false, "Omarchy").label).toBe("Omarchy");
    expect(agentHostLocation(false, "Remote machine").label).toBe("Remote");
    expect(agentHostLocation(false, undefined).label).toBe("Remote");
  });
});
