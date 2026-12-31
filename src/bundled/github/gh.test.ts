import { expect, it, vi } from "vitest";
import {
  PROCESS_LIMIT,
  type Host,
  type HostProcessOptions,
} from "../../features/host/service";
import {
  GhProcessLimit,
  GhUnavailable,
  GitHubError,
  gitHubCli,
  gitHubDiff,
  MAX_DIFF_CHARS,
  OutputTooLarge,
  parseAnswer,
} from "./gh";

type HostSpawn = NonNullable<Host["spawn"]>;

it("gives GitHub's data, GitHub's own error, or says gh is unavailable", () => {
  expect(parseAnswer('{"data":{"viewer":{"login":"baxen"}}}', "", 0)).toEqual({
    viewer: { login: "baxen" },
  });
  // gh exits 1 on a GraphQL error, but still prints the reason.
  const refused = () =>
    parseAnswer(
      '{"data":null,"errors":[{"type":"NOT_FOUND","message":"Could not resolve"}]}',
      "gh: Could not resolve",
      1,
    );
  expect(refused).toThrow(GitHubError);
  expect(refused).toThrow(
    expect.objectContaining({
      type: "NOT_FOUND",
      message: "Could not resolve",
    }),
  );
  expect(() =>
    parseAnswer(
      "",
      "To get started with GitHub CLI, please run: gh auth login",
      4,
    ),
  ).toThrow(GhUnavailable);
  expect(() =>
    parseAnswer('{"message":"Bad credentials"}', "gh: HTTP 401", 1),
  ).toThrow(GhUnavailable);
  expect(() => parseAnswer('{"data":null}', "gh: HTTP 502", 1)).toThrow(
    new GitHubError("HTTP 502"),
  );
  // A gateway's error page in place of an answer, when GitHub's deadline
  // passed: GitHub failed, gh did not.
  const timedOut = () =>
    parseAnswer(
      "<html><head><title>504 Gateway Time-out</title></head></html>\n",
      "gh: HTTP 504",
      1,
    );
  expect(timedOut).toThrow(GitHubError);
  expect(timedOut).toThrow("HTTP 504");
  const failed = () =>
    parseAnswer('{"message":"Server Error"}', "gh: Server Error (HTTP 502)", 1);
  expect(failed).toThrow(GitHubError);
  expect(failed).toThrow("Server Error (HTTP 502)");
});

it("writes the request to gh and reads its answer, and has no client without processes", async () => {
  expect(gitHubCli({})).toBeUndefined();
  const writes: string[] = [];
  const spawn = vi.fn(async (_id: string, options?: HostProcessOptions) => {
    let exit!: (code: number) => void;
    return {
      write: async () => {},
      end: async (data = "") => {
        writes.push(data);
        options?.onStdout?.('{"data":');
        options?.onStdout?.('{"ok":true}}');
        exit(0);
      },
      kill: vi.fn(async () => {}),
      exited: new Promise<number | null>((resolve) => {
        exit = resolve;
      }),
    };
  });
  const gh = gitHubCli({ spawn });
  expect(await gh?.("query{viewer{login}}", { a: 1 })).toEqual({ ok: true });
  expect(spawn).toHaveBeenCalledWith("graphql", expect.any(Object));
  expect(JSON.parse(writes[0] ?? "")).toEqual({
    query: "query{viewer{login}}",
    variables: { a: 1 },
  });
});

it("stops gh when the caller gives up", async () => {
  const kill = vi.fn(async () => {});
  let exit!: (code: number | null) => void;
  const spawn = vi.fn(async () => ({
    write: async () => {},
    end: async () => {},
    kill: vi.fn(async () => {
      await kill();
      exit(null);
    }),
    exited: new Promise<number | null>((resolve) => {
      exit = resolve;
    }),
  }));
  const controller = new AbortController();
  const answer = gitHubCli({ spawn })?.("query{}", {}, controller.signal);
  await Promise.resolve();
  await Promise.resolve();
  controller.abort();
  await expect(answer).rejects.toThrow();
  expect(kill).toHaveBeenCalled();
});

it("stops gh at once when the caller gave up while it was starting", async () => {
  const kill = vi.fn(async () => {});
  const end = vi.fn(async () => {});
  let exit!: (code: number | null) => void;
  let started!: (process: Awaited<ReturnType<HostSpawn>>) => void;
  const spawn = vi.fn(
    () =>
      new Promise<Awaited<ReturnType<HostSpawn>>>((resolve) => {
        started = resolve;
      }),
  );
  const controller = new AbortController();
  const answer = gitHubCli({ spawn })?.("query{}", {}, controller.signal);
  controller.abort();
  started({
    write: async () => {},
    end,
    kill: async () => {
      kill();
      exit(null);
    },
    exited: new Promise<number | null>((resolve) => {
      exit = resolve;
    }),
  });
  await expect(answer).rejects.toThrow();
  expect(kill).toHaveBeenCalled();
  expect(end).not.toHaveBeenCalled();
});

it("treats a gh that cannot start as unavailable", async () => {
  const gh = gitHubCli({
    spawn: async () => {
      throw new Error("No such file");
    },
  });
  await expect(gh?.("query{}", {})).rejects.toThrow(GhUnavailable);
});

it("says the host is at its process limit, not that gh is unavailable", async () => {
  const gh = gitHubCli({
    spawn: async () => {
      throw PROCESS_LIMIT;
    },
  });
  await expect(gh?.("query{}", {})).rejects.toThrow(GhProcessLimit);
  await expect(gh?.("query{}", {})).rejects.toThrow(
    "Buzz is running as many programs as it can",
  );
  await expect(gh?.("query{}", {})).rejects.not.toThrow(GhUnavailable);
});

it("does not ask for room when gh is unavailable", async () => {
  const spawn = vi.fn(async () => {
    throw new Error("gh is not installed");
  });
  const room = () => ({ signal: new AbortController().signal });
  const gh = gitHubCli({ spawn });
  await expect(gh?.("query{}", {}, undefined, room)).rejects.toThrow(
    GhUnavailable,
  );
  // No second start, so nothing asked the host for room.
  expect(spawn).toHaveBeenCalledOnce();
});

it("asks the host for room when someone still waits after a refusal", async () => {
  const starts: (HostProcessOptions | undefined)[] = [];
  const spawn = vi.fn(async (_id: string, options?: HostProcessOptions) => {
    starts.push(options);
    if (!options?.makeRoom) throw PROCESS_LIMIT;
    let exit!: (code: number | null) => void;
    return {
      write: async () => {},
      end: async () => {
        options.onStdout?.('{"data":{"ok":true}}');
        exit(0);
      },
      kill: vi.fn(async () => exit(null)),
      exited: new Promise<number | null>((resolve) => {
        exit = resolve;
      }),
    };
  });
  const gh = gitHubCli({ spawn });
  // Someone waits: the first start already asks an idle process to stand
  // down, with the waiter's signal.
  const waited = new AbortController();
  await expect(
    gh?.("query{}", {}, waited.signal, () => ({ signal: waited.signal })),
  ).resolves.toEqual({ ok: true });
  expect(starts).toHaveLength(2);
  expect(starts[0]?.makeRoom).toBeUndefined();
  expect(starts[1]?.makeRoom?.signal).toBe(waited.signal);
  // Nobody waits: the refusal is the limit's, and no room is asked for.
  starts.length = 0;
  await expect(gh?.("query{}", {})).rejects.toThrow(GhProcessLimit);
  expect(starts).toHaveLength(1);
});

it("rechecks the wait after queued room becomes available", async () => {
  const starts: (HostProcessOptions | undefined)[] = [];
  let finish!: () => void;
  const spawn = vi.fn(async (_id: string, options?: HostProcessOptions) => {
    starts.push(options);
    if (!options?.makeRoom) throw PROCESS_LIMIT;
    let exit!: (code: number | null) => void;
    return {
      write: async () => {},
      end: async () => {
        options.onStdout?.('{"data":{"ok":true}}');
        await new Promise<void>((resolve) => {
          finish = () => {
            exit(0);
            resolve();
          };
        });
      },
      kill: vi.fn(async () => {}),
      exited: new Promise<number | null>((resolve) => {
        exit = resolve;
      }),
    };
  });
  const gh = gitHubCli({ spawn });
  const firstSignal = new AbortController().signal;
  const first = gh?.("query{}", {}, undefined, () => ({ signal: firstSignal }));
  await vi.waitFor(() => expect(starts).toHaveLength(2));

  let secondCanWait = true;
  let secondAsked = false;
  const secondSignal = new AbortController().signal;
  const second = gh?.("query{}", {}, undefined, () => {
    secondAsked = true;
    return secondCanWait ? { signal: secondSignal } : undefined;
  });
  await vi.waitFor(() => expect(starts).toHaveLength(3));
  // It has to be queued before the answer changes, or the recheck never runs.
  await vi.waitFor(() => expect(secondAsked).toBe(true));
  secondCanWait = false;
  finish();
  await expect(first).resolves.toEqual({ ok: true });
  await expect(second).rejects.toThrow(GhProcessLimit);
  expect(starts).toHaveLength(3);
});

it("releases cancelled and timed-out queued room retries without starting gh", async () => {
  const releases: (() => void)[] = [];
  const starts: (HostProcessOptions | undefined)[] = [];
  const spawn = vi.fn(async (_id: string, options?: HostProcessOptions) => {
    starts.push(options);
    if (!options?.makeRoom) throw PROCESS_LIMIT;
    let exit!: (code: number | null) => void;
    return {
      write: async () => {},
      end: async () => options.onStdout?.('{"data":{"ok":true}}'),
      kill: vi.fn(async () => exit(null)),
      exited: new Promise<number | null>((resolve) => {
        exit = resolve;
        releases.push(() => resolve(0));
      }),
    };
  });
  const gh = gitHubCli({ spawn });
  const first = gh?.("query{}", {}, undefined, () => ({
    signal: new AbortController().signal,
  }));
  await vi.waitFor(() => expect(starts).toHaveLength(2));

  const cancelled = new AbortController();
  const timedOut = new AbortController();
  const cancelReason = new Error("caller cancelled");
  const second = gh?.("query{}", {}, cancelled.signal, () => ({
    signal: cancelled.signal,
  }));
  const third = gh?.("query{}", {}, timedOut.signal, () => ({
    signal: timedOut.signal,
  }));
  await vi.waitFor(() => expect(starts).toHaveLength(4));
  cancelled.abort(cancelReason);
  timedOut.abort(new DOMException("deadline", "TimeoutError"));

  await expect(second).rejects.toBe(cancelReason);
  await expect(third).rejects.toBeInstanceOf(GhProcessLimit);
  expect(starts).toHaveLength(4);

  releases[0]?.();
  await expect(first).resolves.toEqual({ ok: true });
  expect(starts).toHaveLength(4);
});

function diffSpawn(stdout: readonly string[], code: number, stderr = "") {
  const kill = vi.fn(async () => {});
  const spawn = vi.fn(async (_id: string, options?: HostProcessOptions) => {
    let exit!: (code: number | null) => void;
    const exited = new Promise<number | null>((resolve) => {
      exit = resolve;
    });
    kill.mockImplementation(async () => exit(null));
    return {
      write: async () => {},
      end: async () => {
        for (const piece of stdout) options?.onStdout?.(piece);
        if (stderr) options?.onStderr?.(stderr);
        exit(code);
      },
      kill,
      exited,
    };
  });
  return { spawn, kill };
}

it("reads the diff from the base branch to the head a review names", async () => {
  expect(gitHubDiff({})).toBeUndefined();
  const { spawn } = diffSpawn(["diff --git a/x b/x\n", "@@ -1 +1 @@\n"], 0);
  const diff = gitHubDiff({ spawn });
  expect(
    await diff?.({
      repository: "block/buzz",
      base: "release/1.0",
      head: "abc123",
    }),
  ).toBe("diff --git a/x b/x\n@@ -1 +1 @@\n");
  expect(spawn).toHaveBeenCalledWith("diff", {
    args: ["repos/block/buzz/compare/release/1.0...abc123"],
    onStdout: expect.any(Function),
    onStderr: expect.any(Function),
  });
  await expect(
    diff?.({ repository: "block/buzz", base: "main", head: "HEAD;rm" }),
  ).rejects.toThrow(GitHubError);
});

it("reads a merged pull request's own diff, since its head is in the base by then", async () => {
  const { spawn } = diffSpawn(["diff --git a/x b/x\n"], 0);
  const diff = gitHubDiff({ spawn });
  await diff?.({
    repository: "block/buzz",
    base: "main",
    head: "abc123",
    merged: 42,
  });
  expect(spawn).toHaveBeenCalledWith("diff", {
    args: ["repos/block/buzz/pulls/42"],
    onStdout: expect.any(Function),
    onStderr: expect.any(Function),
  });
  await expect(
    diff?.({
      repository: "block/buzz",
      base: "main",
      head: "abc123",
      merged: 0,
    }),
  ).rejects.toThrow(GitHubError);
});

it("gives GitHub's reason a diff was refused, and stops gh past the size the panel shows", async () => {
  const refused = gitHubDiff(
    diffSpawn(['{"message":"Not Found"}'], 1, "gh: Not Found (HTTP 404)"),
  );
  await expect(
    refused?.({ repository: "block/buzz", base: "main", head: "abc123" }),
  ).rejects.toThrow(new GitHubError("Not Found (HTTP 404)"));
  const escaped = gitHubDiff(
    diffSpawn(
      [],
      1,
      "the response contains terminal escape sequences; pass --allow-escape-sequences to output it anyway",
    ),
  );
  await expect(
    escaped?.({ repository: "block/buzz", base: "main", head: "abc123" }),
  ).rejects.toThrow(GitHubError);
  const signedOut = gitHubDiff(diffSpawn([], 4, "gh auth login"));
  await expect(
    signedOut?.({ repository: "block/buzz", base: "main", head: "abc123" }),
  ).rejects.toThrow(GhUnavailable);
  const { spawn, kill } = diffSpawn(["x".repeat(MAX_DIFF_CHARS), "y"], 0);
  await expect(
    gitHubDiff({ spawn })?.({
      repository: "block/buzz",
      base: "main",
      head: "abc123",
    }),
  ).rejects.toThrow(OutputTooLarge);
  expect(kill).toHaveBeenCalled();
});

/** A process that ends only when `exit` is called, or it is killed. */
function held(options?: HostProcessOptions) {
  let exit!: (code: number | null) => void;
  const exited = new Promise<number | null>((resolve) => {
    exit = resolve;
  });
  const end = vi.fn(async () => {
    options?.onStdout?.('{"data":{"ok":true}}');
  });
  const kill = vi.fn(async () => exit(null));
  return { write: async () => {}, end, kill, exited, exit };
}

it("says a slow gh timed out, not that the host is at its limit", async () => {
  const deadline = new AbortController();
  const timeout = vi
    .spyOn(AbortSignal, "timeout")
    .mockReturnValue(deadline.signal);
  try {
    let running: ReturnType<typeof held> | undefined;
    const gh = gitHubCli({
      spawn: async (_id, options) => {
        running = held(options);
        return running;
      },
    });
    const answer = gh?.("query{}", {});
    await vi.waitFor(() => expect(running?.end).toHaveBeenCalled());
    deadline.abort(new DOMException("deadline", "TimeoutError"));
    await expect(answer).rejects.toMatchObject({ name: "TimeoutError" });
    expect(running?.kill).toHaveBeenCalled();
  } finally {
    timeout.mockRestore();
  }
});

it("keeps a caller's deadline as a timeout unless gh was refused", async () => {
  const late = new DOMException("deadline", "TimeoutError");
  const spawn = vi.fn(async (): Promise<never> => {
    throw new Error("No such file");
  });
  const gh = gitHubCli({ spawn });
  await expect(gh?.("query{}", {}, AbortSignal.abort(late))).rejects.toBe(late);
  expect(spawn).not.toHaveBeenCalled();
  const caller = new AbortController();
  const answer = gh?.("query{}", {}, caller.signal);
  caller.abort(late);
  await expect(answer).rejects.toBe(late);
});

it("lets a gh that got room finish after its last waiter leaves", async () => {
  let running: ReturnType<typeof held> | undefined;
  const gh = gitHubCli({
    spawn: async (_id, options) => {
      if (!options?.makeRoom) throw PROCESS_LIMIT;
      running = held(options);
      return running;
    },
  });
  const waiter = new AbortController();
  const answer = gh?.("query{}", {}, undefined, () => ({
    signal: waiter.signal,
  }));
  await vi.waitFor(() => expect(running?.end).toHaveBeenCalled());
  waiter.abort();
  running?.exit(0);
  await expect(answer).resolves.toEqual({ ok: true });
  expect(running?.kill).not.toHaveBeenCalled();
});

it("starts nothing for a queued caller who left while others still wait", async () => {
  let running: ReturnType<typeof held> | undefined;
  const spawn = vi.fn(async (_id: string, options?: HostProcessOptions) => {
    if (!options?.makeRoom) throw PROCESS_LIMIT;
    running = held(options);
    return running;
  });
  const gh = gitHubCli({ spawn });
  const room = () => ({ signal: new AbortController().signal });
  const first = gh?.("query{}", {}, undefined, room);
  await vi.waitFor(() => expect(running?.end).toHaveBeenCalled());
  const caller = new AbortController();
  const second = gh?.("query{}", {}, caller.signal, room);
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(3));
  // Let the refusal reach the queue before leaving it.
  await new Promise((resolve) => setTimeout(resolve));
  caller.abort();
  await expect(second).rejects.toMatchObject({ name: "AbortError" });
  running?.exit(0);
  await expect(first).resolves.toEqual({ ok: true });
  expect(spawn).toHaveBeenCalledTimes(3);
});
