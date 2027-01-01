// An agent's Activity tab over the sessions its type lists: the conversation
// it was opened from, recent ones, and one's transcript. Types supply the
// rows, their live state and the transcript itself.
import type { ReactNode } from "react";
import { useClockFormat } from "../../shared/clock-preference";
import { formatItemTimestamp } from "../../shared/datetime";
import { Button } from "../../shared/design-system/ui/Button";
import { InlineHeader } from "../../shared/design-system/ui/Header";
import { SettingsGroup } from "../../shared/design-system/ui/SettingsGroup";
import type { ChannelLabel } from "../channels/channel-icon";
import { PanelSubview } from "../panels/PanelSubview";
import styles from "./ActivityLayout.module.css";
import { CONVERSATION_LIMIT } from "./activity-transcript";
import {
  ConversationName,
  OpenedConversation,
  type useOpenedSession,
  useOpenTranscript,
} from "./OpenedConversation";
import type { AgentViewProps } from "./service";

export type ConversationRow = Readonly<
  Partial<ChannelLabel> & {
    key: string;
    channelId: string;
    community?: true;
    root?: string;
    at?: number;
    /** Names a session started outside any conversation, such as a timer's. */
    title?: string;
  }
>;

const label = ({ channelId, name, root, community, title }: ConversationRow) =>
  community
    ? "Community session"
    : title ||
      `${name || channelId.slice(0, 8)} · ${root ? `thread ${root.slice(0, 8)}` : "channel"}`;

const place = ({ root, community, title }: ConversationRow) =>
  root
    ? `Thread ${root.slice(0, 8)}`
    : community || title
      ? undefined
      : "Channel";

export function AgentConversations<T extends ConversationRow>({
  harness,
  conversation,
  initialTranscript,
  close,
  opened: { session: here, searching, error },
  rows,
  standalone = [],
  unlisted,
  status,
  detail,
  pending,
  empty,
  note,
  transcript,
}: {
  conversation: AgentViewProps["conversation"] | undefined;
  initialTranscript: AgentViewProps["initialTranscript"] | undefined;
  close: AgentViewProps["close"] | undefined;
  /** The type's name for its sessions, e.g. Codex. */
  harness: string;
  /** The session of the conversation the agent was opened from. */
  opened: ReturnType<typeof useOpenedSession<T>>;
  rows: readonly T[];
  /** Sessions started outside any conversation. They keep their own limit,
   * so neither kind crowds out the other. */
  standalone?: readonly T[];
  /** Entries ahead of the rows, for work with no session to open. */
  unlisted?: readonly ReactNode[];
  /** The session's live state, when it is running. */
  status(row: T): string | undefined;
  /** More about that state. */
  detail?(row: T): ReactNode;
  /** Shown in place of the list while it can't be. */
  pending?: ReactNode;
  empty: ReactNode;
  /** Said below the list. */
  note?: ReactNode;
  transcript(row: T): ReactNode;
}) {
  useClockFormat();
  const { open, show, back } = useOpenTranscript(
    conversation,
    label,
    initialTranscript && { initial: here, searching, ...initialTranscript },
    close,
  );
  // The open transcript follows its conversation's current row.
  const shown =
    open &&
    ([...rows, ...standalone, ...(here ? [here] : [])].find(
      (row) => row.key === open.key,
    ) ??
      open);
  // Newest first, the opened conversation's channel above the rest.
  const order = (a: T, b: T) =>
    Number(b.channelId === conversation?.channelId) -
      Number(a.channelId === conversation?.channelId) ||
    (b.at ?? 0) - (a.at ?? 0);
  const recent = [rows, standalone]
    .flatMap((kind) =>
      kind
        .filter((row) => row.key !== here?.key)
        .sort(order)
        .slice(0, CONVERSATION_LIMIT),
    )
    .sort(order);
  return (
    <div className={styles.activity}>
      {conversation && (
        <OpenedConversation
          conversation={conversation}
          harness={harness}
          session={here}
          searching={searching}
          error={error}
          status={here && status(here)}
          detail={here && detail?.(here)}
          onView={() => here && show(here)}
        />
      )}
      <section className={styles.section}>
        <InlineHeader title="Recent conversations" />
        <SettingsGroup layout="form">
          {pending ||
            (recent.length || unlisted?.length ? (
              <ul className={styles.list}>
                {unlisted}
                {recent.map((row) => (
                  <li key={row.key} className={styles.entry}>
                    <div className={styles.row}>
                      <span className={styles.copy}>
                        {row.title ? (
                          <span
                            className="block truncate text-label-sm"
                            title={label(row)}
                          >
                            {label(row)}
                          </span>
                        ) : (
                          <ConversationName
                            session={row}
                            title={label(row)}
                            className="text-label-sm"
                          />
                        )}
                        <span className="block text-body-sm text-subtle">
                          {[
                            place(row),
                            status(row),
                            row.at &&
                              formatItemTimestamp(row.at / 1000, {
                                withTime: true,
                              }),
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </span>
                      </span>
                      <Button
                        type="button"
                        variant="subtle"
                        size="sm"
                        aria-label={`View transcript: ${label(row)}`}
                        onClick={() => show(row)}
                      >
                        View transcript
                      </Button>
                    </div>
                    {detail?.(row)}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="m-0 text-body-sm text-subtle">{empty}</p>
            ))}
          {note}
        </SettingsGroup>
      </section>
      {shown && (
        <PanelSubview
          key={shown.key}
          title={label(shown)}
          backLabel="Back to profile"
          onBack={back}
        >
          {transcript(shown)}
        </PanelSubview>
      )}
    </div>
  );
}
