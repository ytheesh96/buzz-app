import { useMemo, type CSSProperties, type ReactNode } from "react";
import { MessagePreviewLink } from "../conversation/MessagePreviewLink";
import type { Navigation } from "../navigation/controller";
import { CollapsibleMessage } from "./CollapsibleMessage";
import { DetailsMessage } from "./DetailsMessage";
import { messagePreview } from "./message-preview";
import styles from "./Messages.module.css";
import { MessageBody } from "../conversation/MessageBody";
import type { ConversationExtensions } from "../conversation/contracts";
import { MessageMarkdown } from "./MessageMarkdown";
import type { MessageRowProps } from "./MessageRow";
import { useReferenceDirectory } from "./ReferenceText";

/** A message's body alone, as its row would draw it, for plugin surfaces
 * such as table cells: no avatar, byline, bubble, actions or reactions. */
export type MessageBodyProps = Pick<
  MessageRowProps,
  | "row"
  | "session"
  | "scope"
  | "participantProfiles"
  | "media"
  | "onOpenLink"
  | "canOpenLink"
> & {
  /** Host-only Markdown with native links, inert mention avatars and masked
   * spoilers. No message media or plugin renderers. Requires MessageBody.supportsPreview === true. */
  preview?: true | undefined;
  /** Clamps the ordinary body only. */
  lines?: number | undefined;
  /** With preview and MessageBody.supportsCollapsiblePreview, let Buzz
   * expand long messages and details in place. Supply a scrollable surface
   * so folding can bring the opening back into view. */
  collapsible?: true | undefined;
};

const noMedia = () => undefined;

export function PluginMessageBody({
  row,
  session,
  scope,
  participantProfiles,
  media,
  onOpenLink,
  canOpenLink,
  lines,
  preview,
  collapsible,
  extensions,
  navigation,
}: MessageBodyProps & {
  extensions: ConversationExtensions;
  navigation?: Navigation | undefined;
}) {
  const directory = useReferenceDirectory(session, participantProfiles);
  const projection = useMemo(
    () => (preview ? messagePreview(row, collapsible) : undefined),
    [preview, row, collapsible],
  );
  if (projection !== undefined) {
    const link = (url: string, label: ReactNode) => (
      <MessagePreviewLink
        url={url}
        session={session}
        scope={scope}
        navigation={navigation}
        onOpenLink={onOpenLink}
        canOpenLink={canOpenLink}
      >
        {label}
      </MessagePreviewLink>
    );
    const render = (part: MessageBodyProps["row"]) => (
      <MessageMarkdown
        row={part}
        directory={directory}
        session={session}
        scope={session?.scope ?? scope}
        participantProfiles={participantProfiles}
        media={noMedia}
        mentionMedia={media}
        onOpenLink={onOpenLink}
        interactive={false}
        previewLink={link}
      />
    );
    if (typeof projection === "string")
      return (
        <div className={styles.previewBody}>
          <div className={styles.plainText}>{projection}</div>
        </div>
      );
    const body = (
      <div
        className={styles.previewBody}
        data-collapsible={collapsible || undefined}
      >
        {projection.body && render(projection.body)}
        {projection.quote && (
          <blockquote>
            <span className="text-label-sm">Forwarded message</span>
            {render(projection.quote)}
          </blockquote>
        )}
      </div>
    );
    if (!collapsible) return body;
    if (row.audience === "details")
      return (
        <DetailsMessage
          key={row.id}
          messageId={row.id}
          preview={body}
          expandOnClick={false}
          scrollOnFold
        />
      );
    return (
      <CollapsibleMessage key={row.id} expandLabel="Show more" scrollOnFold>
        {body}
      </CollapsibleMessage>
    );
  }
  const markdown = (
    <MessageMarkdown
      row={row}
      directory={directory}
      session={session}
      scope={scope}
      extensions={extensions}
      media={media}
      onOpenLink={onOpenLink}
      canOpenLink={canOpenLink}
      participantProfiles={participantProfiles}
    />
  );
  // The legacy box model is the one every engine clamps across block children.
  // Line clamping skips tables, code blocks and plugin cards, so the height is
  // capped as well: the lines of message text and the body's top margin.
  // Messages.module.css drops the gaps between blocks so the cap holds them.
  const clamp: CSSProperties | undefined =
    lines && lines > 0
      ? {
          display: "-webkit-box",
          WebkitBoxOrient: "vertical",
          WebkitLineClamp: Math.floor(lines),
          maxHeight: `calc(${Math.floor(lines)} * var(--text-message) * var(--text-message--line-height) + var(--space-1))`,
          overflow: "hidden",
        }
      : undefined;
  return (
    <div style={clamp} data-clamped={clamp ? "" : undefined}>
      {extensions.messages ? (
        <MessageBody registry={extensions.messages} message={row}>
          {markdown}
        </MessageBody>
      ) : (
        markdown
      )}
    </div>
  );
}
