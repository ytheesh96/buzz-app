import { expect, it, vi } from "vitest";
import { workflowHost } from "./http";
it("broker host rejects cancelled or invalid history reads before dispatch", async () => {
  const request = vi.fn();
  const host = workflowHost(request);
  const cancel = new AbortController();
  cancel.abort();
  await expect(
    host.runs("11111111-1111-4111-8111-111111111111", undefined, cancel.signal),
  ).rejects.toThrow();
  await expect(
    host.runs("../", undefined, new AbortController().signal),
  ).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
});
