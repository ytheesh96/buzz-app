import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { readPublicRelayInfo } from "../../features/communities/community-icon";
import { useMaintainerGrants } from "./maintainer-grants";

vi.mock("../../features/communities/community-icon", () => ({
  readPublicRelayInfo: vi.fn(),
}));
const read = vi.mocked(readPublicRelayInfo);
const supported = { supported_extensions: ["buzz-community-maintainers"] };
const now = vi.spyOn(performance, "now");
afterEach(() => {
  read.mockReset();
  now.mockReset();
});

/** Opens Membership for `community` and waits for its relay-info read. */
async function open(community: string, reads: number) {
  const view = renderHook(() => useMaintainerGrants(community));
  await waitFor(() => expect(read).toHaveBeenCalledTimes(reads));
  await Promise.resolve();
  return view;
}

it("keeps actions hidden after an initial failure and retries on reopening", async () => {
  now.mockReturnValue(1_000);
  read.mockRejectedValueOnce(new Error("timeout"));
  const first = await open("https://first-failure.example", 1);
  await waitFor(() => expect(first.result.current).toBe(false));
  first.unmount();
  read.mockResolvedValueOnce(supported);
  const reopened = await open("https://first-failure.example", 2);
  await waitFor(() => expect(reopened.result.current).toBe(true));
  reopened.unmount();
});

it("keeps known support through a failed read until the relay answers without it", async () => {
  now.mockReturnValue(1_000);
  read.mockResolvedValueOnce(supported);
  const first = await open("https://known-support.example", 1);
  await waitFor(() => expect(first.result.current).toBe(true));
  first.unmount();
  // After the cached answer expires, a 503 or timeout keeps the last answer.
  now.mockReturnValue(1_000 + 5 * 60_000);
  read.mockRejectedValueOnce(new Error("503"));
  const failed = await open("https://known-support.example", 2);
  await waitFor(() => expect(read.mock.results[1]?.type).toBe("return"));
  await new Promise((resolve) => setTimeout(resolve));
  expect(failed.result.current).toBe(true);
  failed.unmount();
  // Reopening retries at once, and an answer without the extension hides them.
  read.mockResolvedValueOnce({ supported_extensions: [] });
  const reopened = await open("https://known-support.example", 3);
  await waitFor(() => expect(reopened.result.current).toBe(false));
  // A successful answer is not re-read on the next reopening.
  reopened.unmount();
  const again = await open("https://known-support.example", 3);
  await new Promise((resolve) => setTimeout(resolve));
  expect(read).toHaveBeenCalledTimes(3);
  expect(again.result.current).toBe(false);
  again.unmount();
});
