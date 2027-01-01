import { expect, it, vi } from "vitest";
import { readBoundedText } from "./read-bounded-text.ts";

const errors = {
  missing: "Body missing",
  tooLarge: "Body exceeds limit",
};

function chunkedResponse(chunks: readonly Uint8Array<ArrayBuffer>[]): Response {
  return new Response(
    new ReadableStream<Uint8Array<ArrayBuffer>>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    }),
  );
}

it("decodes multi-byte UTF-8 split across chunks up to the exact byte limit", async () => {
  const emoji = new TextEncoder().encode("😀");
  const first = emoji.subarray(0, 2);
  const second = emoji.subarray(2);

  await expect(
    readBoundedText(chunkedResponse([first, second]), emoji.byteLength, errors),
  ).resolves.toBe("😀");

  const cancel = vi.fn();
  const oversized = new Response(
    new ReadableStream<Uint8Array<ArrayBuffer>>({
      start(controller) {
        controller.enqueue(first);
        controller.enqueue(second);
      },
      cancel,
    }),
  );
  await expect(
    readBoundedText(oversized, emoji.byteLength - 1, errors),
  ).rejects.toThrow(errors.tooLarge);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(oversized.body?.locked).toBe(false);
});

it("rejects with the missing-body error when response.body is absent", async () => {
  await expect(readBoundedText(new Response(null), 16, errors)).rejects.toThrow(
    errors.missing,
  );
});

it("rejects invalid and truncated UTF-8 and releases the stream", async () => {
  const cancel = vi.fn();
  const invalid = new Response(
    new ReadableStream<Uint8Array<ArrayBuffer>>({
      start(controller) {
        controller.enqueue(new Uint8Array([0xff]));
      },
      cancel,
    }),
  );
  await expect(readBoundedText(invalid, 16, errors)).rejects.toThrow(TypeError);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(invalid.body?.locked).toBe(false);

  await expect(
    readBoundedText(
      chunkedResponse([new Uint8Array([0xf0, 0x9f])]),
      16,
      errors,
    ),
  ).rejects.toThrow(TypeError);
});
