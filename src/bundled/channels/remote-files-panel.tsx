import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { Context } from "@deepseek-ai/cordis";
import type {
  ChannelLauncherProps,
  PanelProps,
} from "../../features/panels/service";
import { usePanelTabTitle } from "../../features/panels/PanelWorkspace";
import {
  activeMachineIdSnapshot,
  useRemoteAgentHosts,
  useRemoteMachines,
  useRemoteMachineStatuses,
  type RemoteMachine,
} from "../../features/agents/remote-machines";
import {
  browsableRemoteMachines,
  isRemoteFsUnsupported,
  listRemoteDirectory,
  readRemoteFile,
  REMOTE_FS_UNSUPPORTED_MESSAGE,
  remotePathCrumbs,
  type RemoteFsEntry,
  type RemoteFsListResult,
  type RemoteFsReadResult,
} from "../../features/agents/remote-fs";
import {
  readWorkspace,
  workspaceCanvas,
  workspaceDirectories,
} from "../../features/solo/workspace";
import { useListedChannel } from "../../features/relay/listed-channel";
import { canvasReadOnly } from "../../features/channel-templates/capability";
import {
  MarkdownDocument,
  MarkdownSource,
  sharedComponents,
} from "../../features/markdown/MarkdownDocument";
import {
  DOCUMENT_PROFILE,
  fitsDocumentRenderBudget,
} from "../../features/markdown/document-profile";
import {
  ArrowUpIcon,
  ArrowsClockwiseIcon,
  CaretRightIcon,
  CloudOffIcon,
  CopyIcon,
  FileCodeIcon,
  FileTextIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  FolderSimpleIcon,
  GitBranchIcon,
  ImageIcon,
  MonitorIcon,
  XIcon,
} from "../../shared/design-system/icons";
import { Badge } from "../../shared/design-system/ui/Badge";
import { Button } from "../../shared/design-system/ui/Button";
import { EmptyState } from "../../shared/design-system/ui/EmptyState";
import { IconButton } from "../../shared/design-system/ui/IconButton";
import { Input } from "../../shared/design-system/ui/Input";
import { Select } from "../../shared/design-system/ui/Select";
import { Switch } from "../../shared/design-system/ui/Switch";
import { useToastNotification } from "../../shared/design-system/ui/Toast";
import { writeClipboardText } from "../../shared/clipboard";
import styles from "./RemoteFilesPanel.module.css";

type Listing = Readonly<{
  path: string;
  displayPath: string;
  parent: string | null;
  entries: readonly RemoteFsEntry[];
  truncated: boolean;
}>;

type CanvasHead = Readonly<{ id?: string; content: string }>;

const FILES_TARGET = "buzz.files";
const MAX_PREVIEW_LINES = 4_000;
const MAX_WORKSPACE_FOLDERS = 20;

function message(reason: unknown) {
  return reason instanceof Error ? reason.message : String(reason);
}

function isDirectory(entry: RemoteFsEntry) {
  return entry.kind === "dir" || entry.targetKind === "dir";
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

function parentPath(path: string): string {
  return path.slice(0, path.lastIndexOf("/")) || "/";
}

function baseName(path: string): string {
  return path.split("/").filter(Boolean).at(-1) ?? path;
}

function CodePreview({ content }: { content: string }) {
  const lines = content.split("\n");
  const shown = lines.slice(0, MAX_PREVIEW_LINES);
  return (
    <>
      <div className={styles.code}>
        {shown.map((line, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: line numbers are the identity.
          <div key={index} className={styles.codeLine}>
            <span className={styles.lineNumber} aria-hidden="true">
              {index + 1}
            </span>
            <span className={styles.lineText}>{line || " "}</span>
          </div>
        ))}
      </div>
      {lines.length > MAX_PREVIEW_LINES && (
        <p className={styles.status}>
          Showing the first {MAX_PREVIEW_LINES} lines.
        </p>
      )}
    </>
  );
}

function sortEntries(entries: readonly RemoteFsEntry[]) {
  return [...entries].sort((a, b) => {
    const directory = Number(isDirectory(b)) - Number(isDirectory(a));
    if (directory) return directory;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });
}

function folderFor(content: string): string[] {
  try {
    return readWorkspace(content).folders;
  } catch {
    return workspaceDirectories(content);
  }
}

function FilePreview({
  entry,
  result,
  loading,
  error,
  unsupported,
  onRetry,
  onClose,
}: {
  entry: RemoteFsEntry;
  result: RemoteFsReadResult | undefined;
  loading: boolean;
  error: string;
  unsupported: boolean;
  onRetry(): void;
  onClose(): void;
}) {
  const [raw, setRaw] = useState(false);
  const notify = useToastNotification();
  const name = entry.name;
  const markdown = /\.mdx?$/i.test(name);
  const content = result?.content ?? "";
  const copy = (value: string, label: string) => {
    void writeClipboardText(value).then(
      () => notify(`${label} copied`, "success"),
      () => notify(`Couldn't copy ${label.toLowerCase()}`, "error"),
    );
  };
  return (
    <div className={styles.preview}>
      <header className={styles.previewHeader}>
        <div className={styles.previewIdentity}>
          <span className={styles.rowName} title={entry.displayPath}>
            {name}
          </span>
          <span className={`${styles.path} ${styles.previewFolder}`}>
            {parentPath(entry.displayPath)}
          </span>
        </div>
        <div className={styles.previewActions}>
          {markdown &&
            result &&
            !result.isBinary &&
            result.content !== null && (
              <Button
                variant="subtle"
                size="sm"
                aria-pressed={raw}
                onClick={() => setRaw((value) => !value)}
              >
                {raw ? "Preview" : "Raw"}
              </Button>
            )}
          <IconButton
            variant="ghost"
            size="sm"
            aria-label="Copy path"
            title="Copy path"
            icon={<CopyIcon size={16} aria-hidden="true" />}
            onClick={() => copy(entry.displayPath, "Path")}
          />
          <IconButton
            variant="ghost"
            size="sm"
            aria-label="Copy contents"
            title="Copy contents"
            icon={<FileTextIcon size={16} aria-hidden="true" />}
            disabled={!result?.content || result.isImage}
            onClick={() => copy(content, "Contents")}
          />
          <IconButton
            variant="ghost"
            size="sm"
            aria-label="Close preview"
            title="Close preview"
            icon={<XIcon size={16} aria-hidden="true" />}
            onClick={onClose}
          />
        </div>
      </header>
      <div className={styles.previewBody}>
        {loading && (
          <p role="status" className={styles.status}>
            Loading file…
          </p>
        )}
        {error && !unsupported && (
          <div role="alert" className={styles.status}>
            <span>{error}</span>{" "}
            <Button variant="outline" size="sm" onClick={onRetry}>
              Try again
            </Button>
          </div>
        )}
        {unsupported && (
          <EmptyState
            icon={<FileTextIcon size={20} aria-hidden="true" />}
            title="Files are unavailable"
            description={REMOTE_FS_UNSUPPORTED_MESSAGE}
            action={
              <Button variant="outline" size="sm" onClick={onRetry}>
                Try again
              </Button>
            }
          />
        )}
        {result?.truncated && (
          <p className={styles.status}>
            This file is too large to show in full. Only the beginning is shown.
          </p>
        )}
        {result &&
          !error &&
          (result.isImage && result.encoding === "base64" && content ? (
            <img
              className={styles.image}
              src={`data:${result.mimeType};base64,${content}`}
              alt={result.name}
            />
          ) : result.isBinary || result.content === null ? (
            <EmptyState
              icon={<FileTextIcon size={20} aria-hidden="true" />}
              title="Binary file"
              description={`${formatSize(result.size)} · ${result.mimeType}`}
              frame="none"
            />
          ) : markdown && !raw ? (
            fitsDocumentRenderBudget(content) ? (
              <MarkdownDocument
                content={content}
                profile={DOCUMENT_PROFILE}
                components={sharedComponents}
                capabilities={{ copy: true }}
                scale="document"
              />
            ) : (
              <MarkdownSource content={content} />
            )
          ) : (
            <CodePreview content={content} />
          ))}
      </div>
    </div>
  );
}

// One element keeps the tab identity stable across renders.
const tabIcon = <FolderOpenIcon size="1rem" />;

export function registerRemoteFiles(ctx: Context) {
  function Launcher({ toggle, pressed }: ChannelLauncherProps) {
    const machines = useRemoteMachines();
    const statuses = useRemoteMachineStatuses();
    // No machines is the only reason to hide; an unreachable one keeps the
    // button, and the panel says what is wrong.
    if (!machines.length) return null;
    const states = machines.map(({ id }) => statuses[id]?.state);
    const title = states.includes("online")
      ? "Files"
      : states.every((state) => state === "offline")
        ? machines.length === 1
          ? `Files (${machines[0]?.name} is offline)`
          : "Files (all machines are offline)"
        : states.includes("checking")
          ? "Files (connecting…)"
          : "Files";
    return (
      <IconButton
        size="toolbar"
        icon={<FolderOpenIcon size={16} aria-hidden="true" />}
        aria-label="Toggle files"
        title={title}
        aria-expanded={pressed}
        onClick={(event) => {
          event.currentTarget.focus();
          toggle(FILES_TARGET);
        }}
      />
    );
  }

  function Panel({ channelContext }: PanelProps) {
    usePanelTabTitle("Files", tabIcon);
    const state = useSyncExternalStore(ctx.relay.subscribe, ctx.relay.snapshot);
    const machines = useRemoteMachines();
    const statuses = useRemoteMachineStatuses();
    const hosts = useRemoteAgentHosts();
    const browsable = useMemo(
      () => browsableRemoteMachines(machines, statuses),
      [machines, statuses],
    );
    const channelId = channelContext?.channelId;
    const session = state.status === "ready" ? state.session : undefined;
    const scope = state.status === "ready" ? state.scope : undefined;
    const channel = session?.channels
      .list()
      .channels.find(({ id }) => id === channelId);
    const membersKey = channel?.members?.join(",") ?? "";
    const canvasWritable = !useListedChannel(
      state.status === "ready" ? state.session.channels : undefined,
      channelId,
      canvasReadOnly,
    );
    const [machineId, setMachineId] = useState("");
    const [roots, setRoots] = useState<readonly string[] | undefined>();
    const [root, setRoot] = useState("~");
    const [showHidden, setShowHidden] = useState(false);
    const [filter, setFilter] = useState("");
    const [listing, setListing] = useState<Listing | undefined>();
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState("");
    const [unsupported, setUnsupported] = useState(false);
    const [previewEntry, setPreviewEntry] = useState<
      RemoteFsEntry | undefined
    >();
    const [previewResult, setPreviewResult] = useState<
      RemoteFsReadResult | undefined
    >();
    const [previewLoading, setPreviewLoading] = useState(false);
    const [previewError, setPreviewError] = useState("");
    const [previewUnsupported, setPreviewUnsupported] = useState(false);
    const [addingFolder, setAddingFolder] = useState(false);
    const [addFolderError, setAddFolderError] = useState("");
    const request = useRef(0);
    const abort = useRef<AbortController | undefined>(undefined);
    const previewRequest = useRef(0);
    const previewAbort = useRef<AbortController | undefined>(undefined);
    const listingRef = useRef<Listing | undefined>(undefined);
    const [crumbsNode, setCrumbsNode] = useState<HTMLElement | null>(null);
    const crumbsPinned = useRef(true);
    const machine = machineId
      ? browsable.find(({ id }) => id === machineId)
      : undefined;
    const openMachineId = machine?.id;
    const machineState = machine && statuses[machine.id]?.state;
    const notify = useToastNotification();
    const machineRef = useRef<RemoteMachine | undefined>(machine);
    machineRef.current = machine;
    const showHiddenRef = useRef(showHidden);
    showHiddenRef.current = showHidden;
    const sessionRef = useRef(session);
    sessionRef.current = session;
    const [canvasHead, setCanvasHead] = useState<CanvasHead | undefined>();
    const canvasHeadRef = useRef<CanvasHead | undefined>(canvasHead);
    canvasHeadRef.current = canvasHead;
    const rootsRef = useRef<readonly string[] | undefined>(roots);
    rootsRef.current = roots;

    const syncCrumbs = useCallback(
      (pinEnd: boolean) => {
        if (!crumbsNode) return;
        if (pinEnd) {
          crumbsNode.scrollLeft = Math.max(
            0,
            crumbsNode.scrollWidth - crumbsNode.clientWidth,
          );
        }
        const start = crumbsNode.scrollLeft > 1;
        const end =
          crumbsNode.scrollLeft + crumbsNode.clientWidth <
          crumbsNode.scrollWidth - 1;
        crumbsNode.toggleAttribute("data-overflow-start", start);
        crumbsNode.toggleAttribute("data-overflow-end", end);
      },
      [crumbsNode],
    );

    const displayPath = listing?.displayPath;
    useLayoutEffect(() => {
      if (!crumbsNode || !displayPath) return;
      crumbsPinned.current = true;
      syncCrumbs(true);
    }, [crumbsNode, displayPath, syncCrumbs]);

    useLayoutEffect(() => {
      if (!crumbsNode || typeof ResizeObserver !== "function") return;
      const observer = new ResizeObserver(() => {
        syncCrumbs(crumbsPinned.current);
      });
      observer.observe(crumbsNode);
      return () => observer.disconnect();
    }, [crumbsNode, syncCrumbs]);

    useEffect(() => {
      setMachineId((current) => {
        if (current && browsable.some(({ id }) => id === current))
          return current;
        for (const member of membersKey ? membersKey.split(",") : []) {
          const mapped = hosts[member.toLowerCase()];
          if (mapped && browsable.some(({ id }) => id === mapped))
            return mapped;
        }
        const active = activeMachineIdSnapshot();
        if (active && browsable.some(({ id }) => id === active)) return active;
        return browsable[0]?.id ?? "";
      });
      // The member key changes with the chat's roster and the machine map.
    }, [browsable, hosts, membersKey]);

    // The chat's Canvas names its workspace folders; a hand-edited block still
    // names the directories its agent may work in.
    useEffect(() => {
      if (!session || !channelId) return;
      let alive = true;
      void session.canvas.read(channelId).then(
        (head) => {
          if (!alive) return;
          setCanvasHead(
            head ? { id: head.id, content: head.content } : undefined,
          );
          setRoots(folderFor(head?.content ?? ""));
        },
        () => {
          if (alive) setRoots([]);
        },
      );
      return () => {
        alive = false;
      };
    }, [session, channelId]);

    const load = useCallback(async (path?: string, keepPreview = false) => {
      const target = machineRef.current;
      if (!target) return;
      const generation = ++request.current;
      abort.current?.abort();
      const controller = new AbortController();
      abort.current = controller;
      setLoading(true);
      setError("");
      setUnsupported(false);
      if (!keepPreview) {
        previewRequest.current += 1;
        previewAbort.current?.abort();
        setPreviewEntry(undefined);
        setPreviewResult(undefined);
        setPreviewError("");
        setPreviewUnsupported(false);
        setPreviewLoading(false);
      }
      try {
        const result: RemoteFsListResult = await listRemoteDirectory(
          target,
          {
            ...(path ? { path } : {}),
            showHidden: showHiddenRef.current,
          },
          { signal: controller.signal },
        );
        if (generation !== request.current) return;
        const next: Listing = {
          path: result.path,
          displayPath: result.displayPath,
          parent: result.parent,
          entries: result.entries,
          truncated: result.truncated,
        };
        listingRef.current = next;
        setListing(next);
        setFilter("");
      } catch (reason) {
        if (generation !== request.current) return;
        if (reason instanceof Error && reason.name === "AbortError") return;
        setUnsupported(isRemoteFsUnsupported(reason));
        setError(message(reason));
      } finally {
        if (generation === request.current) setLoading(false);
      }
    }, []);

    // Start at the chat's first workspace folder, or home when it has none.
    // Waiting for the Canvas read avoids loading home first, then the folder.
    // Keyed on whether the Canvas has been read, not its contents, so adding a
    // folder to the workspace does not navigate away from the current listing.
    const rootsReady = roots !== undefined;
    // Keyed on the machine's id: every heartbeat replaces its record, which must
    // not close the open file.
    useEffect(() => {
      if (!openMachineId || !rootsReady) return;
      const start = rootsRef.current?.[0] ?? "~";
      setRoot(start);
      listingRef.current = undefined;
      setListing(undefined);
      void load(start);
    }, [openMachineId, rootsReady, load]);

    // A machine that comes back loads without pressing Try again.
    const failed = useRef(false);
    failed.current = !!error && !unsupported;
    const retryPath = useRef(root);
    retryPath.current = listing?.path ?? root;
    useEffect(() => {
      if (machineState === "online" && failed.current)
        void load(retryPath.current, true);
    }, [machineState, load]);

    const lastShowHidden = useRef(showHidden);
    useEffect(() => {
      if (lastShowHidden.current === showHidden) return;
      lastShowHidden.current = showHidden;
      void load(listingRef.current?.path ?? root, true);
    }, [showHidden, root, load]);

    useEffect(
      () => () => {
        request.current += 1;
        abort.current?.abort();
        previewRequest.current += 1;
        previewAbort.current?.abort();
      },
      [],
    );

    const clearPreview = () => {
      previewRequest.current += 1;
      previewAbort.current?.abort();
      setPreviewEntry(undefined);
      setPreviewResult(undefined);
      setPreviewError("");
      setPreviewUnsupported(false);
      setPreviewLoading(false);
    };

    const openFile = (entry: RemoteFsEntry) => {
      const target = machineRef.current;
      if (!target) return;
      const generation = ++previewRequest.current;
      previewAbort.current?.abort();
      const controller = new AbortController();
      previewAbort.current = controller;
      setPreviewEntry(entry);
      setPreviewResult(undefined);
      setPreviewError("");
      setPreviewUnsupported(false);
      setPreviewLoading(true);
      void readRemoteFile(
        target,
        { path: entry.path },
        { signal: controller.signal },
      ).then(
        (result) => {
          if (generation !== previewRequest.current) return;
          setPreviewResult(result);
          setPreviewLoading(false);
        },
        (reason) => {
          if (generation !== previewRequest.current) return;
          if (reason instanceof Error && reason.name === "AbortError") return;
          setPreviewUnsupported(isRemoteFsUnsupported(reason));
          setPreviewError(message(reason));
          setPreviewLoading(false);
        },
      );
    };

    const retryPreview = () => {
      if (previewEntry) openFile(previewEntry);
    };

    const navigate = (path: string) => {
      if (!path.trim()) return;
      void load(path.trim());
    };

    const addFolderToWorkspace = async (path: string) => {
      const currentSession = sessionRef.current;
      const head = canvasHeadRef.current;
      if (!currentSession || !channelId) return;
      const existing = rootsRef.current ?? [];
      if (existing.includes(path)) return;
      if (existing.length >= MAX_WORKSPACE_FOLDERS) {
        setAddFolderError(
          `This chat already has the maximum of ${MAX_WORKSPACE_FOLDERS} workspace folders.`,
        );
        return;
      }
      setAddingFolder(true);
      setAddFolderError("");
      try {
        const workspace = readWorkspace(head?.content ?? "");
        const content = workspaceCanvas({
          ...workspace,
          folders: [...workspace.folders, path],
        });
        const event = await currentSession.canvas.save(
          channelId,
          content,
          head?.id,
        );
        setCanvasHead({
          id: event.id,
          content: event.content,
        });
        setRoots(folderFor(event.content));
        notify(`Added ${path} to chat workspace`, "success");
      } catch (reason) {
        setAddFolderError(message(reason));
      } finally {
        setAddingFolder(false);
      }
    };

    const folder = filter.trim().toLowerCase();
    const entries = sortEntries(
      (listing?.entries ?? []).filter(
        (entry) =>
          !folder ||
          entry.name.toLowerCase().includes(folder) ||
          entry.displayPath.toLowerCase().includes(folder),
      ),
    );

    if (
      !channelContext ||
      !session ||
      (state.status === "ready" && scope !== channelContext.scope)
    ) {
      return (
        <p role="status" className={styles.status}>
          Files are unavailable while the connection recovers.
        </p>
      );
    }

    if (!browsable.length) {
      return (
        <div className={styles.panel}>
          <EmptyState
            icon={<MonitorIcon size={20} aria-hidden="true" />}
            title="No remote machines"
            description="Connect a machine that runs buzz-host to browse its files here."
          />
        </div>
      );
    }

    const currentInWorkspace = listing
      ? (roots ?? []).includes(listing.displayPath)
      : false;
    const crumbs = listing ? remotePathCrumbs(listing.displayPath) : [];
    const offline = machineState === "offline";
    const folders = (roots ?? []).filter((path) => path !== "~");
    const location = listing?.displayPath ?? root;
    const retry = () => void load(listing?.path ?? root, true);

    return (
      <div className={styles.panel}>
        {(browsable.length > 1 || folders.length > 0) && (
          <div className={styles.roots}>
            {browsable.length > 1 && (
              <Select
                label="Machine"
                variant="compact"
                value={machine?.id ?? ""}
                groups={[
                  {
                    label: "Machines",
                    options: browsable.map((candidate) => ({
                      value: candidate.id,
                      label: candidate.name,
                      description:
                        statuses[candidate.id]?.state === "offline"
                          ? "Offline"
                          : undefined,
                    })),
                  },
                ]}
                onValueChange={setMachineId}
              />
            )}
            {folders.length > 0 && (
              // A shortcut: the path below says where the list is now.
              <Select
                label="Folder"
                variant="compact"
                value={
                  location === "~" || folders.includes(location) ? location : ""
                }
                placeholder="Go to folder"
                groups={[
                  {
                    label: "Chat workspace",
                    options: folders.map((path) => ({
                      value: path,
                      label: baseName(path),
                      description: path,
                    })),
                  },
                  {
                    label: "Machine",
                    options: [{ value: "~", label: "Home" }],
                  },
                ]}
                onValueChange={navigate}
              />
            )}
          </div>
        )}
        <div
          className={styles.body}
          data-preview={previewEntry ? "true" : "false"}
        >
          <div className={styles.directory}>
            <div className={styles.toolbar}>
              <IconButton
                variant="ghost"
                size="sm"
                aria-label="Go up"
                title="Go up"
                icon={<ArrowUpIcon size={16} aria-hidden="true" />}
                disabled={!listing?.parent || loading}
                onClick={() => {
                  if (listing?.parent) navigate(listing.parent);
                }}
              />
              <nav
                ref={setCrumbsNode}
                className={styles.crumbs}
                aria-label="Folder path"
                onScroll={() => {
                  if (!crumbsNode) return;
                  crumbsPinned.current =
                    crumbsNode.scrollLeft + crumbsNode.clientWidth >=
                    crumbsNode.scrollWidth - 1;
                  syncCrumbs(false);
                }}
              >
                {crumbs.map((crumb, index) => (
                  <span key={crumb.path} className={styles.crumb}>
                    {index > 0 && (
                      <CaretRightIcon
                        size={12}
                        aria-hidden="true"
                        className={styles.separator}
                      />
                    )}
                    <Button
                      variant="link"
                      size="inline"
                      title={crumb.path}
                      aria-current={
                        index === crumbs.length - 1 ? "location" : undefined
                      }
                      onClick={() => navigate(crumb.path)}
                    >
                      {crumb.label}
                    </Button>
                  </span>
                ))}
              </nav>
              <div className={styles.toolbarActions}>
                <IconButton
                  variant="ghost"
                  size="sm"
                  aria-label={
                    currentInWorkspace
                      ? "Already in chat workspace"
                      : "Add this folder to chat workspace"
                  }
                  title={
                    currentInWorkspace
                      ? "Already in chat workspace"
                      : "Add this folder to chat workspace"
                  }
                  icon={<FolderPlusIcon size={16} aria-hidden="true" />}
                  disabled={
                    !listing ||
                    loading ||
                    addingFolder ||
                    currentInWorkspace ||
                    !canvasWritable
                  }
                  onClick={() => {
                    if (listing) void addFolderToWorkspace(listing.displayPath);
                  }}
                />
                <IconButton
                  variant="ghost"
                  size="sm"
                  aria-label="Copy path"
                  title="Copy path"
                  icon={<CopyIcon size={16} aria-hidden="true" />}
                  disabled={!listing}
                  onClick={() => {
                    if (!listing) return;
                    void writeClipboardText(listing.displayPath).then(
                      () => notify("Path copied", "success"),
                      () => notify("Couldn't copy path", "error"),
                    );
                  }}
                />
                <IconButton
                  variant="ghost"
                  size="sm"
                  aria-label="Refresh"
                  title="Refresh"
                  icon={<ArrowsClockwiseIcon size={16} aria-hidden="true" />}
                  disabled={loading}
                  onClick={() => void load(listing?.path, true)}
                />
              </div>
            </div>
            <div className={styles.options}>
              <div className={styles.filter}>
                <Input
                  aria-label="Filter files"
                  controlSize="sm"
                  value={filter}
                  placeholder="Filter files"
                  onChange={(event) => setFilter(event.target.value)}
                />
              </div>
              <Switch
                label="Show hidden"
                checked={showHidden}
                onCheckedChange={setShowHidden}
              />
            </div>
            {addFolderError && (
              <p role="alert" className={styles.status}>
                {addFolderError}
              </p>
            )}
            {loading && (
              <p role="status" className={styles.status}>
                {listing || machineState === "online"
                  ? "Loading files…"
                  : `Connecting to ${machine?.name}…`}
              </p>
            )}
            {error && !unsupported && listing && (
              <div role="alert" className={styles.error}>
                <span>{error}</span>
                <Button variant="outline" size="sm" onClick={retry}>
                  Try again
                </Button>
              </div>
            )}
            {error && !unsupported && !listing && (
              <div role="alert">
                <EmptyState
                  icon={
                    offline ? (
                      <CloudOffIcon size={20} aria-hidden="true" />
                    ) : (
                      <FolderOpenIcon size={20} aria-hidden="true" />
                    )
                  }
                  title={
                    offline
                      ? `${machine?.name} is offline`
                      : "Couldn't load files"
                  }
                  description={
                    offline
                      ? "Its files appear here when it comes back online."
                      : error
                  }
                  action={
                    <Button variant="outline" size="sm" onClick={retry}>
                      Try again
                    </Button>
                  }
                  frame="none"
                />
              </div>
            )}
            {unsupported && (
              <EmptyState
                icon={<FolderOpenIcon size={20} aria-hidden="true" />}
                title="Files are unavailable"
                description={REMOTE_FS_UNSUPPORTED_MESSAGE}
                action={
                  <Button variant="outline" size="sm" onClick={retry}>
                    Try again
                  </Button>
                }
                frame="none"
              />
            )}
            <div className={styles.list}>
              {listing && entries.length === 0 && !unsupported && (
                <EmptyState
                  icon={<FolderSimpleIcon size={20} aria-hidden="true" />}
                  title={folder ? "No matching files" : "This folder is empty"}
                  description={folder ? "Try a different filter." : undefined}
                  action={
                    folder ? (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => setFilter("")}
                      >
                        Clear filter
                      </Button>
                    ) : undefined
                  }
                  frame="none"
                />
              )}
              {!unsupported &&
                entries.map((entry) => {
                  const directory = isDirectory(entry);
                  const inWorkspace = (roots ?? []).includes(entry.displayPath);
                  return (
                    <Button
                      key={entry.path}
                      variant="quiet"
                      size="row"
                      aria-current={
                        previewEntry?.path === entry.path ? "true" : undefined
                      }
                      onClick={() => {
                        if (directory) navigate(entry.displayPath);
                        else openFile(entry);
                      }}
                      title={entry.displayPath}
                    >
                      <span className={styles.row}>
                        {directory ? (
                          <FolderSimpleIcon size={16} aria-hidden="true" />
                        ) : entry.name.match(/\.(mdx?|txt)$/i) ? (
                          <FileTextIcon size={16} aria-hidden="true" />
                        ) : /\.(png|jpe?g|gif|webp|svg|avif|ico)$/i.test(
                            entry.name,
                          ) ? (
                          <ImageIcon size={16} aria-hidden="true" />
                        ) : (
                          <FileCodeIcon size={16} aria-hidden="true" />
                        )}
                        <span className={styles.rowName}>{entry.name}</span>
                        {entry.isGitRepo && (
                          <Badge>
                            <GitBranchIcon size={12} aria-hidden="true" /> Git
                          </Badge>
                        )}
                        {directory && inWorkspace && (
                          <Badge>
                            <FolderPlusIcon size={12} aria-hidden="true" />
                            In workspace
                          </Badge>
                        )}
                        {!directory && (
                          <span className={styles.meta}>
                            {formatSize(entry.size)}
                          </span>
                        )}
                      </span>
                    </Button>
                  );
                })}
              {listing?.truncated && (
                <p className={styles.status}>
                  This folder has too many items to show them all.
                </p>
              )}
            </div>
          </div>
          {previewEntry && (
            <FilePreview
              key={previewEntry.path}
              entry={previewEntry}
              result={previewResult}
              loading={previewLoading}
              error={previewError}
              unsupported={previewUnsupported}
              onRetry={retryPreview}
              onClose={clearPreview}
            />
          )}
        </div>
      </div>
    );
  }

  ctx.panels.register({
    id: "files",
    title: "Files",
    matches: () => false,
    channelPlacement: "tab",
    channelLauncher: Launcher,
    component: Panel,
  });
}
