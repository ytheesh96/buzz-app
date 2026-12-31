export interface BoundedTextErrors {
  missing: string;
  tooLarge: string;
}

/** Stream-bound a UTF-8 response body to `maxBytes` before decoding or parsing. */
export async function readBoundedText(
  response: Response,
  maxBytes: number,
  errors: BoundedTextErrors,
): Promise<string> {
  if (!response.body) throw new Error(errors.missing);
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new Error(errors.tooLarge);
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
