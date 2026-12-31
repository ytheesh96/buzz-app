import { readBoundedText } from "./read-bounded-text.ts";

/** Bound command receipt bytes before parsing or retaining secret-bearing text. */
export function readReceiptText(response: Response): Promise<string> {
  return readBoundedText(response, 16 * 1024, {
    missing: "Relay delivery receipt body missing",
    tooLarge: "Relay delivery receipt exceeds the size limit",
  });
}
