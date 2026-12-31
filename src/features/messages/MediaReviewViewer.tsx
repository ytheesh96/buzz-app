import { hostComposerProvenance } from "./mention-draft";
import { MessageLoading } from "./MessageLoading";
import { TypingIndicator } from "./TypingIndicator";
import { workflowLabel } from "../relay/workflow-attribution";
import { MessageEditScope } from "./MessageEditScope";
import { useReviewSidebarMotion } from "./use-review-sidebar-motion";
import { readReviewOrigin } from "./use-review-entrance";
import { VideoPlayer, videoTime } from "./VideoPlayer";
import { useMediaElementSource } from "./use-media-element-source";
import { Checkbox } from "../../shared/design-system/ui/Checkbox";
import { Button } from "../../shared/design-system/ui/Button";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import {
  ChatCircleIcon,
  CaretLeftIcon,
  CaretRightIcon,
} from "../../shared/design-system/icons/index";
import type { ConversationExtensions } from "../conversation/contracts";
import type { Attachment, ChannelMessage } from "../relay/contracts";
import { safeMessageUrl } from "../relay/message-content";
import type { RelaySession } from "../relay/session";
import type { ThreadView } from "../relay/threads";
import { openingFrame } from "../relay/media";
import { compareMessages } from "../relay/message-order";
import { useProfileGeneration, useRowProfiles } from "../relay/react";
import { rowProfileIds } from "../relay/membership";
import { useChannelIdentityNames } from "../identity-names/react";
import { useKnownAgentPubkeys } from "../agents/use-known";
import {
  OverflowBatchContext,
  flushOverflowChecks,
} from "../markdown/code-blocks";
import type { DetailsState } from "./DetailsMessage";
import { MessageComposer } from "./MessageComposer";
import { ImageReviewStage } from "./ImageReviewStage";
import type { MediaBranch } from "./ThreadPanel";
import { replyTree } from "./reply-tree";
import {
  useActivityHistorySnapshot,
  useStableRowActivity,
} from "./activity-presentation";
import { mediaTimeTargets, parseMediaTimeReply } from "./media-timecode";
import { VideoReviewReactions } from "./VideoReviewReactions";
import styles from "./Messages.module.css";
import { MediaReviewFrame } from "./MediaReviewFrame";
import { ReviewAside, ReviewAsideToggle } from "./ReviewViewer";
import { ComposerScopeProvider } from "./composer-overlay";
import { avatarMedia } from "../../shared/avatar-source";
import { LinkThreadTabContext } from "../conversation/LinkLabelContext";
import { ThreadReplyList } from "./ThreadReplyList";
import type { ThreadCommitOptions } from "./thread-virtualizer/controller";
import { messageElement } from "./thread-virtualizer/landmark";
import { projectThreadReplyItems } from "./thread-virtualizer/reply-items";
import type { ThreadReplyItem } from "./thread-virtualizer/types";
import {
  handleThreadScrollKey,
  prepareThreadScrollKey,
  useRowMountPins,
  useThreadVirtualizer,
} from "./thread-virtualizer/use-thread-virtualizer";

type MediaReviewViewerProps = {
  attachment: Attachment;
  initialAttachments?: readonly Attachment[] | undefined;
  extensions?: ConversationExtensions | undefined;
  session: RelaySession;
  scope: string;
  channelId: string;
  channelName: string;
  messageId: string;
  branch?: MediaBranch | undefined;
  initialTime: number;
  hasComments?: boolean;
  restoreFocus?: RefObject<HTMLElement | null>;
  onOpenLink(url: string): boolean;
  close(): void;
};

export function MediaReviewViewer(props: MediaReviewViewerProps) {
  const { session, channelId, messageId, branch } = props;
  const [{ origin, readingAnchor }] = useState(() => {
    const opener =
      props.restoreFocus?.current ??
      (document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null);
    return {
      origin: readReviewOrigin(opener),
      readingAnchor: firstVisibleMessageId(opener),
    };
  });
  const [active, setActive] = useState(() => ({
    attachment: props.attachment,
    initialTime: props.initialTime,
    request: 0,
  }));
  const [view, setView] = useState<ThreadView>();
  const [threadError, setThreadError] = useState<string>();
  useEffect(() => {
    try {
      const owned = session.thread(
        channelId,
        branch?.subthreadId ?? messageId,
        {
          exact: true,
          ...(branch && { subthread: true }),
        },
      );
      setThreadError(undefined);
      setView(owned);
      void owned.refresh(
        branch
          ? { messageId, sourceThreadId: branch.sourceThreadId }
          : undefined,
      );
      return () => owned.dispose();
    } catch (error) {
      setThreadError(String(error));
    }
  }, [session, channelId, messageId, branch]);
  const selectAttachment = useCallback(
    (attachment: Attachment, initialTime: number) =>
      setActive((current) => ({
        attachment,
        initialTime,
        request: current.request + 1,
      })),
    [],
  );
  const activeProps = {
    ...props,
    origin,
    readingAnchor,
    attachment: active.attachment,
    initialTime: active.initialTime,
    selectionRequest: active.request,
    selectAttachment,
  };
  // The review's comment box is its own view's composer, not the page's.
  return (
    <ComposerScopeProvider local>
      <ResolvedReview {...activeProps} view={view} threadError={threadError} />
    </ComposerScopeProvider>
  );
}

/** The reader's place in the conversation the review opens over. */
function firstVisibleMessageId(opener: HTMLElement | null) {
  const scroller = opener?.closest<HTMLElement>("[data-message-scroller]");
  if (!scroller) return undefined;
  const top = scroller.getBoundingClientRect().top;
  return [...scroller.querySelectorAll<HTMLElement>("[data-message-id]")].find(
    (row) => row.getBoundingClientRect().bottom > top,
  )?.dataset.messageId;
}

type ActiveReviewProps = MediaReviewViewerProps & {
  origin: ReturnType<typeof readReviewOrigin>;
  readingAnchor: string | undefined;
  selectionRequest: number;
  selectAttachment(attachment: Attachment, initialTime: number): void;
};

const noThreadSubscription = () => () => {};
const noThreadSnapshot = () => undefined;
const inertOpenLink = () => false;
const stopScrollEvents = [
  "wheel",
  "touchstart",
  "pointerdown",
  "keydown",
  "focusin",
] as const;

function ResolvedReview({
  view,
  threadError,
  ...props
}: ActiveReviewProps & {
  view: ThreadView | undefined;
  threadError: string | undefined;
}) {
  const snapshot = useSyncExternalStore(
    view?.subscribe ?? noThreadSubscription,
    view?.snapshot ?? noThreadSnapshot,
    view?.snapshot ?? noThreadSnapshot,
  );
  // The first page may not prove a deep reply belongs to this branch.
  // Recheck the exact target once with the ancestry the gallery loads.
  const [checking, setChecking] = useState<ThreadView>();
  const needsParents =
    !!props.branch &&
    snapshot?.status === "ready" &&
    snapshot.targetStatus === "unavailable" &&
    snapshot.canLoadMore;
  useEffect(() => {
    if (!view || snapshot?.status !== "ready" || !snapshot.canLoadMore) return;
    if (!needsParents) {
      void view.loadMore();
      return;
    }
    setChecking(view);
    void view
      .loadMore(() => 0)
      .then(async () => {
        const page = view.snapshot();
        if (
          page.status === "ready" &&
          page.targetStatus === "unavailable" &&
          page.root
        )
          await view.retarget(props.messageId, new AbortController().signal);
        setChecking((current) => (current === view ? undefined : current));
      });
  }, [
    view,
    snapshot?.status,
    snapshot?.canLoadMore,
    needsParents,
    props.messageId,
  ]);
  const knownRows = [
    snapshot?.root,
    snapshot?.target,
    ...(snapshot?.replies ?? []),
  ].filter((row): row is ChannelMessage => !!row);
  const attachmentAvailable = knownRows.some((row) =>
    row.attachments.some((item) => item.url === props.attachment.url),
  );
  const resolved = snapshot?.status === "ready" && !snapshot.error;
  const invalidated =
    snapshot?.targetStatus === "unavailable" ||
    (resolved && (!snapshot.root || !attachmentAvailable)) ||
    (!!snapshot?.error &&
      (snapshot.status === "idle" || (snapshot.limited && !knownRows.length)));
  const authoritative =
    resolved &&
    !!snapshot.root &&
    attachmentAvailable &&
    snapshot.targetStatus === "ready";
  // A retry clears the thread's error before it has fresh evidence. Keep an
  // invalidated viewer closed to its opener's stale media until re-admitted.
  const [blockedView, setBlockedView] = useState<ThreadView>();
  if (view && invalidated && blockedView !== view) setBlockedView(view);
  else if (authoritative && blockedView === view) setBlockedView(undefined);
  const galleryAttachments = attachmentAvailable
    ? knownRows.flatMap((row) => row.attachments)
    : props.initialAttachments;
  const pendingProps = { ...props, galleryAttachments };
  if (threadError) return <ReviewShell {...pendingProps} error={threadError} />;
  if (!view || !snapshot) return <ReviewShell {...pendingProps} loading />;
  if (needsParents || checking === view)
    return <ReviewShell {...props} unavailable loading />;
  if (invalidated || (blockedView === view && !authoritative))
    return (
      <ReviewShell
        {...props}
        error={
          snapshot.error ??
          (snapshot.root
            ? "Attachment unavailable."
            : "Original message unavailable.")
        }
        unavailable
        retry={view.refresh}
      />
    );
  if (snapshot.error)
    return (
      <ReviewShell
        {...pendingProps}
        error={snapshot.error}
        retry={view.refresh}
      />
    );
  if (snapshot.status === "loading" || snapshot.status === "idle")
    return <ReviewShell {...pendingProps} loading />;
  if (!snapshot.root)
    return (
      <ReviewShell
        {...props}
        error="Original message unavailable."
        unavailable
        retry={view.refresh}
      />
    );
  const seen = new Set<string>();
  const replies = [snapshot.target, ...snapshot.replies]
    .filter((row): row is NonNullable<typeof row> => {
      if (!row || row.id === snapshot.root?.id || seen.has(row.id))
        return false;
      seen.add(row.id);
      return true;
    })
    .sort(compareMessages);
  const threadRows = [snapshot.root, ...replies];
  return (
    <ReviewShell
      {...props}
      rootId={snapshot.root.id}
      sourceRootId={props.branch ? snapshot.root.threadRootId : undefined}
      editMessages={threadRows}
      replies={replies}
      limited={snapshot.limited}
      timecodesSeekable={props.attachment.kind === "video"}
    />
  );
}

function ReviewShell({
  attachment,
  galleryAttachments = [],
  extensions,
  session,
  scope,
  channelId,
  channelName,
  initialTime,
  hasComments = false,
  origin,
  readingAnchor,
  close,
  onOpenLink,
  rootId,
  sourceRootId,
  replies = [],
  editMessages = [],
  limited = false,
  timecodesSeekable = false,
  loading = false,
  unavailable = false,
  error,
  retry,
  restoreFocus,
  selectAttachment,
  selectionRequest,
}: ActiveReviewProps & {
  galleryAttachments?: readonly Attachment[] | undefined;
  rootId?: string;
  sourceRootId?: string | undefined;
  editMessages?: readonly ChannelMessage[];
  replies?: ReturnType<ThreadView["snapshot"]>["replies"];
  limited?: boolean;
  timecodesSeekable?: boolean;
  loading?: boolean;
  unavailable?: boolean;
  error?: string;
  retry?: () => void | Promise<void>;
}) {
  const source = session.media(attachment.url, undefined, channelId);
  // Listener unavailability is not a playback error the selection resets.
  const sourceUnavailable = useMediaElementSource(
    attachment.kind === "video" ? source : undefined,
  ).unavailable;
  const frame = useRef<HTMLElement>(null);
  const retryThread = () => {
    // Refresh removes Retry while loading; keep keyboard input in the viewer.
    frame.current?.focus({ preventScroll: true });
    void retry?.();
  };
  const video = useRef<HTMLVideoElement>(null);
  const [commentsChoice, setCommentsOpen] = useState<boolean>();
  const [selectedImageUrl, setSelectedImageUrl] = useState(attachment.url);
  const commentsOpen =
    commentsChoice ?? (loading ? hasComments : replies.length > 0 || !!error);
  useEffect(() => {
    if (rootId && !loading)
      setCommentsOpen((choice) => choice ?? replies.length > 0);
  }, [rootId, loading, replies.length]);
  const prepareSidebarMotion = useReviewSidebarMotion(frame, commentsOpen);
  const [commentsMotion, setCommentsMotion] = useState(false);
  const selectionCounter = useRef(0);
  const [selectedComment, setSelectedComment] = useState<{
    id: string;
    attachmentUrl: string;
    request: number;
  }>();
  const [sent, setSent] = useState(0);
  const onSend = useCallback(() => setSent((count) => count + 1), []);
  const profiles = useRowProfiles(session.profiles, replies);
  const [currentTime, setCurrentTime] = useState(initialTime);
  const [includeTime, setIncludeTime] = useState(true);
  const mediaAttachments = useMemo(() => {
    const seen = new Set<string>();
    return [
      ...galleryAttachments,
      ...editMessages.flatMap((row) => row.attachments),
      attachment,
    ].filter(
      (item) =>
        (item.kind === "image" || item.kind === "video") &&
        !!safeMessageUrl(item.url) &&
        !seen.has(item.url) &&
        !!seen.add(item.url),
    );
  }, [attachment, editMessages, galleryAttachments]);
  const targetFor = useMemo(
    () => mediaTimeTargets(editMessages, rootId),
    [editMessages, rootId],
  );
  const timecodeApplies = useCallback(
    (row: ChannelMessage) =>
      targetFor(row, attachment.url)?.attachment.url === attachment.url,
    [targetFor, attachment.url],
  );
  const markers = timecodesSeekable
    ? replies.flatMap((row) => {
        const parsed = parseMediaTimeReply(row.forward?.note ?? row.content);
        if (!parsed || !timecodeApplies(row)) return [];
        const displayId = row.workflowOwnerId ?? row.authorId;
        const profile = profiles.get(displayId);
        const name = profile?.name ?? displayId.slice(0, 10);
        return [
          {
            id: row.id,
            seconds: parsed.anchor.seconds,
            label: parsed.label,
            text: parsed.content,
            author: row.workflowOwnerId ? workflowLabel(name) : name,
            picture: row.workflowOwnerId
              ? undefined
              : avatarMedia(profile?.picture, session.media),
          },
        ];
      })
    : [];
  const mixedGallery =
    mediaAttachments.length > 1 &&
    mediaAttachments.some((item) => item.kind === "video");
  const displayedAttachment =
    !mixedGallery && attachment.kind === "image"
      ? (mediaAttachments.find((item) => item.url === selectedImageUrl) ??
        attachment)
      : attachment;
  const displayedOwner = editMessages.find((row) =>
    row.attachments.some((item) => item.url === displayedAttachment.url),
  );
  if (
    selectedComment &&
    selectedComment.attachmentUrl !== displayedAttachment.url
  )
    setSelectedComment(undefined);
  const activeSelectedComment =
    selectedComment?.attachmentUrl === displayedAttachment.url
      ? selectedComment
      : undefined;
  const mediaTitle =
    displayedAttachment.name?.trim() ||
    (displayedAttachment.kind === "video" ? "Video" : "Image");
  const mediaIndex = mediaAttachments.findIndex(
    (item) => item.url === attachment.url,
  );
  const navigateMedia = (direction: -1 | 1) => {
    const next = mediaAttachments[mediaIndex + direction];
    if (next) {
      video.current?.pause();
      // The stage may unmount and an end-arrow may become disabled.
      // Keep subsequent keyboard events inside the surviving dialog.
      frame.current?.focus({ preventScroll: true });
      selectAttachment(next, 0);
    }
  };
  const [mediaFailed, setMediaFailed] = useState(false);
  // selectionRequest intentionally re-applies a seek when the same URL/time is selected again.
  useEffect(() => {
    void selectionRequest;
    setMediaFailed(false);
    setSelectedImageUrl(attachment.url);
    const seconds = Math.max(0, initialTime);
    const element = video.current;
    if (attachment.kind !== "video" || !element) {
      setCurrentTime(seconds);
      return;
    }
    const apply = () => {
      if (!video.current) return;
      video.current.currentTime = seconds;
      setCurrentTime(video.current.currentTime);
    };
    if (element.readyState >= HTMLMediaElement.HAVE_METADATA) apply();
    else element.addEventListener("loadedmetadata", apply, { once: true });
    return () => element.removeEventListener("loadedmetadata", apply);
  }, [attachment.url, attachment.kind, initialTime, selectionRequest]);
  // Stable: only refs and a state setter, so playback ticks don't reach the list.
  const seek = useCallback((seconds: number) => {
    if (!video.current) return;
    const duration = video.current.duration;
    video.current.currentTime = Math.max(
      0,
      Math.min(seconds, Number.isFinite(duration) ? duration : seconds),
    );
    setCurrentTime(video.current.currentTime);
    video.current.dispatchEvent(new Event("timeupdate"));
    void video.current.play().catch(() => {});
  }, []);
  return (
    <MediaReviewFrame
      title={mediaTitle}
      label={attachment.kind === "video" ? "Video review" : "Image viewer"}
      isVideo={attachment.kind === "video"}
      video={video}
      frame={frame}
      origin={origin}
      canReturnToOrigin={
        selectionRequest === 0 && selectedImageUrl === attachment.url
      }
      commentsOpen={commentsOpen}
      commentsMotion={commentsMotion}
      restoreFocus={restoreFocus}
      close={close}
      navigate={mixedGallery ? navigateMedia : undefined}
      actions={
        <>
          {mixedGallery && (
            <div className={styles.imageReviewSwitcher}>
              <IconButton
                size="compact"
                aria-label="Previous media"
                disabled={mediaIndex <= 0}
                onClick={() => navigateMedia(-1)}
                icon={<CaretLeftIcon size={20} />}
              />
              <span aria-live="polite" aria-atomic="true">
                {mediaIndex + 1} / {mediaAttachments.length}
              </span>
              <IconButton
                size="compact"
                aria-label="Next media"
                disabled={mediaIndex >= mediaAttachments.length - 1}
                onClick={() => navigateMedia(1)}
                icon={<CaretRightIcon size={20} />}
              />
            </div>
          )}
          <ReviewAsideToggle
            open={commentsOpen}
            name="comments"
            onToggle={(pointer) => {
              prepareSidebarMotion(pointer);
              setCommentsMotion(pointer);
              setCommentsOpen(!commentsOpen);
            }}
          />
        </>
      }
      sidebar={
        <ReviewAside
          open={commentsOpen}
          label="Media comments"
          title="Comments"
          icon={<ChatCircleIcon size={20} />}
          actions={
            rootId ? (
              <span className={styles.mediaReviewCommentCount}>
                {replies.length}
              </span>
            ) : undefined
          }
          data-attachment-drop-zone=""
        >
          {rootId && source ? (
            <MessageEditScope>
              <MediaThreadReplies
                key={rootId}
                active={commentsOpen}
                channelId={channelId}
                threadRootId={rootId}
                attachmentOwnerId={
                  displayedOwner?.id !== rootId ? displayedOwner?.id : undefined
                }
                selectedComment={activeSelectedComment}
                sent={sent}
                readingAnchor={readingAnchor}
                replies={replies}
                loadedRows={editMessages}
                limited={limited}
                session={session}
                scope={scope}
                extensions={extensions}
                selectAttachment={selectAttachment}
                canSeekTimecode={timecodeApplies}
                {...(attachment.kind === "video" && timecodesSeekable
                  ? { seek }
                  : {})}
              />
              {attachment.kind === "video" && (
                <div className={styles.mediaReviewTimeOption}>
                  <span>{videoTime(currentTime)}</span>
                  <Checkbox
                    label="Comment at current frame"
                    checked={includeTime}
                    onCheckedChange={setIncludeTime}
                  />
                </div>
              )}
              <div
                className={styles.mediaReviewComposer}
                onFocusCapture={() => {
                  if (attachment.kind === "video") video.current?.pause();
                }}
              >
                <MessageComposer
                  evidenceOwner={hostComposerProvenance}
                  shown={commentsOpen}
                  extensions={extensions}
                  session={session}
                  scope={scope}
                  channelId={channelId}
                  channelName={channelName}
                  threadRootId={rootId}
                  editMessages={editMessages}
                  sourceRootId={sourceRootId}
                  replyParentId={sourceRootId ? rootId : undefined}
                  onSend={onSend}
                  {...(attachment.kind === "video" && includeTime
                    ? {
                        mediaTimeSeconds: currentTime,
                        mediaTargetUrl: attachment.url,
                      }
                    : {})}
                  hideMediaTimeIndicator
                />
              </div>
            </MessageEditScope>
          ) : !error ? (
            <MessageLoading label="Loading comments…" />
          ) : (
            <p className={styles.empty} role="alert">
              {error}
              {retry && !unavailable && (
                <Button size="sm" type="button" onClick={retryThread}>
                  Retry
                </Button>
              )}
            </p>
          )}
        </ReviewAside>
      }
    >
      {(!source &&
        (attachment.kind === "video" || mediaAttachments.length < 2)) ||
      unavailable ||
      sourceUnavailable ||
      mediaFailed ? (
        <p
          className={styles.mediaReviewUnavailable}
          role={error ? "alert" : "status"}
        >
          {error ?? (loading ? "Loading media…" : "Media unavailable")}
          {retry && unavailable && (
            <Button size="sm" type="button" onClick={retryThread}>
              Retry
            </Button>
          )}
        </p>
      ) : attachment.kind === "video" && source ? (
        <VideoPlayer
          key={source}
          attachmentUrl={attachment.url}
          downloadName={attachment.name ?? ""}
          videoRef={video}
          source={source}
          poster={
            (selectionRequest === 0 ? origin?.poster : undefined) ??
            (attachment.previewUrl
              ? session.media(attachment.previewUrl, undefined, channelId)
              : openingFrame(source)?.poster)
          }
          initialTime={initialTime}
          markers={markers}
          onMarker={(id) => {
            selectionCounter.current += 1;
            setSelectedComment({
              id,
              attachmentUrl: displayedAttachment.url,
              request: selectionCounter.current,
            });
            setCommentsOpen(true);
          }}
          onError={() => setMediaFailed(true)}
          onTime={setCurrentTime}
        >
          {rootId && (
            <VideoReviewReactions
              session={session}
              scope={scope}
              channelId={channelId}
              rootId={sourceRootId ?? rootId}
              replyParentId={rootId}
              mediaTargetUrl={attachment.url}
              videoRef={video}
              extensions={extensions}
              onSend={onSend}
            />
          )}
        </VideoPlayer>
      ) : (
        <ImageReviewStage
          key={mixedGallery ? attachment.url : "images"}
          attachments={
            mixedGallery
              ? [attachment]
              : mediaAttachments.filter((item) => item.kind === "image")
          }
          selectedUrl={mixedGallery ? attachment.url : selectedImageUrl}
          select={setSelectedImageUrl}
          media={(url, size) => session.media(url, size, channelId)}
          onOpenLink={onOpenLink}
        />
      )}
    </MediaReviewFrame>
  );
}

const unplaced = {
  id: undefined,
  key: undefined,
  parent: undefined,
  placed: false,
  stopped: false,
};

const MediaThreadReplies = memo(function MediaThreadReplies({
  active,
  channelId,
  threadRootId,
  attachmentOwnerId,
  replies,
  loadedRows,
  selectedComment,
  sent,
  readingAnchor,
  limited,
  session,
  scope,
  extensions,
  seek,
  canSeekTimecode,
  selectAttachment,
}: {
  active: boolean;
  channelId: string;
  threadRootId: string;
  attachmentOwnerId?: string | undefined;
  replies: ReturnType<ThreadView["snapshot"]>["replies"];
  loadedRows: readonly ChannelMessage[];
  selectedComment?: { id: string; request: number } | undefined;
  sent: number;
  readingAnchor: string | undefined;
  limited: boolean;
  session: RelaySession;
  scope: string;
  extensions?: ConversationExtensions | undefined;
  seek?: (seconds: number) => void;
  canSeekTimecode(row: ChannelMessage): boolean;
  selectAttachment(attachment: Attachment, initialTime: number): void;
}) {
  const profiles = useRowProfiles(session.profiles, replies);
  const agentPubkeys = useKnownAgentPubkeys(session, profiles);
  const activitySnapshot = useActivityHistorySnapshot(
    session.agentActivity,
    channelId,
  );
  const stableActivity = useStableRowActivity(replies);
  const resolveName = useChannelIdentityNames(session, channelId);
  const tree = useMemo(
    () => replyTree(replies, threadRootId),
    [replies, threadRootId],
  );
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [detailsState] = useState(() => new Map<string, DetailsState>());
  useLayoutEffect(() => {
    flushOverflowChecks();
  });
  const anchorLoaded = replies.some((row) => row.id === readingAnchor);
  const scroller = useRef<HTMLElement>(null);
  const rowsRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLOListElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  type ScrollPlacement = {
    id: string | undefined;
    key: string | number | undefined;
    parent: string | undefined;
    placed: boolean;
    stopped: boolean;
  };
  const selectionScroll = useRef<ScrollPlacement>({ ...unplaced });
  const anchorScroll = useRef<ScrollPlacement>({ ...unplaced });
  const projection = useMemo(
    () =>
      projectThreadReplyItems({
        rootId: threadRootId,
        loadedRows,
        tree,
        activity: activitySnapshot,
        agents: agentPubkeys,
        expanded,
        foldRuns: false,
      }),
    [threadRootId, loadedRows, tree, activitySnapshot, agentPubkeys, expanded],
  );
  const { pins, keepRowMounted } = useRowMountPins();
  const [landed, setLanded] = useState(false);
  const virtual = useThreadVirtualizer({
    scroller,
    rowsRef,
    listRef,
    endRef,
    projection,
    followBottom: false,
    onLanded: () => setLanded(true),
    // Media without declared dimensions in a selected comment (or an expanded
    // branch) can load after the first scroll and push the comment's bottom
    // below the fold. Keep it in view until reader input, send, or switch.
    onResize: () => {
      const section = scroller.current;
      const state = selectionScroll.current;
      if (!section || !state.placed || state.stopped || !state.id) return;
      const row = messageElement(section, state.id);
      if (!row) return;
      const target = row.closest<HTMLElement>("[data-review-comment]") ?? row;
      target.scrollIntoView?.({ block: "nearest" });
      virtual.controller.adoptNativeScroll(row);
    },
  });
  const { controller, mountedTick, waitForOwner, notifyCommitted } = virtual;
  // Auto-expand each trigger's ancestors as they arrive (owning attachment,
  // reading anchor, or timeline marker) without
  // fighting a manual collapse.
  const revealed = useRef({
    owner: { key: undefined as string | undefined, ids: new Set<string>() },
    anchor: { key: undefined as string | undefined, ids: new Set<string>() },
    selection: { key: undefined as number | undefined, ids: new Set<string>() },
    sent,
  });
  useLayoutEffect(() => {
    const state = revealed.current;
    if (!selectedComment) {
      selectionScroll.current.id = undefined;
      selectionScroll.current.placed = false;
      selectionScroll.current.stopped = true;
    }
    if (state.sent !== sent) {
      state.sent = sent;
      selectionScroll.current.stopped = true;
      anchorScroll.current.stopped = true;
    }
    const next: string[] = [];
    const reveal = <Key extends string | number>(
      track: { key: Key | undefined; ids: Set<string> },
      key: Key | undefined,
      ids: readonly string[],
    ) => {
      if (track.key !== key) {
        track.key = key;
        track.ids = new Set();
      }
      if (key === undefined) return;
      for (const id of ids) {
        if (!track.ids.has(id)) {
          track.ids.add(id);
          next.push(id);
        }
      }
    };
    reveal(
      state.owner,
      attachmentOwnerId,
      attachmentOwnerId
        ? [
            ...tree.ancestors(attachmentOwnerId),
            ...(tree.children.get(attachmentOwnerId)?.length
              ? [attachmentOwnerId]
              : []),
          ]
        : [],
    );
    reveal(
      state.anchor,
      anchorLoaded ? readingAnchor : undefined,
      anchorLoaded && readingAnchor ? tree.ancestors(readingAnchor) : [],
    );
    reveal(
      state.selection,
      selectedComment?.request,
      selectedComment ? tree.ancestors(selectedComment.id) : [],
    );
    if (!next.length) return;
    setExpanded((current) =>
      next.every((id) => current.has(id))
        ? current
        : new Set([...current, ...next]),
    );
  }, [
    attachmentOwnerId,
    readingAnchor,
    anchorLoaded,
    selectedComment,
    sent,
    tree,
  ]);
  const selectedLoaded =
    !!selectedComment && replies.some((row) => row.id === selectedComment.id);
  const selectedParent = selectedComment
    ? tree.parents.get(selectedComment.id)
    : undefined;
  const selectedVisible =
    selectedLoaded &&
    tree.ancestors(selectedComment.id).every((id) => expanded.has(id));
  const anchorParent = readingAnchor
    ? tree.parents.get(readingAnchor)
    : undefined;
  const anchorVisible =
    anchorLoaded &&
    !!readingAnchor &&
    tree.ancestors(readingAnchor).every((id) => expanded.has(id));
  // Any direct reader input in the comments scroller yields anchor and marker
  // scroll ownership back to the reader.
  useEffect(() => {
    const section = scroller.current;
    if (!section) return;
    const stopByUser = () => {
      anchorScroll.current.stopped = true;
      selectionScroll.current.stopped = true;
    };
    for (const type of stopScrollEvents)
      section.addEventListener(type, stopByUser, { passive: true });
    return () => {
      for (const type of stopScrollEvents)
        section.removeEventListener(type, stopByUser);
    };
  }, []);
  // Place either the active video marker selection or the thread's initial
  // reading anchor. Flush pending branch-expansion layout before reading or
  // scrolling so `adoptNativeScroll` does not apply a stale scroll delta after
  // placement. Offscreen owners are jumped into view and re-placed on commit.
  // biome-ignore lint/correctness/useExhaustiveDependencies: mountedTick retries unmounted virtualized owners after commit.
  useLayoutEffect(() => {
    const section = scroller.current;
    if (selectedComment) {
      anchorScroll.current.key = readingAnchor;
      anchorScroll.current.stopped = true;
    }
    const { state, key, id, parent, visible, waitForExpand, align } =
      selectedComment
        ? {
            state: selectionScroll.current,
            key: selectedComment.request,
            id: selectedComment.id,
            parent: selectedParent,
            visible: selectedVisible,
            waitForExpand: selectedLoaded,
            align: "nearest" as const,
          }
        : {
            state: anchorScroll.current,
            key: readingAnchor,
            id: readingAnchor,
            parent: anchorParent,
            visible: anchorVisible,
            waitForExpand: false,
            align: "top" as const,
          };
    if (state.key !== key) {
      Object.assign(state, unplaced, { id, key });
    }
    if (!visible) {
      if (state.placed && state.parent === parent) state.stopped = true;
      if (!waitForExpand) controller.markLanded();
      return;
    }
    if (
      !section ||
      !id ||
      state.stopped ||
      (state.placed && state.parent === parent)
    ) {
      controller.markLanded();
      return;
    }
    controller.flushPending(false);
    const row = messageElement(section, id);
    if (!row) {
      const owner = projection.ownerOf.get(id);
      if (
        owner !== undefined &&
        controller.scrollToOwner(owner, align === "top" ? 0 : "nearest", true)
      ) {
        waitForOwner(owner);
      }
      return;
    }
    const target = row.closest<HTMLElement>("[data-review-comment]") ?? row;
    if (align === "top") {
      section.scrollTop +=
        target.getBoundingClientRect().top -
        section.getBoundingClientRect().top;
    } else {
      target.scrollIntoView?.({ block: "nearest" });
    }
    controller.adoptNativeScroll(row);
    state.parent = parent;
    state.placed = true;
    controller.markLanded();
  }, [
    selectedComment,
    selectedLoaded,
    selectedParent,
    selectedVisible,
    readingAnchor,
    anchorParent,
    anchorVisible,
    projection.ownerOf,
    controller,
    waitForOwner,
    mountedTick,
  ]);
  const authors = [...new Set(replies.flatMap(rowProfileIds))].sort().join(":");
  const profileGeneration = useProfileGeneration(session.profiles);
  useEffect(() => {
    void profileGeneration;
    if (authors)
      void session.profiles
        .ensure(authors.split(":"), "background")
        .catch(() => {});
  }, [session.profiles, authors, profileGeneration]);
  const destinationOwnerId = !landed
    ? (selectedComment?.id ?? (anchorLoaded ? readingAnchor : undefined))
    : undefined;
  const commitOptions = useMemo<ThreadCommitOptions>(
    () => ({ destinationOwnerId }),
    [destinationOwnerId],
  );
  const selectedCommentId = selectedComment?.id;
  const getMessageProps = useCallback(
    (item: ThreadReplyItem) => ({
      className: styles.mediaReviewComment,
      "data-review-comment": item.row.id,
      "data-selected": selectedCommentId === item.row.id || undefined,
      // Row spacing follows this grouping, not the rows drawn inside.
      "data-stack-previous": item.replyContinuation || undefined,
      "data-stack-next": item.stackNext || undefined,
    }),
    [selectedCommentId],
  );
  const handleOpenMediaReview = useCallback(
    (_rowId: string, attachment: Attachment, seconds: number) =>
      selectAttachment(attachment, seconds),
    [selectAttachment],
  );
  const mediaTime = useCallback(
    (row: ChannelMessage) => (seek && canSeekTimecode(row) ? seek : undefined),
    [seek, canSeekTimecode],
  );
  const lastTop = projection.items.at(-1);
  const lastVisible = lastTop?.children.at(-1)?.row ?? lastTop?.row;
  // Comment links stay inert: no host tab opener reaches them behind the review,
  // so mentions render as static names.
  return (
    <LinkThreadTabContext value={undefined}>
      <section
        ref={scroller}
        data-message-scroller
        className={styles.mediaReviewThread}
        aria-label="Media comments"
        onFocus={(event) => {
          const focusedRow =
            event.target.closest<HTMLElement>("[data-message-id]");
          const id = focusedRow?.dataset.messageId;
          controller.setPortalFocus(
            focusedRow && id && !rowsRef.current?.contains(focusedRow)
              ? { id, element: focusedRow }
              : undefined,
          );
        }}
        onScroll={() => {
          if (controller.positioned) controller.flushPending(true);
        }}
        onWheel={() => controller.onReaderInput()}
        onTouchMove={() => controller.onReaderInput()}
        onPointerDown={() => controller.onReaderInput()}
        onKeyDown={(event) => {
          const jump = prepareThreadScrollKey(event, controller);
          handleThreadScrollKey(event, controller, jump);
        }}
      >
        <OverflowBatchContext value={true}>
          <div ref={rowsRef} data-thread-rows="">
            <ThreadReplyList
              controller={controller}
              model={virtual.model}
              byId={virtual.byId}
              totalCount={virtual.totalCount}
              pins={pins}
              active={active}
              commitOptions={commitOptions}
              listRef={listRef}
              onCommitted={notifyCommitted}
              session={session}
              scope={scope}
              extensions={extensions}
              profiles={profiles}
              agentPubkeys={agentPubkeys}
              resolveName={resolveName}
              stableActivity={stableActivity}
              expanded={expanded}
              setExpanded={setExpanded}
              keepRowMounted={keepRowMounted}
              smallAvatar
              getMessageProps={getMessageProps}
              onOpenLink={inertOpenLink}
              onOpenMediaReview={handleOpenMediaReview}
              mediaTime={mediaTime}
              detailsState={detailsState}
            />
            <TypingIndicator
              session={session}
              channelId={channelId}
              threadRootId={threadRootId}
              audience="agents"
              inFlow
              previousAuthor={lastVisible?.authorId}
            />
            {!replies.length && (
              <p className={styles.threadNote}>
                No comments yet. Add the first below.
              </p>
            )}
            {limited && (
              <p className={styles.threadNote}>Thread history limit reached.</p>
            )}
          </div>
        </OverflowBatchContext>
        <div ref={endRef} data-thread-end="" />
      </section>
    </LinkThreadTabContext>
  );
});
