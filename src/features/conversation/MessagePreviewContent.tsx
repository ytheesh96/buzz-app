import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { Contribution } from "../../plugins/contributions";
import type {
  ContributionReader,
  MessagePreviewSource,
  MessageRenderer,
} from "./contracts";

type PreviewText = (message: MessagePreviewSource) => string | undefined;

/** The first renderer's non-blank answer in contribution-key order; undefined
 * leaves the message's own text. */
export function messagePreviewText(
  renderers: readonly Contribution<MessageRenderer>[],
  message: MessagePreviewSource,
): string | undefined {
  const ordered = [...renderers].sort((a, b) =>
    a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
  );
  for (const renderer of ordered) {
    try {
      const text = renderer.preview?.text(message);
      if (typeof text === "string" && text.trim()) return text;
    } catch {
      // A broken optional preview leaves the message's own text.
    }
  }
  return undefined;
}

function subscribePreviews(
  renderers: readonly MessageRenderer[],
  listener: () => void,
) {
  const stops = renderers.map((renderer) => {
    try {
      return renderer.preview?.subscribe?.(listener);
    } catch {
      return undefined;
    }
  });
  // Catch a change between drawing and installing the listeners.
  if (stops.some(Boolean)) listener();
  return () => {
    for (const stop of stops) {
      try {
        stop?.();
      } catch {
        // One plugin's failed cleanup must not keep the others subscribed.
      }
    }
  };
}

const ownText: PreviewText = () => undefined;
const MessagePreviewContext = createContext<PreviewText>(ownText);

export const useMessagePreviewText = () => useContext(MessagePreviewContext);

/** Gives list previews the active renderers' text, and draws them again when a
 * renderer comes, goes or reports a change. */
export function MessagePreviewProvider({
  messages,
  children,
}: {
  messages: ContributionReader<MessageRenderer>;
  children: ReactNode;
}) {
  const renderers = useSyncExternalStore(
    messages.subscribe,
    messages.snapshot,
    messages.snapshot,
  );
  const [revision, changed] = useReducer((count: number) => count + 1, 0);
  useEffect(() => subscribePreviews(renderers, changed), [renderers]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: A new function per revision is what redraws memoized rows.
  const text = useMemo<PreviewText>(
    () => (message) => messagePreviewText(renderers, message),
    [renderers, revision],
  );
  return <MessagePreviewContext value={text}>{children}</MessagePreviewContext>;
}
