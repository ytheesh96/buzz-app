import { assert, afterEach, expect, it, vi } from "vitest";
import {
  PROCESS_LIMIT,
  type HostProcessOptions,
} from "../../features/host/service";
import { GitHubRateLimited, loadGitHubDetails } from "./data";
import { GitHubError, gitHubCli } from "./gh";
import { loadGitHubObject } from "./object";
import { parseGitHubReference } from "./references";

afterEach(() => vi.unstubAllGlobals());
const reference = parseGitHubReference("https://github.com/block/buzz/pull/23");
const issue = parseGitHubReference("https://github.com/block/buzz/issues/23");
assert.exists(reference);
assert.exists(issue);

it("makes room for a panel read and keeps it signed in at the process limit", async () => {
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
                issueOrPullRequest: {
                  __typename: "Issue",
                  title: "Private issue",
                  state: "OPEN",
                },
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
  const signal = new AbortController().signal;
  await expect(
    loadGitHubObject(issue, signal, gitHubCli({ spawn })),
  ).resolves.toMatchObject({
    details: { title: "Private issue" },
    signedIn: true,
  });
  expect(starts).toHaveLength(2);
  expect(starts[0]?.makeRoom).toBeUndefined();
  expect(starts[1]?.makeRoom?.signal).toBe(signal);
  expect(fetch).not.toHaveBeenCalled();
});

it("uses public issue details when a panel cannot make room", async () => {
  const spawn = vi.fn(async () => {
    throw PROCESS_LIMIT;
  });
  const fetch = vi.fn(async () =>
    Response.json({
      title: "Public issue",
      state: "open",
      user: { login: "author" },
    }),
  );
  vi.stubGlobal("fetch", fetch);
  const signal = new AbortController().signal;
  await expect(
    loadGitHubObject(issue, signal, gitHubCli({ spawn })),
  ).resolves.toMatchObject({
    details: { title: "Public issue" },
    signedIn: false,
  });
  expect(spawn).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenCalledOnce();
});

it("loads PR details and preserves merged state, branches, and change counts", async () => {
  const fetch = vi.fn().mockResolvedValue(
    new Response(
      JSON.stringify({
        title: "Simplify panels",
        body: "An independent panel contract.",
        body_html: "<p>An independent panel contract.</p>",
        state: "closed",
        merged: true,
        merged_at: "2026-10-02T12:00:00Z",
        merged_by: { login: "maintainer" },
        user: { login: "author" },
        head: { label: "block:panels", sha: "head-sha" },
        base: { label: "block:main" },
        changed_files: 3,
        comments: 5,
        additions: 10,
        deletions: 80,
      }),
    ),
  );
  vi.stubGlobal("fetch", fetch);
  const signal = new AbortController().signal;
  const data = await loadGitHubDetails(reference, signal);
  expect(fetch).toHaveBeenCalledWith(
    "https://api.github.com/repos/block/buzz/pulls/23",
    expect.objectContaining({
      signal,
      credentials: "omit",
      headers: { Accept: "application/vnd.github.full+json" },
    }),
  );
  expect(data).toMatchObject({
    title: "Simplify panels",
    state: "Merged",
    mergedAt: "2026-10-02T12:00:00Z",
    mergedBy: "maintainer",
    mergedByUrl: "https://github.com/maintainer",
    author: "author",
    body: "An independent panel contract.",
    bodyHtml: "<p>An independent panel contract.</p>",
    headSha: "head-sha",
  });
  expect(data.facts.map(([label]) => label)).not.toContain("Comments");
  expect(data.facts).toContainEqual([
    "Changes",
    { additions: 10, deletions: 80 },
  ]);
});
it.each([
  [404, "private or unavailable"],
  [403, "limit"],
  [429, "limit"],
  [500, "500"],
])("explains API failure %s", async (status, message) => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(new Response(null, { status: Number(status) })),
  );
  await expect(
    loadGitHubDetails(reference, new AbortController().signal),
  ).rejects.toThrow(String(message));
});

it("says when GitHub's public limit resets, an hour on when it does not say", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      new Response(null, {
        status: 429,
        headers: { "x-ratelimit-reset": String(Date.now() / 1000 + 1800) },
      }),
    )
    .mockResolvedValueOnce(new Response(null, { status: 403 }));
  vi.stubGlobal("fetch", fetch);
  try {
    const signal = new AbortController().signal;
    const told = await loadGitHubDetails(reference, signal).catch((e) => e);
    expect(told).toBeInstanceOf(GitHubRateLimited);
    expect(told.resetAt).toBe(Date.now() + 1800_000);
    const untold = await loadGitHubDetails(reference, signal).catch((e) => e);
    expect(untold).toBeInstanceOf(GitHubRateLimited);
    expect(untold.resetAt).toBe(Date.now() + 3600_000);
  } finally {
    vi.useRealTimers();
  }
});

it("does not expose check head plumbing on non-PR objects", async () => {
  const issue = parseGitHubReference(
    "https://github.com/sample/project/issues/1",
  );
  assert.exists(issue);
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          title: "An issue",
          head: { sha: "not-a-pr" },
        }),
      ),
    ),
  );
  expect(
    (await loadGitHubDetails(issue, new AbortController().signal)).headSha,
  ).toBeUndefined();
});

it.each([
  ["block/buzz", "tho/small-improvement", "tho/small-improvement"],
  ["BLOCK/Buzz", "tho/small-improvement", "tho/small-improvement"],
  ["contributor/buzz", "tho/small-improvement", "block:tho/small-improvement"],
  [
    "block/another-repo",
    "tho/small-improvement",
    "block:tho/small-improvement",
  ],
  [null, "tho/small-improvement", "block:tho/small-improvement"],
  ["block/buzz", undefined, "block:tho/small-improvement"],
])(
  "shortens branches only for a known matching repository: %s, %s",
  async (repository, ref, label) => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            head: {
              label: "block:tho/small-improvement",
              ref,
              repo: repository ? { full_name: repository } : null,
            },
            base: {
              label: "block:main",
              ref: "main",
              repo: { full_name: "block/buzz" },
            },
          }),
        ),
      ),
    );
    const data = await loadGitHubDetails(
      reference,
      new AbortController().signal,
    );
    expect(data.facts).toContainEqual([
      "Branch",
      {
        head: {
          label,
          url:
            repository && ref
              ? `https://github.com/${repository}/tree/${ref}`
              : undefined,
        },
        base: { label: "main", url: "https://github.com/block/buzz/tree/main" },
      },
    ]);
  },
);

it("uses PR creation time for the description and keeps its avatar to the GitHub origin", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            title: "A PR",
            user: {
              login: "author",
              avatar_url: "https://avatars.githubusercontent.com/u/1?v=4",
            },
            created_at: "2026-10-01T12:00:00Z",
            updated_at: "2026-10-02T12:00:00Z",
          }),
        ),
    ),
  );
  const reference = parseGitHubReference(
    "https://github.com/sample/project/pull/1",
  );
  if (!reference) throw new Error("Missing test reference");
  const details = await loadGitHubDetails(
    reference,
    new AbortController().signal,
  );
  expect(details).toMatchObject({
    createdAt: "2026-10-01T12:00:00Z",
    updatedAt: "2026-10-02T12:00:00Z",
    authorAvatar: "https://avatars.githubusercontent.com/u/1?v=4",
  });
});

it("keeps the comment count on issues, where no conversation is rendered", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(new Response(JSON.stringify({ comments: 0 }))),
  );
  const issue = parseGitHubReference(
    "https://github.com/sample/project/issues/1",
  );
  assert.exists(issue);
  const data = await loadGitHubDetails(issue, new AbortController().signal);
  expect(data.facts).toContainEqual(["Comments", 0]);
});

it.each([null, "bad", undefined])(
  "does not invent a merge timestamp from unavailable merged_at: %s",
  async (merged_at) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              merged: true,
              merged_at,
              updated_at: "2026-10-02T12:00:00Z",
              merged_by: { login: "bad/profile" },
            }),
          ),
      ),
    );
    const data = await loadGitHubDetails(
      reference,
      new AbortController().signal,
    );
    expect(data.state).toBe("Merged");
    expect(data.mergedAt).toBeUndefined();
    expect(data.mergedByUrl).toBeUndefined();
  },
);

it.each(["public", "gh"])(
  "recovers a transient %s GitHub read quietly",
  async (source) => {
    vi.useFakeTimers();
    try {
      const request = vi
        .fn()
        .mockResolvedValueOnce(new Response(null, { status: 502 }))
        .mockImplementation(async () => Response.json({ title: "Recovered" }));
      vi.stubGlobal("fetch", request);
      const gh = vi
        .fn()
        .mockRejectedValueOnce(new GitHubError("down", "SERVICE_UNAVAILABLE"))
        .mockRejectedValue(new Error("stop"));
      // Pull requests are the store's; the panel reads the rest this way.
      const pending = loadGitHubObject(
        issue,
        new AbortController().signal,
        source === "gh" ? gh : undefined,
      );
      const settled = pending.catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1000);
      if (source === "public")
        expect((await pending).details.title).toBe("Recovered");
      else expect(await settled).toMatchObject({ message: "stop" });
      expect(source === "gh" ? gh : request).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  },
);
