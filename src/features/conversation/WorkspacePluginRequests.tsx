import { createContext, useRef, useSyncExternalStore } from "react";
import { isHostOnlyContribution } from "../../plugins/provenance";
import type { ChannelMessage } from "../relay/contracts";
import { useComposerScope } from "../messages/composer-overlay";
import type { ConversationExtensions } from "./contracts";
import styles from "../messages/Messages.module.css";
import { MessageCard } from "./MessageBody";

// Only the host card reads this. Chat keeps the outcome in the message,
// while the workspace moves focus to the strip or composer.
export const WorkspaceRequestFocus = createContext<
  (() => HTMLElement | null) | null
>(null);

export function WorkspacePluginRequests({
  registry,
  rows,
}: {
  registry: NonNullable<ConversationExtensions["messages"]>;
  rows: readonly ChannelMessage[];
}) {
  const entries = useSyncExternalStore(registry.subscribe, registry.snapshot);
  const renderer = entries.find(
    (entry) => entry.id === "plugin-request" && isHostOnlyContribution(entry),
  );
  const strip = useRef<HTMLElement>(null);
  const composer = useComposerScope()?.handle;
  if (!renderer) return null;

  // The card checks the author against this device's request. A repeated
  // tag from another author must never displace the real request. Keep the
  // first message so a later post can't remount a card during review.
  const messages = new Map<string, ChannelMessage>();
  for (const row of rows) {
    if (!row.pluginRequest) continue;
    const key = `${row.pluginRequest.id}:${row.authorId}`;
    if (!messages.has(key)) messages.set(key, row);
  }
  if (!messages.size) return null;

  const survivor = () => {
    // A held Enter must not activate the next request's Decline button.
    if (strip.current?.childElementCount) return strip.current;
    return (
      composer?.dock()?.querySelector<HTMLElement>("[data-composer-input]") ??
      strip.current?.closest<HTMLElement>(
        "[data-attachment-drop-zone][tabindex]",
      ) ??
      null
    );
  };
  return (
    <WorkspaceRequestFocus.Provider value={survivor}>
      <section
        ref={strip}
        tabIndex={-1}
        aria-label="Waiting requests"
        className={styles.workspaceRequests}
      >
        {Array.from(messages, ([key, message]) => (
          <MessageCard
            key={key}
            registry={registry}
            renderer={renderer}
            message={message}
          >
            {null}
          </MessageCard>
        ))}
      </section>
    </WorkspaceRequestFocus.Provider>
  );
}
