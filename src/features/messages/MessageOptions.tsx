import { createContext, useContext, useMemo, useState } from "react";
import type { ReactNode } from "react";
import type { ChannelMessage } from "../relay/contracts";
import { Button } from "../../shared/design-system/ui/Button";
import { CheckIcon } from "../../shared/design-system/icons";
import styles from "./MessageOptions.module.css";

type Pick = Readonly<{ authorId: string; optionId: string; createdAt: number }>;
type Picks = ReadonlyMap<string, readonly Pick[]>;

const PicksContext = createContext<Picks>(new Map());

/** The option picks among `rows`, by the message picked from, earliest first.
 * A pick and the message it answers are in the same conversation, so the rows
 * a list shows hold both. */
export function pickIndex(rows: readonly ChannelMessage[]): Picks {
  const picks = new Map<string, Pick[]>();
  for (const row of rows) {
    if (!row.choice || row.delivery === "failed") continue;
    const list = picks.get(row.choice.messageId) ?? [];
    list.push({
      authorId: row.authorId,
      optionId: row.choice.optionId,
      createdAt: row.createdAtMs ?? row.createdAt * 1000,
    });
    picks.set(row.choice.messageId, list);
  }
  for (const list of picks.values())
    list.sort((a, b) => a.createdAt - b.createdAt);
  return picks;
}

/** Lets the option rows of `rows` see which options were picked. */
export function MessageOptionsScope({
  rows,
  children,
}: {
  rows: readonly ChannelMessage[];
  children: ReactNode;
}) {
  const picks = useMemo(() => pickIndex(rows), [rows]);
  return (
    <PicksContext.Provider value={picks}>{children}</PicksContext.Provider>
  );
}

export type OptionAudience = Readonly<{
  /** The message's author is an agent. Only agents' options are shown. */
  agentAuthor: boolean;
  viewer: string | undefined;
  /** The conversation addresses everyone in it without a mention: a DM, or
   * a Solo chat. */
  unmentioned: boolean;
  /** The viewer can post here. */
  canWrite: boolean;
}>;

/** Who may pick `row`'s options: the people it addresses, never its author.
 * Undefined when it shows no options at all. */
export function optionRule(row: ChannelMessage, audience: OptionAudience) {
  if (!row.options?.length || !audience.agentAuthor) return undefined;
  const addressed = (pubkey: string) =>
    pubkey !== row.authorId &&
    (audience.unmentioned || row.mentions.includes(pubkey));
  const { viewer } = audience;
  return {
    addressed,
    /** The viewer may tap; anyone else sees the options read-only. */
    interactive: !!viewer && addressed(viewer) && audience.canWrite,
  };
}

/** The option picked: the viewer's own first pick, from any device; for a
 * read-only viewer, the first pick by anyone the message addresses. */
export function pickedOption(
  picks: readonly Pick[],
  row: ChannelMessage,
  rule: NonNullable<ReturnType<typeof optionRule>>,
  viewer: string | undefined,
) {
  const offered = (pick: Pick) =>
    !!row.options?.some((option) => option.id === pick.optionId);
  return (
    rule.interactive
      ? picks.find((pick) => pick.authorId === viewer && offered(pick))
      : picks.find((pick) => rule.addressed(pick.authorId) && offered(pick))
  )?.optionId;
}

/** An agent's tap-to-choose options under its message. A tap posts the
 * option's label as a reply; the options then show what was picked. */
export function MessageOptions({
  row,
  audience,
  choose,
}: {
  row: ChannelMessage;
  audience: OptionAudience;
  choose?: ((row: ChannelMessage, optionId: string) => unknown) | undefined;
}) {
  const picks = useContext(PicksContext).get(row.id);
  const [sending, setSending] = useState<string>();
  const [failed, setFailed] = useState(false);
  const rule = optionRule(row, audience);
  if (!rule || !row.options) return null;
  const picked = pickedOption(picks ?? [], row, rule, audience.viewer);
  const interactive = rule.interactive && !!choose;
  // A tap shows as picked at once; the posted reply then keeps it so.
  const chosen = picked ?? (interactive ? sending : undefined);
  return (
    <div className={styles.options}>
      {/* biome-ignore lint/a11y/useSemanticElements: a group of buttons, not a form fieldset */}
      <div
        role="group"
        aria-label={chosen ? "Options, one chosen" : "Options"}
        className={styles.row}
      >
        {row.options.map((option) => {
          const isChosen = option.id === chosen;
          return (
            <Button
              key={option.id}
              size="sm"
              variant={
                chosen
                  ? isChosen
                    ? "outline"
                    : "subtle-muted"
                  : option.style === "primary"
                    ? "prominent"
                    : option.style === "danger"
                      ? "destructive"
                      : "outline"
              }
              aria-pressed={chosen ? isChosen : undefined}
              // The chosen option stays readable, not greyed; tapping it
              // again does nothing.
              disabled={!isChosen && (!interactive || !!chosen)}
              title={
                interactive || isChosen
                  ? undefined
                  : "Only the people this message is for can choose"
              }
              onClick={() => {
                if (!choose || !interactive || chosen) return;
                setFailed(false);
                setSending(option.id);
                try {
                  const sent = choose(row, option.id);
                  if (sent instanceof Promise)
                    sent.catch(() => {
                      setSending(undefined);
                      setFailed(true);
                    });
                } catch {
                  setSending(undefined);
                  setFailed(true);
                }
              }}
            >
              {isChosen && (
                <CheckIcon
                  size={14}
                  aria-hidden="true"
                  className={styles.check}
                />
              )}
              {option.label}
            </Button>
          );
        })}
      </div>
      {failed && (
        <span role="alert" className="text-secondary">
          Couldn’t send your choice. Try again.
        </span>
      )}
    </div>
  );
}
