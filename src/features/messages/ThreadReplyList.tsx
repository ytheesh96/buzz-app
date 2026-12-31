import {
  type Dispatch,
  memo,
  type ReactNode,
  type Ref,
  type RefObject,
  type SetStateAction,
  useCallback,
} from "react";
import type {
  ConversationExtensions,
  ConversationKind,
} from "../conversation/contracts";
import type { ChannelMessage, Profile } from "../relay/contracts";
import type { RelaySession } from "../relay/session";
import { ActivityExpansion } from "./ActivityExpansion";
import { ActivityGroupPreview } from "./ActivityGroupPreview";
import type {
  ActivityPresentation,
  useStableRowActivity,
} from "./activity-presentation";
import type { DetailsState } from "./DetailsMessage";
import { GutterMarkRun, type GutterRunArrivalProps } from "./GutterMarkRun";
import { MessageRow, type MessageLinkOrigin } from "./MessageRow";
import styles from "./Messages.module.css";
import { DayDivider } from "./MessageTimestamp";
import type { MinimizedMessages } from "./minimized-messages";
import { RelayedRunPreview } from "./RelayedRunPreview";
import { ReplyBranch, type ReplyBranchProps } from "./ReplyBranch";
import { ReplySummary } from "./ReplySummary";
import type {
  ThreadCommitOptions,
  ThreadScrollController,
} from "./thread-virtualizer/controller";
import type {
  ThreadLayoutModel,
  ThreadReplyItem,
} from "./thread-virtualizer/types";
import { ThreadVirtualReplyList } from "./thread-virtualizer/use-thread-virtualizer";
import { readingPositioned } from "./use-reading";

/** Full-thread panel features (folded runs, reply targeting, work anchors). */
export type ThreadPanelListConfig = Readonly<{
  scroller: RefObject<HTMLElement | null>;
  minimized: MinimizedMessages;
  kept: ReadonlySet<string>;
  openRelays: ReadonlySet<string>;
  onRelayOpenChange: (id: string, open: boolean) => void;
  onOpenRelay: (id: string) => void;
  toggleActivity: (ids: readonly string[]) => void;
  groupToggle: (group: ActivityPresentation) => () => void;
  arrivalFor: (runId: string | undefined) => GutterRunArrivalProps | undefined;
  openViewLink: (url: string) => boolean;
  selectedMessageId: string;
  selectedHistoryRef: Ref<HTMLDivElement>;
  rowRef: (item: ThreadReplyItem) => Ref<HTMLLIElement> | undefined;
  localOnly?: boolean | undefined;
  conversationKind?: ConversationKind | undefined;
  lastMessageId?: string | undefined;
  onReply?: ((id: string) => void) | undefined;
  getThreadRoot?: (() => ChannelMessage | undefined) | undefined;
  anchoredAgents?: readonly string[] | undefined;
  workAnchorRows?: ReadonlySet<string> | undefined;
  onExpandDetails?: (() => void) | undefined;
  onAutoOpenDetails?: ((id: string) => void) | undefined;
  canOpenLink?: ((target: string) => boolean) | undefined;
}>;

export type ThreadReplyListProps = {
  controller: ThreadScrollController;
  model: ThreadLayoutModel;
  byId: ReadonlyMap<string, ThreadReplyItem>;
  totalCount: number;
  pins: ReadonlySet<string>;
  active: boolean;
  commitOptions?: ThreadCommitOptions | undefined;
  listRef: RefObject<HTMLOListElement | null>;
  onCommitted?: (() => void) | undefined;
  session: RelaySession;
  scope: string;
  extensions?: ConversationExtensions | undefined;
  profiles: ReadonlyMap<string, Profile>;
  agentPubkeys: ReadonlySet<string>;
  resolveName: (pubkey: string, fallback: string) => string;
  stableActivity: ReturnType<typeof useStableRowActivity>;
  expanded: ReadonlySet<string>;
  setExpanded: Dispatch<SetStateAction<ReadonlySet<string>>>;
  keepRowMounted: (id: string) => () => void;
  /** Present for full threads that fold activity, relayed, and gutter runs. */
  panel?: ThreadPanelListConfig | undefined;
  smallAvatar?: boolean | undefined;
  getMessageProps?:
    | ((item: ThreadReplyItem) => ReplyBranchProps["messageProps"])
    | undefined;
  onOpenLink: (url: string, origin?: MessageLinkOrigin) => boolean;
  onOpenMediaReview?:
    | ((
        messageId: string,
        attachment: ChannelMessage["attachments"][number],
        seconds: number,
        hasComments?: boolean,
        attachments?: ChannelMessage["attachments"],
      ) => void)
    | undefined;
  mediaTime?:
    | ((row: ChannelMessage) => ((seconds: number) => void) | undefined)
    | undefined;
  detailsState?: Map<string, DetailsState> | undefined;
};

/**
 * Shared virtualized reply tree used by both `ThreadPanel` and
 * `MediaReviewViewer`. Owns top-level windowing via `ThreadVirtualReplyList`
 * and recursive `ReplyBranch` / `MessageRow` rendering.
 */
export const ThreadReplyList = memo(function ThreadReplyList({
  controller,
  model,
  byId,
  totalCount,
  pins,
  active,
  commitOptions,
  listRef,
  onCommitted,
  session,
  scope,
  extensions,
  profiles,
  agentPubkeys,
  resolveName,
  stableActivity,
  expanded,
  setExpanded,
  keepRowMounted,
  panel,
  smallAvatar = false,
  getMessageProps,
  onOpenLink,
  onOpenMediaReview,
  mediaTime,
  detailsState,
}: ThreadReplyListProps) {
  const renderItemContent = useCallback(
    function renderItem(item: ThreadReplyItem): ReactNode {
      const {
        row,
        depth,
        continuation,
        previousOwnsSurface,
        stackNext,
        day,
        unreadLine,
        unreadAfter,
        previousId,
        nextId,
        orphanNote,
        descendants,
        unreadCount,
        openHistory,
        group,
        activityContainer,
        presentation,
        requestRows,
        children,
      } = item;
      const localOnly = panel?.localOnly;
      const unreadLabel = unreadCount
        ? `${unreadCount} new in available replies`
        : undefined;
      const renderMessage = (
        entry: ChannelMessage,
        inside = false,
        branchSummary?: ReactNode,
      ) => {
        const recordedActivity = presentation.byRow.get(entry.id);
        const requestId = presentation.replyRequests.get(entry.id);
        const rowMediaTime = mediaTime?.(entry);
        return (
          <MessageRow
            localOnly={localOnly}
            branchSummary={branchSummary}
            {...(panel && {
              representedAgents: stableActivity.agents(
                entry.id,
                presentation.representedAgents.get(entry.id),
              ),
              repliedAgents: stableActivity.agents(
                `replied:${entry.id}`,
                presentation.repliedAgents.get(entry.id),
              ),
              stoppedRequest: requestId
                ? requestRows.get(requestId)
                : undefined,
              participantProfiles: profiles,
              layout: continuation ? "continuation" : "thread",
            })}
            anchoredAgents={
              panel?.anchoredAgents
                ? stableActivity.agents("anchored", panel.anchoredAgents)
                : undefined
            }
            anchorsWork={panel?.workAnchorRows?.has(entry.id)}
            recordedActivity={stableActivity.activity(
              entry.id,
              recordedActivity,
              inside ? "history" : activityContainer,
            )}
            viewer={session.viewer}
            extensions={localOnly ? undefined : extensions}
            session={localOnly ? undefined : session}
            scope={scope}
            onReply={panel?.onReply}
            row={entry}
            getThreadRoot={panel?.getThreadRoot}
            stackPrevious={inside || continuation}
            previousOwnsSurface={!inside && previousOwnsSurface}
            stackNext={inside || stackNext}
            profile={profiles.get(entry.authorId)}
            agentPubkeys={agentPubkeys}
            media={session.media}
            onOpenLink={onOpenLink}
            canOpenLink={panel?.canOpenLink}
            minimized={panel?.minimized.get(entry.id)}
            keepExpanded={panel?.kept.has(entry.id)}
            relayOpen={panel?.openRelays.has(entry.id)}
            onRelayOpenChange={panel?.onRelayOpenChange}
            day={!inside && day}
            smallAvatar={smallAvatar}
            compactAvatar={!smallAvatar && depth > 0}
            retry={localOnly ? undefined : session.messages.retry}
            keepMounted={keepRowMounted}
            onExpandDetails={panel?.onExpandDetails}
            onAutoOpenDetails={panel?.onAutoOpenDetails}
            detailsState={detailsState}
            latest={!inside && entry.id === panel?.lastMessageId}
            conversationKind={panel?.conversationKind}
            {...(rowMediaTime ? { onMediaTime: rowMediaTime } : {})}
            {...(onOpenMediaReview ? { onOpenMediaReview } : {})}
          />
        );
      };
      const renderHistory = (entry: ChannelMessage) => (
        <div
          ref={
            entry.id === panel?.selectedMessageId
              ? panel.selectedHistoryRef
              : undefined
          }
        >
          {renderMessage(entry, true)}
        </div>
      );
      const toggleGroup = () => panel?.toggleActivity(group?.ids ?? [row.id]);
      // A line that can fold into a group has no work under it, and its
      // expansion clips what it holds, a focus ring at its edge included. Its
      // branch's summary follows the expansion.
      const folds =
        !!panel && (row.audience === "agents" || !!row.relayedFrom?.verified);
      // Any other row places the summary, above the work it started. A row
      // with replies is always shown here: `groups` holds no row that has
      // replies, so such a row is neither hidden nor grouped. Grouping one
      // would hide it: a row that places its summary would take the summary
      // with it, and a line that folds would leave its summary on screen under
      // no message.
      const message = (summary: ReactNode) =>
        panel ? (
          <>
            <ActivityExpansion open={!group} enabled={folds}>
              {renderMessage(row, false, folds ? undefined : summary)}
            </ActivityExpansion>
            {folds && summary}
          </>
        ) : (
          renderMessage(row, false, summary)
        );
      const branchMessageProps = getMessageProps?.(item);
      return (
        <>
          {unreadLine && (
            <div className={styles.newMessages} data-new-messages-boundary>
              <hr className="sr-only select-none" aria-label="New messages" />
              <span className="select-none" aria-hidden="true">
                New messages
              </span>
            </div>
          )}
          {/* Not while the root, or history that may hold the parent, loads. */}
          {orphanNote && (
            <p className={styles.threadNote}>
              Earlier reply unavailable in loaded history.
            </p>
          )}
          {group && panel && (
            <div data-activity-group-id={group.ids[0]}>
              {/* A relayed or gutter run lists its lines without their own dividers. */}
              {day &&
                ("gutter" in group || "relayed" in group || !openHistory) && (
                  <DayDivider createdAt={row.createdAt} />
                )}
              {"gutter" in group ? (
                <GutterMarkRun
                  minimized={panel.minimized}
                  run={group}
                  arrival={panel.arrivalFor(group.ids[0])}
                  renderMembership={() => null}
                  gutterMarks={extensions?.gutterMarks}
                  session={session}
                  profiles={profiles}
                  agentPubkeys={agentPubkeys}
                  viewer={session.viewer}
                  expanded={openHistory}
                  onToggle={toggleGroup}
                  onReveal={(target) => {
                    const element = panel.scroller.current;
                    if (!element) return true;
                    const viewport = element.getBoundingClientRect();
                    const bounds = target.getBoundingClientRect();
                    if (
                      bounds.top < viewport.top ||
                      bounds.bottom > viewport.bottom
                    ) {
                      target.scrollIntoView({
                        block: "nearest",
                        behavior: "instant",
                      });
                      const rowEl =
                        target.closest<HTMLElement>("[data-message-id]") ??
                        target.closest<HTMLElement>("[data-activity-group-id]");
                      controller.adoptNativeScroll(rowEl ?? undefined);
                      readingPositioned(element);
                    }
                    return true;
                  }}
                  renderHistory={(entry) => renderHistory(entry)}
                  onOpenRelay={panel.onOpenRelay}
                  previousId={previousId}
                  nextId={nextId}
                  unreadAfter={unreadAfter}
                  layout="thread"
                />
              ) : "relayed" in group ? (
                <RelayedRunPreview
                  session={session}
                  run={group}
                  renderHistory={renderHistory}
                  profiles={profiles}
                  agentPubkeys={agentPubkeys}
                  media={session.media}
                  expanded={openHistory}
                  onToggle={toggleGroup}
                  extensions={extensions}
                  scope={scope}
                  onOpenLink={panel.openViewLink}
                  layout="thread"
                />
              ) : (
                <ActivityGroupPreview
                  session={session}
                  group={group}
                  openActivity={panel.openViewLink}
                  canOpenActivity={panel.canOpenLink}
                  renderHistory={renderHistory}
                  profiles={profiles}
                  media={session.media}
                  layout="thread"
                  expanded={openHistory}
                  onToggle={panel.groupToggle(group)}
                />
              )}
            </div>
          )}
          <ReplyBranch
            message={message}
            {...(branchMessageProps
              ? { messageProps: branchMessageProps }
              : {})}
            hasReplies={descendants.length > 0}
            layout={continuation ? "continuation" : "thread"}
            label={`View ${descendants.length} ${descendants.length === 1 ? "reply" : "replies"}${unreadLabel ? `. ${unreadLabel}` : ""}`}
            summary={
              <ReplySummary
                count={descendants.length}
                participants={[
                  ...new Set(
                    descendants.map((reply) => reply.authorId).reverse(),
                  ),
                ]}
                profiles={profiles}
                agentPubkeys={agentPubkeys}
                resolveName={resolveName}
                media={session.media}
                unreadLabel={unreadLabel}
                unreadCount={unreadCount}
              />
            }
            depth={depth}
            open={expanded.has(row.id)}
            onExpand={() => {
              controller.dropFollow();
              setExpanded((current) => new Set([...current, row.id]));
            }}
            collapseLabel={`Collapse ${descendants.length} ${descendants.length === 1 ? "reply" : "replies"}`}
            onCollapse={() => {
              controller.dropFollow();
              setExpanded(
                (current) =>
                  new Set([...current].filter((id) => id !== row.id)),
              );
            }}
          >
            {children.length > 0 && (
              <ol className={styles.threadList}>
                {children.map((child) => (
                  <li
                    key={child.id}
                    ref={panel?.rowRef(child)}
                    className={styles.replyItem}
                    data-layout={child.continuation ? "continuation" : "thread"}
                    data-reply-continuation={
                      child.replyContinuation || undefined
                    }
                  >
                    {renderItem(child)}
                  </li>
                ))}
              </ol>
            )}
          </ReplyBranch>
        </>
      );
    },
    [
      panel,
      stableActivity,
      session,
      extensions,
      scope,
      profiles,
      agentPubkeys,
      onOpenLink,
      keepRowMounted,
      detailsState,
      mediaTime,
      onOpenMediaReview,
      controller,
      resolveName,
      expanded,
      setExpanded,
      smallAvatar,
      getMessageProps,
    ],
  );

  return (
    <ThreadVirtualReplyList
      controller={controller}
      model={model}
      byId={byId}
      totalCount={totalCount}
      pins={pins}
      active={active}
      commitOptions={commitOptions}
      listRef={listRef}
      listClassName={styles.threadList}
      itemClassName={styles.replyItem}
      rowRef={panel?.rowRef}
      onCommitted={onCommitted}
      renderUnit={renderItemContent}
    />
  );
});
