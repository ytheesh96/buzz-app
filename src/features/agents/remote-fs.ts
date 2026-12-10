import { freezeArray } from "../../shared/freeze-array";
import {
  machineConnection,
  MachineRpcError,
  type MachineTarget,
} from "./machine-connection";
import type { RemoteMachine, RemoteMachineStatus } from "./remote-machines";

/** buzz-host's `fs.list`/`fs.read`/`fs.mkdir` RPCs. */

export type RemoteFsEntryKind = "dir" | "file" | "symlink" | "other";
export type RemoteFsTargetKind = "dir" | "file" | "other";

export type RemoteFsEntry = Readonly<{
  name: string;
  path: string;
  displayPath: string;
  kind: RemoteFsEntryKind;
  targetKind: RemoteFsTargetKind | null;
  size: number;
  mtimeMs: number;
  hidden: boolean;
  isGitRepo: boolean;
}>;

export type RemoteFsListResult = Readonly<{
  path: string;
  displayPath: string;
  home: string;
  parent: string | null;
  parentDisplay: string | null;
  truncated: boolean;
  entries: readonly RemoteFsEntry[];
}>;

export type RemoteFsReadResult = Readonly<{
  path: string;
  displayPath: string;
  name: string;
  size: number;
  mtimeMs: number;
  mimeType: string;
  encoding: "utf8" | "base64" | "binary";
  isBinary: boolean;
  isImage: boolean;
  truncated: boolean;
  content: string | null;
}>;

export type RemoteFsListParams = Readonly<{
  path?: string | undefined;
  dirsOnly?: boolean | undefined;
  showHidden?: boolean | undefined;
  limit?: number | undefined;
}>;

export type RemoteFsReadParams = Readonly<{
  path: string;
  maxBytes?: number | undefined;
}>;

export type RemoteFsRequestOptions = Readonly<{
  signal?: AbortSignal | undefined;
  timeoutMs?: number | undefined;
}>;

export type RemoteFsMkdirParams = Readonly<{
  path: string;
  recursive?: boolean | undefined;
}>;

export type RemoteFsMkdirResult = Readonly<{
  path: string;
  displayPath: string;
  name: string;
  kind: "dir";
  mtimeMs: number;
}>;

type RemoteFsMethod = "fs.list" | "fs.read" | "fs.mkdir";

/** The fields the RPC needs from a configured machine. */
export type RemoteFsMachine = MachineTarget;

export type RemotePathCrumb = Readonly<{ label: string; path: string }>;

/** Breadcrumb segments for a host display path (`~/dev/app` or `/home/dev`). */
export function remotePathCrumbs(
  displayPath: string,
): readonly RemotePathCrumb[] {
  const parts = displayPath.split("/").filter(Boolean);
  if (displayPath.startsWith("~/")) {
    const result: RemotePathCrumb[] = [{ label: "~", path: "~" }];
    let next = "~";
    for (const part of parts.slice(1)) {
      next += `/${part}`;
      result.push({ label: part, path: next });
    }
    return result;
  }
  const result: RemotePathCrumb[] = [{ label: "/", path: "/" }];
  let next = "";
  for (const part of parts) {
    next += `/${part}`;
    result.push({ label: part, path: next });
  }
  return result;
}

export const REMOTE_FS_UNSUPPORTED_MESSAGE =
  "Update buzz-host on this machine to browse files.";

/** A machine that answers `hello` without the `fs` capability. */
export class RemoteFsUnsupportedError extends Error {
  constructor(message = REMOTE_FS_UNSUPPORTED_MESSAGE) {
    super(message);
    this.name = "RemoteFsUnsupportedError";
  }
}

export function isRemoteFsUnsupported(error: unknown): boolean {
  return (
    error instanceof RemoteFsUnsupportedError ||
    (error instanceof Error && error.name === "RemoteFsUnsupportedError")
  );
}

/**
 * Joins a child name onto a directory path, handling trailing slashes and the
 * `~` home alias.
 */
export function joinRemotePath(dirDisplayOrAbs: string, name: string): string {
  const dir = dirDisplayOrAbs.trim().replace(/[\\/]+$/, "");
  const part = name.trim().replace(/^[\\/]+/, "");
  if (!part) return dir || "/";
  if (!dir || dir === "/") return `/${part}`;
  return `${dir}/${part}`;
}

const REQUEST_TIMEOUT_MS = 15_000;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function entryKind(value: unknown): RemoteFsEntryKind {
  return value === "dir" || value === "file" || value === "symlink"
    ? value
    : "other";
}

function targetKind(value: unknown): RemoteFsTargetKind | null {
  return value === "dir" || value === "file" || value === "other"
    ? value
    : null;
}

function invalid(what: string): Error {
  return new Error(`buzz-host returned an invalid ${what}.`);
}

function parseEntry(raw: unknown): RemoteFsEntry | undefined {
  const entry = record(raw);
  if (!entry) return undefined;
  const name = text(entry.name);
  const path = text(entry.path);
  if (!name || !path) return undefined;
  return Object.freeze({
    name,
    path,
    displayPath: text(entry.displayPath) ?? path,
    kind: entryKind(entry.kind),
    targetKind: targetKind(entry.targetKind),
    size: finiteNumber(entry.size) ?? 0,
    mtimeMs: finiteNumber(entry.mtimeMs) ?? 0,
    hidden: entry.hidden === true,
    isGitRepo: entry.isGitRepo === true,
  });
}

function parseListResult(raw: unknown): RemoteFsListResult {
  const result = record(raw);
  const path = text(result?.path);
  if (!result || !path) throw invalid("file listing");
  const rawEntries = result.entries;
  if (!Array.isArray(rawEntries)) throw invalid("file listing");
  const parent = text(result.parent);
  const parentDisplay = text(result.parentDisplay);
  return Object.freeze({
    path,
    displayPath: text(result.displayPath) ?? path,
    home: text(result.home) ?? "~",
    parent: parent ?? null,
    parentDisplay: parentDisplay ?? null,
    truncated: result.truncated === true,
    entries: freezeArray(
      rawEntries
        .map(parseEntry)
        .filter((entry): entry is RemoteFsEntry => entry !== undefined),
    ),
  });
}

function parseReadResult(raw: unknown): RemoteFsReadResult {
  const result = record(raw);
  const path = text(result?.path);
  if (!result || !path) throw invalid("file read");
  const encoding =
    result.encoding === "base64" || result.encoding === "binary"
      ? result.encoding
      : "utf8";
  return Object.freeze({
    path,
    displayPath: text(result.displayPath) ?? path,
    name: text(result.name) ?? path.split("/").at(-1) ?? path,
    size: finiteNumber(result.size) ?? 0,
    mtimeMs: finiteNumber(result.mtimeMs) ?? 0,
    mimeType: text(result.mimeType) ?? "application/octet-stream",
    encoding,
    isBinary: result.isBinary === true,
    isImage: result.isImage === true,
    truncated: result.truncated === true,
    content: typeof result.content === "string" ? result.content : null,
  });
}

function parseMkdirResult(raw: unknown): RemoteFsMkdirResult {
  const result = record(raw);
  const path = text(result?.path);
  if (!result || !path) throw invalid("directory creation");
  return Object.freeze({
    path,
    displayPath: text(result.displayPath) ?? path,
    name: text(result.name) ?? path.split("/").at(-1) ?? path,
    kind: "dir" as const,
    mtimeMs: finiteNumber(result.mtimeMs) ?? 0,
  });
}

async function callRemote<T>(
  machine: RemoteFsMachine,
  method: RemoteFsMethod,
  params: Record<string, unknown>,
  parse: (raw: unknown) => T,
  { signal, timeoutMs = REQUEST_TIMEOUT_MS }: RemoteFsRequestOptions,
): Promise<T> {
  let result: unknown;
  try {
    result = await machineConnection(machine).call(method, params, {
      signal,
      timeoutMs,
      retry: method !== "fs.mkdir",
    });
  } catch (error) {
    if (
      error instanceof MachineRpcError &&
      /unknown method|method not found|not permitted for guest accounts/i.test(
        error.message,
      )
    )
      throw new RemoteFsUnsupportedError();
    throw error;
  }
  return parse(result);
}

/** Lists one directory on a machine, read-only. */
export function listRemoteDirectory(
  machine: RemoteFsMachine,
  params: RemoteFsListParams = {},
  options: RemoteFsRequestOptions = {},
): Promise<RemoteFsListResult> {
  const payload: Record<string, unknown> = {};
  if (params.path !== undefined) payload.path = params.path;
  if (params.dirsOnly !== undefined) payload.dirsOnly = params.dirsOnly;
  if (params.showHidden !== undefined) payload.showHidden = params.showHidden;
  if (params.limit !== undefined) payload.limit = params.limit;
  return callRemote(machine, "fs.list", payload, parseListResult, options);
}

/** Reads one file on a machine, read-only and bounded by the host's budget. */
export function readRemoteFile(
  machine: RemoteFsMachine,
  params: RemoteFsReadParams,
  options: RemoteFsRequestOptions = {},
): Promise<RemoteFsReadResult> {
  const payload: Record<string, unknown> = { path: params.path };
  if (params.maxBytes !== undefined) payload.maxBytes = params.maxBytes;
  return callRemote(machine, "fs.read", payload, parseReadResult, options);
}

/** Creates a directory. Rejects with `ALREADY_EXISTS:` when the path exists. */
export function mkdirRemoteDirectory(
  machine: RemoteFsMachine,
  params: RemoteFsMkdirParams,
  options: RemoteFsRequestOptions = {},
): Promise<RemoteFsMkdirResult> {
  const payload: Record<string, unknown> = { path: params.path };
  if (params.recursive !== undefined) payload.recursive = params.recursive;
  return callRemote(machine, "fs.mkdir", payload, parseMkdirResult, options);
}

/**
 * Configured machines whose files this device may browse: admin machines,
 * guest machines (their sandboxed home), and manual machines not yet known.
 * Online machines come first so a picker opens on the machine that will
 * answer.
 */
export function browsableRemoteMachines(
  machines: readonly RemoteMachine[],
  statuses: Readonly<Record<string, RemoteMachineStatus>> = {},
): readonly RemoteMachine[] {
  const rank = (machine: RemoteMachine) => {
    const state = statuses[machine.id]?.state;
    return state === "online" ? 0 : state === "offline" ? 2 : 1;
  };
  return freezeArray(
    machines
      .map((machine, index) => ({
        machine,
        index,
        rank: rank(machine),
      }))
      .filter(
        (
          entry,
        ): entry is { machine: RemoteMachine; index: number; rank: number } =>
          entry.rank !== undefined,
      )
      .sort((a, b) => a.rank - b.rank || a.index - b.index)
      .map(({ machine }) => machine),
  );
}
