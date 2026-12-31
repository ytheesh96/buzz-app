import { afterEach, expect, it, vi } from "vitest";
import { loadConfigFromFile } from "vite";

afterEach(() => vi.unstubAllEnvs());

it("normalizes configured Buildkite relay origins and rejects invalid entries", async () => {
  const config = () =>
    loadConfigFromFile({ command: "build", mode: "production" });
  vi.stubEnv(
    "BUZZ_BUILDKITE_RELAYS",
    "wss://relay.example.org/, https://other.example.org",
  );
  const loaded = await config();
  expect(
    loaded?.config.define?.["import.meta.env.VITE_BUZZ_BUILDKITE_RELAYS"],
  ).toBe(JSON.stringify("https://relay.example.org https://other.example.org"));
  vi.stubEnv("BUZZ_BUILDKITE_RELAYS", "https://relay.example.org/path");
  await expect(config()).rejects.toThrow(/relay URL/);
});
