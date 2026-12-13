import { animate, useReducedMotion } from "motion/react";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { Avatar } from "../../shared/design-system/ui/Avatar";
import { useKnownAgentPubkeys } from "../agents/use-known";
import { XIcon } from "../../shared/design-system/icons/index";
import { useCallback, useSyncExternalStore } from "react";
import type { ComposerSession } from "./composer-session";
import type { RelaySession } from "../relay/session";
import styles from "./Messages.module.css";
import type { MentionRecipient } from "./mention-draft";
import { avatarMedia } from "../../shared/avatar-source";

/** Presentation stays host-owned even when the optional mention tool is disabled. */
export function RecipientAvatars({
  session,
  recipients,
  mentions,
  disabled,
  remove,
}: {
  session: ComposerSession | RelaySession;
  recipients: readonly MentionRecipient[];
  /** Which come from mentions in the text rather than the agents menu: all
   * of them, or these keys. */
  mentions: boolean | readonly string[];
  disabled: boolean;
  remove(pubkey: string): void;
}) {
  const reduceMotion = useReducedMotion();
  const enter = useCallback(
    (node: HTMLButtonElement | null) => {
      if (
        !node ||
        document.documentElement.hasAttribute("data-keyboard-navigation") ||
        reduceMotion
      )
        return;
      const animation = animate(
        node,
        { transform: ["scale(0.9)", "scale(1)"] },
        { type: "spring", duration: 0.24, bounce: 0.15 },
      );
      return () => animation.stop();
    },
    [reduceMotion],
  );
  const profiles = useSyncExternalStore(
    session.profiles.subscribe,
    session.profiles.snapshot,
    session.profiles.snapshot,
  );
  const agentPubkeys = useKnownAgentPubkeys(session, profiles);
  const unique = [
    ...new Map(recipients.map((item) => [item.pubkey, item])).values(),
  ];
  const mentioned = (pubkey: string) =>
    typeof mentions === "boolean" ? mentions : mentions.includes(pubkey);
  return (
    <section
      className={styles.mentionRecipients}
      aria-label={
        unique.every((item) => mentioned(item.pubkey))
          ? "Explicit mentions"
          : "Sending to"
      }
    >
      {unique.map((recipient) => {
        const profile = profiles.get(recipient.pubkey);
        const mention = mentioned(recipient.pubkey);
        return (
          <IconButton
            key={recipient.pubkey}
            type="button"
            size="toolbar"
            ref={enter}
            data-mention-recipient=""
            data-avatar-shape={
              agentPubkeys.has(recipient.pubkey) ? "squircle" : "circle"
            }
            title={`Remove ${mention ? "explicit mention of " : ""}${recipient.name} (${recipient.pubkey.slice(0, 8)})`}
            aria-label={`Remove ${mention ? "mention" : "agent"} ${recipient.name} ${recipient.pubkey}`}
            disabled={disabled}
            onClick={() => remove(recipient.pubkey)}
            icon={
              <span
                className={styles.mentionRecipientArtwork}
                data-avatar-shape={
                  agentPubkeys.has(recipient.pubkey) ? "squircle" : "circle"
                }
                aria-hidden="true"
              >
                <Avatar
                  alt=""
                  fallback={recipient.name}
                  src={avatarMedia(profile?.picture, session.media)}
                  size="small"
                  shape={
                    agentPubkeys.has(recipient.pubkey) ? "squircle" : "circle"
                  }
                />
                <span className={styles.mentionRecipientRemove}>
                  <XIcon size={16} />
                </span>
              </span>
            }
          />
        );
      })}
    </section>
  );
}
