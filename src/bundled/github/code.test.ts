import { afterEach, expect, it, vi } from "vitest";
import {
  PROCESS_LIMIT,
  type HostProcessOptions,
} from "../../features/host/service";
import {
  CODE_FAILURE_KEEP_MS,
  CODE_KEEP_MS,
  createCodeReader,
  MAX_BYTES,
  parseCodeLink,
  type CodeLink,
} from "./code";
import { GhProcessLimit, GhUnavailable, gitHubCli, type GitHubCli } from "./gh";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const base = "https://github.com/example-org/sample";

const successfulProcess = (options?: HostProcessOptions) => {
  let exit!: (code: number | null) => void;
  return {
    write: async () => {},
    end: async () => {
      options?.onStdout?.(
        JSON.stringify({
          data: {
            repository: {
              f0: { byteSize: 3, isBinary: false, text: "ok\n" },
            },
          },
        }),
      );
      exit(0);
    },
    kill: vi.fn(async () => exit(null)),
    exited: new Promise<number | null>((resolve) => {
      exit = resolve;
    }),
  };
};

it("makes room for a waited file read before public fallback", async () => {
  const starts: (HostProcessOptions | undefined)[] = [];
  const spawn = vi.fn(async (_id: string, options?: HostProcessOptions) => {
    starts.push(options);
    if (!options?.makeRoom) throw PROCESS_LIMIT;
    let exit!: (code: number | null) => void;
    return {
      write: async () => {},
      end: async () => {
        options.onStdout?.(
          JSON.stringify({
            data: {
              repository: {
                f0: { byteSize: 3, isBinary: false, text: "ok\n" },
              },
            },
          }),
        );
        exit(0);
      },
      kill: vi.fn(async () => exit(null)),
      exited: new Promise<number | null>((resolve) => {
        exit = resolve;
      }),
    };
  });
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const link = parseCodeLink(`${base}/blob/main/src/a.ts#L1`);
  if (!link) throw new Error("unparsed");
  await expect(
    createCodeReader(gitHubCli({ spawn })).read(link, { waiting: true }),
  ).resolves.toEqual({
    ref: "main",
    path: "src/a.ts",
    text: "ok\n",
  });
  expect(starts).toHaveLength(2);
  expect(starts[0]?.makeRoom).toBeUndefined();
  expect(starts[1]?.makeRoom?.signal).toBeInstanceOf(AbortSignal);
  expect(fetch).not.toHaveBeenCalled();
});

it("uses a public file when a waited read cannot make room", async () => {
  const spawn = vi.fn(async () => {
    throw PROCESS_LIMIT;
  });
  const fetch = vi.fn(async () => new Response("public file\n"));
  vi.stubGlobal("fetch", fetch);
  const reader = createCodeReader(gitHubCli({ spawn }));
  const link = parseCodeLink(`${base}/blob/main/src/a.ts`);
  if (!link) throw new Error("unparsed");

  await expect(reader.read(link, { waiting: true })).resolves.toEqual({
    ref: "main",
    path: "src/a.ts",
    text: "public file\n",
  });
  expect(spawn).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenCalledOnce();
});

it("upgrades an in-flight code card read when a panel joins", async () => {
  const starts: (HostProcessOptions | undefined)[] = [];
  let firstStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    firstStarted = resolve;
  });
  let refuseFirst!: () => void;
  const firstStart = new Promise<never>((_resolve, reject) => {
    refuseFirst = () => reject(PROCESS_LIMIT);
  });
  const spawn = vi.fn(async (_id: string, options?: HostProcessOptions) => {
    starts.push(options);
    if (starts.length === 1) firstStarted();
    if (starts.length === 1) await firstStart;
    if (!options?.makeRoom) throw PROCESS_LIMIT;
    return successfulProcess(options);
  });
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const link = parseCodeLink(`${base}/blob/main/src/a.ts#L1`);
  if (!link) throw new Error("unparsed");
  const reader = createCodeReader(gitHubCli({ spawn }));

  const cardRead = reader.read(link);
  await started;
  expect(spawn).toHaveBeenCalledTimes(1);
  const panelController = new AbortController();
  const panelRead = reader.read(link, {
    waiting: true,
    signal: panelController.signal,
  });
  refuseFirst();

  const [card, panel] = await Promise.all([cardRead, panelRead]);
  expect(card).toEqual({ ref: "main", path: "src/a.ts", text: "ok\n" });
  expect(panel).toEqual(card);
  expect(starts).toHaveLength(2);
  expect(starts[0]?.makeRoom).toBeUndefined();
  expect(starts[1]?.makeRoom?.signal).toBeInstanceOf(AbortSignal);
  expect(fetch).not.toHaveBeenCalled();
  panelController.abort();
});

it("does not ask for room or cache a refusal from an unjoined code card read", async () => {
  const starts: (HostProcessOptions | undefined)[] = [];
  const spawn = vi.fn(async (_id: string, options?: HostProcessOptions) => {
    starts.push(options);
    if (!options?.makeRoom) throw PROCESS_LIMIT;
    let exit!: (code: number | null) => void;
    return {
      write: async () => {},
      end: async () => {
        options.onStdout?.(
          JSON.stringify({
            data: {
              repository: {
                f0: { byteSize: 3, isBinary: false, text: "ok\n" },
              },
            },
          }),
        );
        exit(0);
      },
      kill: vi.fn(async () => exit(null)),
      exited: new Promise<number | null>((resolve) => {
        exit = resolve;
      }),
    };
  });
  const fetch = vi.fn(async () => new Response(null, { status: 404 }));
  vi.stubGlobal("fetch", fetch);
  const link = parseCodeLink(`${base}/blob/main/src/a.ts#L1`);
  if (!link) throw new Error("unparsed");
  const reader = createCodeReader(gitHubCli({ spawn }));
  await expect(reader.read(link)).rejects.toBeInstanceOf(GhProcessLimit);
  await expect(reader.read(link, { waiting: true })).resolves.toEqual({
    ref: "main",
    path: "src/a.ts",
    text: "ok\n",
  });
  expect(starts).toHaveLength(3);
  expect(starts[0]?.makeRoom).toBeUndefined();
  expect(starts[1]?.makeRoom).toBeUndefined();
  expect(starts[2]?.makeRoom?.signal).toBeInstanceOf(AbortSignal);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("keeps asking for room when a code card joins a waited file read", async () => {
  const starts: (HostProcessOptions | undefined)[] = [];
  let firstStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    firstStarted = resolve;
  });
  let refuseFirst!: () => void;
  const firstStart = new Promise<never>((_resolve, reject) => {
    refuseFirst = () => reject(PROCESS_LIMIT);
  });
  const spawn = vi.fn(async (_id: string, options?: HostProcessOptions) => {
    starts.push(options);
    if (starts.length === 1) firstStarted();
    if (starts.length === 1) await firstStart;
    if (!options?.makeRoom) throw PROCESS_LIMIT;
    return successfulProcess(options);
  });
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const link = parseCodeLink(`${base}/blob/main/src/a.ts#L1`);
  if (!link) throw new Error("unparsed");
  const reader = createCodeReader(gitHubCli({ spawn }));

  const panelController = new AbortController();
  const panelRead = reader.read(link, {
    waiting: true,
    signal: panelController.signal,
  });
  await started;
  expect(spawn).toHaveBeenCalledTimes(1);
  const cardRead = reader.read(link);
  refuseFirst();

  const [panel, card] = await Promise.all([panelRead, cardRead]);
  expect(panel).toEqual({ ref: "main", path: "src/a.ts", text: "ok\n" });
  expect(card).toEqual(panel);
  expect(starts).toHaveLength(2);
  expect(starts[0]?.makeRoom).toBeUndefined();
  expect(starts[1]?.makeRoom?.signal).toBeInstanceOf(AbortSignal);
  expect(fetch).not.toHaveBeenCalled();
  panelController.abort();
});

it("loads a public code card at the process limit and retries a private one", async () => {
  const spawn = vi.fn(async () => {
    throw PROCESS_LIMIT;
  });
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(new Response("public file\n"))
    .mockResolvedValue(new Response(null, { status: 404 }));
  vi.stubGlobal("fetch", fetch);
  const reader = createCodeReader(gitHubCli({ spawn }));
  const publicLink = parseCodeLink(`${base}/blob/main/public.ts`);
  const privateLink = parseCodeLink(`${base}/blob/main/private.ts`);
  if (!publicLink || !privateLink) throw new Error("unparsed");

  await expect(reader.read(publicLink)).resolves.toEqual({
    ref: "main",
    path: "public.ts",
    text: "public file\n",
  });
  await expect(reader.read(privateLink)).rejects.toBeInstanceOf(GhProcessLimit);
  await expect(reader.read(privateLink)).rejects.toBeInstanceOf(GhProcessLimit);
  expect(spawn).toHaveBeenCalledTimes(3);
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("stops asking for room when the only code panel closes", async () => {
  let roomSignal: AbortSignal | undefined;
  const spawn = vi.fn(async (_id: string, options?: HostProcessOptions) => {
    if (!options?.makeRoom) throw PROCESS_LIMIT;
    roomSignal = options.makeRoom.signal;
    return new Promise<never>((_resolve, reject) => {
      roomSignal?.addEventListener("abort", () => reject(roomSignal?.reason), {
        once: true,
      });
    });
  });
  const fetch = vi.fn(async () => new Response(null, { status: 404 }));
  vi.stubGlobal("fetch", fetch);
  const reader = createCodeReader(gitHubCli({ spawn }));
  const link = parseCodeLink(`${base}/blob/main/private.ts`);
  if (!link) throw new Error("unparsed");
  const panel = new AbortController();
  const read = reader.read(link, { waiting: true, signal: panel.signal });
  await vi.waitFor(() => expect(roomSignal).toBeInstanceOf(AbortSignal));
  panel.abort(new Error("panel closed"));
  await expect(read).rejects.toBeInstanceOf(GhProcessLimit);
  expect(roomSignal?.aborted).toBe(true);
  expect(fetch).toHaveBeenCalledOnce();
});

it("keeps a code read asking for room while another panel still waits", async () => {
  let roomSignal: AbortSignal | undefined;
  const spawn = vi.fn(async (_id: string, options?: HostProcessOptions) => {
    if (!options?.makeRoom) throw PROCESS_LIMIT;
    roomSignal = options.makeRoom.signal;
    return new Promise<never>((_resolve, reject) => {
      roomSignal?.addEventListener("abort", () => reject(roomSignal?.reason), {
        once: true,
      });
    });
  });
  const fetch = vi.fn(async () => new Response(null, { status: 404 }));
  vi.stubGlobal("fetch", fetch);
  const reader = createCodeReader(gitHubCli({ spawn }));
  const link = parseCodeLink(`${base}/blob/main/private.ts`);
  if (!link) throw new Error("unparsed");
  const first = new AbortController();
  const second = new AbortController();
  const firstRead = reader.read(link, { waiting: true, signal: first.signal });
  await vi.waitFor(() => expect(roomSignal).toBeInstanceOf(AbortSignal));
  const secondRead = reader.read(link, {
    waiting: true,
    signal: second.signal,
  });

  first.abort(new Error("first panel closed"));
  expect(roomSignal?.aborted).toBe(false);
  second.abort(new Error("last panel closed"));
  expect(roomSignal?.aborted).toBe(true);
  await expect(Promise.all([firstRead, secondRead])).rejects.toBeInstanceOf(
    GhProcessLimit,
  );
  expect(fetch).toHaveBeenCalledOnce();
});

it("upgrades a failed public fallback when a panel joins the same code read", async () => {
  const starts: (HostProcessOptions | undefined)[] = [];
  let resolveFetch!: (response: Response) => void;
  let fetchStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    fetchStarted = resolve;
  });
  const spawn = vi.fn(async (_id: string, options?: HostProcessOptions) => {
    starts.push(options);
    if (!options?.makeRoom) throw PROCESS_LIMIT;
    return successfulProcess(options);
  });
  const fetch = vi.fn(
    () =>
      new Promise<Response>((resolve) => {
        resolveFetch = resolve;
        fetchStarted();
      }),
  );
  vi.stubGlobal("fetch", fetch);
  const reader = createCodeReader(gitHubCli({ spawn }));
  const link = parseCodeLink(`${base}/blob/main/private.ts`);
  if (!link) throw new Error("unparsed");
  const cardRead = reader.read(link);
  await started;
  const panel = new AbortController();
  const panelRead = reader.read(link, { waiting: true, signal: panel.signal });
  resolveFetch(new Response(null, { status: 502 }));

  const [card, visible] = await Promise.all([cardRead, panelRead]);
  expect(card).toEqual(visible);
  expect(card.text).toBe("ok\n");
  expect(starts).toHaveLength(3);
  expect(starts[0]?.makeRoom).toBeUndefined();
  expect(starts[1]?.makeRoom).toBeUndefined();
  expect(starts[2]?.makeRoom?.signal).toBeInstanceOf(AbortSignal);
  panel.abort();
});

it("parses file, line and range links", () => {
  expect(parseCodeLink(`${base}/blob/main/src/a.ts`)).toEqual({
    repository: "example-org/sample",
    segments: ["main", "src", "a.ts"],
  });
  expect(parseCodeLink(`${base}/blob/main/src/a.ts#L42`)?.lines).toEqual({
    start: 42,
    end: 42,
  });
  expect(parseCodeLink(`${base}/blob/main/src/a.ts#L42-L60`)?.lines).toEqual({
    start: 42,
    end: 60,
  });
  expect(
    parseCodeLink(`${base}/blob/abc123/src/a%20b.ts?plain=1#L42C3-L60C9`),
  ).toEqual({
    repository: "example-org/sample",
    segments: ["abc123", "src", "a b.ts"],
    lines: { start: 42, end: 60 },
  });
  expect(parseCodeLink(`${base}/blob/main/a.ts#L60-L42`)?.lines).toEqual({
    start: 42,
    end: 60,
  });
});

it.each([
  "https://github.com.example.org/example-org/sample/blob/main/a.ts",
  "https://www.github.com/example-org/sample/blob/main/a.ts",
  "https://user@github.com/example-org/sample/blob/main/a.ts",
  "https://github.com:8443/example-org/sample/blob/main/a.ts",
  "http://github.com/example-org/sample/blob/main/a.ts",
  "https://raw.githubusercontent.com/example-org/sample/main/a.ts",
  `${base}/blob/main`,
  `${base}/tree/main/src`,
  `${base}/pull/7/files#diff-${"0".repeat(64)}R1`,
  `${base}/blob/main/a.ts#readme`,
  `${base}/blob/main/a.ts#L0`,
  `${base}/blob/main/a%2F..%2F..%2Fusers#L1`,
  "not a url",
])("rejects %s", (url) => {
  expect(parseCodeLink(url)).toBeUndefined();
});

it("reads a file with gh, finding where a ref with slashes ends", async () => {
  const gh = vi.fn(
    async (_query: string, variables: Record<string, unknown>) => {
      expect(variables).toEqual({
        owner: "example-org",
        name: "sample",
        e0: "feature:x/src/a.ts",
        e1: "feature/x:src/a.ts",
        e2: "feature/x/src:a.ts",
      });
      return {
        repository: {
          // A folder matches the Blob fragment as an empty object.
          f0: {},
          f1: { byteSize: 9, isBinary: false, text: "const a;\n" },
          f2: null,
        },
      };
    },
  ) as unknown as GitHubCli;
  const link = parseCodeLink(`${base}/blob/feature/x/src/a.ts#L1`);
  if (!link) throw new Error("unparsed");
  await expect(createCodeReader(gh).read(link)).resolves.toEqual({
    ref: "feature/x",
    path: "src/a.ts",
    text: "const a;\n",
  });
  // Branch names with five or more slash-separated segments also resolve.
  const deep = parseCodeLink(`${base}/blob/org/team/user/feat/v1/src/a.ts#L1`);
  if (!deep) throw new Error("unparsed");
  const deepGh = vi.fn(
    async (_query: string, variables: Record<string, unknown>) => ({
      repository: Object.fromEntries(
        Object.entries(variables)
          .filter(([k]) => k.startsWith("e"))
          .map(([k, v]) => [
            `f${k.slice(1)}`,
            v === "org/team/user/feat/v1:src/a.ts"
              ? { byteSize: 4, isBinary: false, text: "ok;\n" }
              : null,
          ]),
      ),
    }),
  ) as unknown as GitHubCli;
  await expect(createCodeReader(deepGh).read(deep)).resolves.toEqual({
    ref: "org/team/user/feat/v1",
    path: "src/a.ts",
    text: "ok;\n",
  });
});

it("refuses files that are too large or binary, and says why a file is missing", async () => {
  const answer = vi.fn();
  const gh = (async () => answer()) as GitHubCli;
  const read = (path: string) => {
    const link = parseCodeLink(`${base}/blob/main/${path}`);
    if (!link) throw new Error("unparsed");
    return createCodeReader(gh).read(link);
  };
  answer.mockReturnValueOnce({
    repository: { f0: { byteSize: MAX_BYTES + 1, isBinary: false, text: "" } },
  });
  await expect(read("big.ts")).rejects.toThrow("too large");
  answer.mockReturnValueOnce({
    repository: { f0: { byteSize: 10, isBinary: true, text: null } },
  });
  await expect(read("image.png")).rejects.toThrow("binary");
  answer.mockReturnValueOnce({ repository: { f0: null } });
  await expect(read("gone.ts")).rejects.toThrow(
    "GitHub couldn’t find this, or your GitHub account can’t see it.",
  );
});

it("reads a file again after a while, a failed one not before a minute, and a missing one not before a found one", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const fetch = vi.fn(async (url: string) =>
    url.includes("gone.ts")
      ? new Response(null, { status: 503 })
      : url.includes("missing.ts")
        ? new Response(null, { status: 404 })
        : new Response("print(1)\n"),
  );
  vi.stubGlobal("fetch", fetch);
  const reader = createCodeReader(undefined);
  const file = parseCodeLink(`${base}/blob/main/a.ts#L1`);
  const gone = parseCodeLink(`${base}/blob/main/gone.ts#L1`);
  const missing = parseCodeLink(`${base}/blob/main/missing.ts#L1`);
  if (!file || !gone || !missing) throw new Error("unparsed");
  await reader.read(file);
  await expect(reader.read(gone)).rejects.toThrow();
  await expect(reader.read(missing)).rejects.toThrow();
  await reader.read(file);
  await expect(reader.read(gone)).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(3);
  vi.advanceTimersByTime(CODE_FAILURE_KEEP_MS);
  await expect(reader.read(gone)).rejects.toThrow();
  await expect(reader.read(missing)).rejects.toThrow();
  await reader.read(file);
  expect(fetch).toHaveBeenCalledTimes(4);
  vi.advanceTimersByTime(CODE_KEEP_MS);
  await reader.read(file);
  await expect(reader.read(missing)).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(6);
});

it("reads public files from the API without gh, and keeps what it read", async () => {
  const fetch = vi.fn(async (url: string) =>
    url.includes("/contents/x/a.ts?ref=feature")
      ? new Response(null, { status: 404 })
      : new Response("print(1)\n"),
  );
  vi.stubGlobal("fetch", fetch);
  const unavailable = vi.fn(async () => {
    throw new GhUnavailable("gh auth login");
  }) as unknown as GitHubCli;
  const reader = createCodeReader(unavailable);
  const link = parseCodeLink(`${base}/blob/feature/x/a.ts#L1`);
  if (!link) throw new Error("unparsed");
  await expect(reader.read(link)).resolves.toEqual({
    ref: "feature/x",
    path: "a.ts",
    text: "print(1)\n",
  });
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    "https://api.github.com/repos/example-org/sample/contents/x/a.ts?ref=feature",
    "https://api.github.com/repos/example-org/sample/contents/a.ts?ref=feature%2Fx",
  ]);
  await reader.read(link);
  expect(fetch).toHaveBeenCalledTimes(2);

  // A large file is refused once it passes the limit, not downloaded whole.
  let pulled = 0;
  fetch.mockResolvedValueOnce(
    new Response(
      new ReadableStream({
        pull(stream) {
          pulled += 1;
          stream.enqueue(new Uint8Array(64 * 1024).fill(97));
          if (pulled === 800) stream.close();
        },
      }),
    ),
  );
  const large = parseCodeLink(`${base}/blob/main/large.json#L1`);
  if (!large) throw new Error("unparsed");
  await expect(createCodeReader(undefined).read(large)).rejects.toThrow(
    "too large",
  );
  expect(pulled).toBeLessThan(10);

  fetch.mockResolvedValue(new Response(null, { status: 404 }));
  const missing = parseCodeLink(`${base}/blob/main/private.ts`);
  if (!missing) throw new Error("unparsed");
  await expect(createCodeReader(undefined).read(missing)).rejects.toThrow(
    "private or unavailable",
  );
  // Without gh, a deep link tries only its first few splits.
  const deep = parseCodeLink(`${base}/blob/a/b/c/d/e/f.ts#L1`);
  if (!deep) throw new Error("unparsed");
  const before = fetch.mock.calls.length;
  await expect(createCodeReader(undefined).read(deep)).rejects.toThrow();
  expect(fetch.mock.calls.length - before).toBe(3);
  fetch.mockResolvedValue(
    new Response(null, {
      status: 403,
      headers: {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(Date.now() / 1000 + 3600),
      },
    }),
  );
  const limited = createCodeReader(undefined);
  await expect(limited.read(missing)).rejects.toThrow("limit was reached");
  // The limit holds the reader's other public reads too.
  const calls = fetch.mock.calls.length;
  await expect(limited.read(link)).rejects.toThrow("limit was reached");
  expect(fetch).toHaveBeenCalledTimes(calls);
});

it("asks for room once for a waited private file at the limit", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(null, { status: 404 })),
  );
  const spawn = vi.fn(
    async (_id: string, _options?: HostProcessOptions): Promise<never> => {
      throw PROCESS_LIMIT;
    },
  );
  const link = parseCodeLink(`${base}/blob/main/private.ts`);
  if (!link) throw new Error("unparsed");
  await expect(
    createCodeReader(gitHubCli({ spawn })).read(link, { waiting: true }),
  ).rejects.toThrow(GhProcessLimit);
  expect(
    spawn.mock.calls.filter(([, options]) => options?.makeRoom),
  ).toHaveLength(1);
});

it("remembers a public rate limit met while gh is at its process limit", async () => {
  const spawn = vi.fn(async () => {
    throw PROCESS_LIMIT;
  });
  const fetch = vi.fn(
    async () =>
      new Response(null, {
        status: 403,
        headers: { "x-ratelimit-remaining": "0" },
      }),
  );
  vi.stubGlobal("fetch", fetch);
  const reader = createCodeReader(gitHubCli({ spawn }));
  const read = (path: string) =>
    reader.read(parseCodeLink(`${base}/blob/main/${path}`) as CodeLink);
  await expect(read("a.ts")).rejects.toBeInstanceOf(GhProcessLimit);
  await expect(read("b.ts")).rejects.toBeInstanceOf(GhProcessLimit);
  expect(fetch).toHaveBeenCalledOnce();
});
