// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { PaneShownScope } from "../../features/panels/pane-shown";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  PROCESS_LIMIT,
  type HostProcessOptions,
} from "../../features/host/service";
import { gitHubDiff, type GitHubDiff } from "./gh";
import { PullFiles } from "./PullFiles";
import { createPullStates } from "./pull-states";
import { diffFileHash } from "./pull-diff-link";

let resizeCallback: ResizeObserverCallback | undefined;

beforeEach(() => {
  resizeCallback = undefined;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: ResizeObserverCallback) {
        resizeCallback = callback;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("shows Kotlin syntax from a GitHub PR diff without losing its patch rows", async () => {
  const patch = `diff --git a/src/Main.kt b/src/Main.kt
--- a/src/Main.kt
+++ b/src/Main.kt
@@ -1 +1,2 @@
-val name = "old"
+val name = "new"
+fun greet() = name
`;
  const diff = vi.fn(async () => patch);
  const { container } = render(
    <PullFiles
      url="https://github.com/example-org/sample/pull/1"
      pull={{ repository: "example-org/sample", base: "a", head: "b" }}
      diff={diff}
    />,
  );
  expect(
    await screen.findByRole("region", { name: "src/Main.kt" }),
  ).toBeTruthy();
  expect(diff).toHaveBeenCalledWith(
    {
      repository: "example-org/sample",
      base: "a",
      head: "b",
      merged: undefined,
    },
    expect.any(AbortSignal),
  );
  await vi.waitFor(() =>
    expect(container.querySelector("diffs-container")).not.toBeNull(),
  );
  const rendered = container.querySelector("diffs-container")?.shadowRoot;
  expect(rendered?.textContent).toContain('val name = "old"');
  expect(rendered?.textContent).toContain("fun greet() = name");
  expect(rendered?.querySelectorAll("pre [data-line]").length).toBeGreaterThan(
    0,
  );
});

it("asks the host to make room for a diff only while Changes is visible", async () => {
  let asked = false;
  const spawn = vi.fn(async (_id: string, options?: HostProcessOptions) => {
    if (!options?.makeRoom) throw PROCESS_LIMIT;
    asked = true;
    return new Promise<never>(() => {});
  });
  const states = createPullStates(undefined, gitHubDiff({ spawn }));
  const url = "https://github.com/example-org/sample/pull/1";
  const diff: GitHubDiff = (pull, signal) => states.diff(url, pull, signal);
  const props = {
    url,
    pull: { repository: "example-org/sample", base: "a", head: "b" },
    diff,
  };
  const files = (visible: boolean, shown: boolean) => (
    <PaneShownScope shown={shown}>
      <PullFiles {...props} visible={visible} />
    </PaneShownScope>
  );
  // Changes is not selected, then selected in a panel that is off screen.
  const view = render(files(false, true));
  expect((await screen.findByRole("alert")).textContent).toContain(
    "Buzz is running as many programs",
  );
  await act(async () => view.rerender(files(true, false)));
  expect(asked).toBe(false);

  view.rerender(files(true, true));
  await vi.waitFor(() => expect(asked).toBe(true));
});

it("keeps a loaded diff when Changes is hidden and shown again", async () => {
  const patch = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1 +1 @@
-const a = 1;
+const a = 2;
`;
  // Any second read would replace the file with its failure.
  const diff = vi
    .fn()
    .mockResolvedValueOnce(patch)
    .mockRejectedValue(new Error("read again"));
  const props = {
    url: "https://github.com/example-org/sample/pull/1",
    pull: { repository: "example-org/sample", base: "a", head: "b" },
    diff,
  };
  const view = render(<PullFiles {...props} visible />);
  expect(await screen.findByRole("region", { name: "a.ts" })).toBeTruthy();
  view.rerender(<PullFiles {...props} visible={false} />);
  await act(async () => view.rerender(<PullFiles {...props} visible />));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByRole("region", { name: "a.ts" })).toBeTruthy();
});

it("reads a new diff when the head changes after a loaded read", async () => {
  const patch = (value: number) => `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1 +1 @@
-const a = 1;
+const a = ${value};
`;
  const diff = vi.fn(async ({ head }: { head: string }) =>
    patch(head === "first" ? 2 : 3),
  );
  const props = {
    url: "https://github.com/example-org/sample/pull/1",
    pull: { repository: "example-org/sample", base: "main", head: "first" },
    diff,
  };
  const show = (head: string) => (
    <div>
      <PullFiles key={head} {...props} pull={{ ...props.pull, head }} visible />
    </div>
  );
  const { container, rerender } = render(show("first"));
  const diffText = () =>
    container.querySelector("diffs-container")?.shadowRoot?.textContent ?? "";
  await vi.waitFor(() => expect(diffText()).toContain("const a = 2;"));

  rerender(show("second"));

  await vi.waitFor(() => expect(diffText()).toContain("const a = 3;"));
});

it("tries again when a failed diff is shown again", async () => {
  const patch = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1 +1 @@
-const a = 1;
+const a = 2;
`;
  let fail = true;
  const diff = vi.fn(async () => {
    if (fail) throw new Error("temporary failure");
    return patch;
  });
  const props = {
    url: "https://github.com/example-org/sample/pull/1",
    pull: { repository: "example-org/sample", base: "a", head: "b" },
    diff,
  };
  const view = render(<PullFiles {...props} visible />);
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("temporary failure");
  view.rerender(<PullFiles {...props} visible={false} />);
  fail = false;
  view.rerender(<PullFiles {...props} visible />);
  expect(await screen.findByRole("region", { name: "a.ts" })).toBeTruthy();
});

it("keeps scroll position across hidden tab toggles", async () => {
  const patch = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1 +1 @@
-const a = 1;
+const a = 2;
`;
  const scrollBy = vi.fn();
  const { container } = render(
    <div style={{ overflowY: "auto" }}>
      <PullFiles
        url="https://github.com/example-org/sample/pull/1"
        pull={{ repository: "example-org/sample", base: "a", head: "b" }}
        diff={async () => patch}
      />
    </div>,
  );
  await screen.findByRole("region", { name: "a.ts" });
  const scroller = container.firstElementChild as HTMLElement;
  const list = scroller.querySelector("div > div") as HTMLElement;
  const item = list.firstElementChild as HTMLElement;
  Object.defineProperty(scroller, "scrollHeight", {
    configurable: true,
    value: 1000,
  });
  Object.defineProperty(scroller, "clientHeight", {
    configurable: true,
    value: 400,
  });
  scroller.scrollBy = scrollBy;
  scroller.getBoundingClientRect = () => new DOMRect(0, 0, 600, 400);

  let hidden = false;
  list.getClientRects = () =>
    (hidden ? [] : [new DOMRect(0, -300, 600, 200)]) as unknown as DOMRectList;
  item.getBoundingClientRect = () =>
    hidden ? new DOMRect(0, 0, 0, 0) : new DOMRect(0, -300, 600, 200);

  const fire = () =>
    resizeCallback?.(
      [{ target: item } as unknown as ResizeObserverEntry],
      {} as ResizeObserver,
    );

  // Initial measurement while visible.
  fire();
  // Hidden tab toggle: element is not laid out and reports height 0.
  hidden = true;
  fire();
  // Returned to Changes tab: height returns to 200 and must not scroll.
  hidden = false;
  fire();
  expect(scrollBy).not.toHaveBeenCalled();
});

it("binds IntersectionObserver to the scroll parent once visible", async () => {
  const observedRoots: (Element | Document | null | undefined)[] = [];
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(
        _callback: IntersectionObserverCallback,
        options?: IntersectionObserverInit,
      ) {
        observedRoots.push(options?.root);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const patch = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1 +1 @@
-const a = 1;
+const a = 2;
`;
  const diff = vi.fn(async () => patch);
  const { container, rerender } = render(
    <div style={{ overflowY: "auto" }}>
      <PullFiles
        url="https://github.com/example-org/sample/pull/1"
        pull={{ repository: "example-org/sample", base: "a", head: "b" }}
        diff={diff}
        visible={false}
      />
    </div>,
  );
  await screen.findByRole("region", { name: "a.ts" });
  expect(observedRoots).toEqual([]);

  const scroller = container.firstElementChild as HTMLElement;
  Object.defineProperty(scroller, "scrollHeight", {
    configurable: true,
    value: 1000,
  });
  Object.defineProperty(scroller, "clientHeight", {
    configurable: true,
    value: 400,
  });

  await act(async () => {
    rerender(
      <div style={{ overflowY: "auto" }}>
        <PullFiles
          url="https://github.com/example-org/sample/pull/1"
          pull={{ repository: "example-org/sample", base: "a", head: "b" }}
          diff={diff}
          visible={true}
        />
      </div>,
    );
  });
  expect(observedRoots).toEqual([scroller]);
});

it("expands and scrolls to the file matching targetFileHash", async () => {
  const patch = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1 +1 @@
-const a = 1;
+const a = 2;
diff --git a/b.ts b/b.ts
--- a/b.ts
+++ b/b.ts
@@ -1 +1 @@
-const b = 1;
+const b = 2;
`;
  const scrollIntoView = vi.fn();
  const originalScrollIntoView = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = scrollIntoView;
  try {
    const targetHash = await diffFileHash("b.ts");
    const gh = vi.fn(async () => ({
      node: {
        headRefOid: "b",
        files: {
          nodes: [
            { path: "a.ts", viewerViewedState: "VIEWED" },
            { path: "b.ts", viewerViewedState: "VIEWED" },
          ],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      },
    }));
    const { container } = render(
      <PullFiles
        url="https://github.com/example-org/sample/pull/1"
        pull={{ repository: "example-org/sample", base: "a", head: "b" }}
        diff={async () => patch}
        review={{ gh: gh as never, id: "PR_1" }}
        targetFileHash={targetHash}
        targetLines={{
          start: { side: "R", line: 1 },
          end: { side: "R", line: 1 },
        }}
      />,
    );
    await screen.findByRole("figure", { name: "b.ts" });
    await vi.waitFor(() => {
      const selected = container
        .querySelector("diffs-container")
        ?.shadowRoot?.querySelectorAll("[data-selected-line]");
      expect(selected?.length).toBeGreaterThan(0);
    });
    await vi.waitFor(() =>
      expect(scrollIntoView).toHaveBeenCalledWith({ block: "center" }),
    );
    expect(
      screen
        .getByRole("button", { name: "Collapse b.ts" })
        .getAttribute("aria-expanded"),
    ).toBe("true");
    expect(
      screen
        .getByRole("button", { name: "Expand a.ts" })
        .getAttribute("aria-expanded"),
    ).toBe("false");
  } finally {
    Element.prototype.scrollIntoView = originalScrollIntoView;
  }
});

it("shows a notice with the external link when targetFileHash is not in the diff", async () => {
  const patch = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1 +1 @@
-const a = 1;
+const a = 2;
`;
  const missingHash = await diffFileHash("removed.ts");
  const filesUrl = `https://github.com/example-org/sample/pull/1/files#diff-${missingHash}R10`;
  render(
    <PullFiles
      url="https://github.com/example-org/sample/pull/1"
      pull={{ repository: "example-org/sample", base: "a", head: "b" }}
      diff={async () => patch}
      filesUrl={filesUrl}
      targetFileHash={missingHash}
    />,
  );
  expect(await screen.findByText("Linked file not in this diff.")).toBeTruthy();
  expect(
    screen.getByRole("link", { name: "Open on GitHub" }).getAttribute("href"),
  ).toBe(filesUrl);
});

it("waits until visible before scrolling to the selected line", async () => {
  const patch = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1 +1 @@
-const a = 1;
+const a = 2;
`;
  const scrollIntoView = vi.fn();
  const originalScrollIntoView = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = scrollIntoView;
  try {
    const targetHash = await diffFileHash("a.ts");
    const targetLines = {
      start: { side: "R" as const, line: 1 },
      end: { side: "R" as const, line: 1 },
    };
    const diff = vi.fn(async () => patch);
    const { rerender } = render(
      <PullFiles
        url="https://github.com/example-org/sample/pull/1"
        pull={{ repository: "example-org/sample", base: "a", head: "b" }}
        diff={diff}
        visible={false}
        targetFileHash={targetHash}
        targetLines={targetLines}
      />,
    );
    await screen.findByRole("figure", { name: "a.ts" });
    expect(scrollIntoView).not.toHaveBeenCalled();
    rerender(
      <PullFiles
        url="https://github.com/example-org/sample/pull/1"
        pull={{ repository: "example-org/sample", base: "a", head: "b" }}
        diff={diff}
        visible={true}
        targetFileHash={targetHash}
        targetLines={targetLines}
      />,
    );
    await vi.waitFor(() =>
      expect(scrollIntoView).toHaveBeenCalledWith({ block: "center" }),
    );
  } finally {
    Element.prototype.scrollIntoView = originalScrollIntoView;
  }
});

it("scrolls a file-only diff link once across hidden tab toggles", async () => {
  const patch = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1 +1 @@
-const a = 1;
+const a = 2;
`;
  const scrollIntoView = vi.fn();
  const originalScrollIntoView = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = scrollIntoView;
  try {
    const targetHash = await diffFileHash("a.ts");
    const diff = vi.fn(async () => patch);
    const { rerender } = render(
      <PullFiles
        url="https://github.com/example-org/sample/pull/1"
        pull={{ repository: "example-org/sample", base: "a", head: "b" }}
        diff={diff}
        visible={true}
        targetFileHash={targetHash}
      />,
    );
    await vi.waitFor(() =>
      expect(scrollIntoView).toHaveBeenCalledWith({ block: "start" }),
    );
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    rerender(
      <PullFiles
        url="https://github.com/example-org/sample/pull/1"
        pull={{ repository: "example-org/sample", base: "a", head: "b" }}
        diff={diff}
        visible={false}
        targetFileHash={targetHash}
      />,
    );
    rerender(
      <PullFiles
        url="https://github.com/example-org/sample/pull/1"
        pull={{ repository: "example-org/sample", base: "a", head: "b" }}
        diff={diff}
        visible={true}
        targetFileHash={targetHash}
      />,
    );
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
  } finally {
    Element.prototype.scrollIntoView = originalScrollIntoView;
  }
});

it("scrolls the file header into view when a line link falls back to raw diff rendering", async () => {
  const patch = `diff --git a/image.png b/image.png
Binary files a/image.png and b/image.png differ
`;
  const scrollIntoView = vi.fn();
  const originalScrollIntoView = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = scrollIntoView;
  try {
    const targetHash = await diffFileHash("image.png");
    render(
      <PullFiles
        url="https://github.com/example-org/sample/pull/1"
        pull={{ repository: "example-org/sample", base: "a", head: "b" }}
        diff={async () => patch}
        targetFileHash={targetHash}
        targetLines={{
          start: { side: "R", line: 1 },
          end: { side: "R", line: 1 },
        }}
      />,
    );
    await vi.waitFor(() =>
      expect(scrollIntoView).toHaveBeenCalledWith({ block: "start" }),
    );
  } finally {
    Element.prototype.scrollIntoView = originalScrollIntoView;
  }
});

it("scrolls the file header into view when linked lines are outside the rendered hunks", async () => {
  const patch = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1 +1 @@
-const a = 1;
+const a = 2;
`;
  const scrollIntoView = vi.fn();
  const originalScrollIntoView = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = scrollIntoView;
  try {
    const targetHash = await diffFileHash("a.ts");
    render(
      <PullFiles
        url="https://github.com/example-org/sample/pull/1"
        pull={{ repository: "example-org/sample", base: "a", head: "b" }}
        diff={async () => patch}
        targetFileHash={targetHash}
        targetLines={{
          start: { side: "R", line: 999 },
          end: { side: "R", line: 999 },
        }}
      />,
    );
    await vi.waitFor(() =>
      expect(scrollIntoView).toHaveBeenCalledWith({ block: "start" }),
    );
  } finally {
    Element.prototype.scrollIntoView = originalScrollIntoView;
  }
});

it("does not re-scroll to linked lines after collapsing and re-expanding the file", async () => {
  const patch = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1 +1 @@
-const a = 1;
+const a = 2;
`;
  const scrollIntoView = vi.fn();
  const originalScrollIntoView = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = scrollIntoView;
  try {
    const targetHash = await diffFileHash("a.ts");
    render(
      <PullFiles
        url="https://github.com/example-org/sample/pull/1"
        pull={{ repository: "example-org/sample", base: "a", head: "b" }}
        diff={async () => patch}
        targetFileHash={targetHash}
        targetLines={{
          start: { side: "R", line: 1 },
          end: { side: "R", line: 1 },
        }}
      />,
    );
    await vi.waitFor(() =>
      expect(scrollIntoView).toHaveBeenCalledWith({ block: "center" }),
    );
    scrollIntoView.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Collapse a.ts" }));
    fireEvent.click(screen.getByRole("button", { name: "Expand a.ts" }));
    await screen.findByRole("region", { name: "a.ts" });
    expect(scrollIntoView).not.toHaveBeenCalled();
  } finally {
    Element.prototype.scrollIntoView = originalScrollIntoView;
  }
});
