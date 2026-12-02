import { expect, it } from "vitest";
import { linkedPage } from "./plugin-link";
import type { RegisteredPage } from "./service";

const page = (id: string, fields: Partial<RegisteredPage> = {}) =>
  ({
    key: `example/${id}`,
    pluginId: "example",
    revision: "one",
    id,
    title: id,
    component: () => null,
    ...fields,
  }) as RegisteredPage;
const link = (pageId?: string) =>
  ({
    version: 1,
    kind: "plugin",
    pluginId: "example",
    ...(pageId && { pageId }),
  }) as const;

it("opens a hidden page by its id, and only by default when it is the plugin's only page", () => {
  const forward = page("forward", { hidden: true });
  const listed = page("listed");
  expect(linkedPage([forward, listed], link("forward"))).toBe(forward);
  // A link naming no page lands on a listed page before a hidden one.
  expect(linkedPage([forward, listed], link())).toBe(listed);
  expect(linkedPage([forward], link())).toBe(forward);
});
