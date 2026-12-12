// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { act, createElement as h, type ReactNode } from "react";
import { afterEach, expect, it } from "vitest";
import { MachineSectionsSlot } from "./MachineSectionsSlot";
import { createMachineSections } from "./registry";

afterEach(cleanup);

const frame = ({ title, children }: { title: string; children: ReactNode }) =>
  h("section", { "aria-label": title }, h("h3", null, title), children);

const machine = { id: "m1", name: "omarchy", online: true };

it("renders registered sections in order, for the machine, until removed", () => {
  const registry = createMachineSections();
  render(h(MachineSectionsSlot, { machine, section: frame, registry }));
  expect(screen.queryByRole("heading")).toBeNull();
  let removeB = () => {};
  act(() => {
    registry.register({
      id: "a",
      title: "Connectors",
      order: 10,
      component: ({ machine }) => h("p", null, `servers on ${machine.name}`),
    });
    removeB = registry.register({
      id: "b",
      title: "Backups",
      component: () => h("p", null, "backups"),
    });
  });
  expect(screen.getAllByRole("heading").map((el) => el.textContent)).toEqual([
    "Backups",
    "Connectors",
  ]);
  expect(screen.getByText("servers on omarchy")).toBeInTheDocument();
  act(() => removeB());
  expect(screen.queryByText("backups")).toBeNull();
  // Removing twice is harmless; a same-id registration replaces the old one.
  act(() => removeB());
  act(() => {
    registry.register({
      id: "a",
      title: "Connectors 2",
      component: () => h("p", null, "v2"),
    });
  });
  expect(screen.getAllByRole("heading").map((el) => el.textContent)).toEqual([
    "Connectors 2",
  ]);
});

it("keeps the inspector usable when a section throws", () => {
  const registry = createMachineSections();
  registry.register({
    id: "bad",
    title: "Broken",
    component: () => {
      throw new Error("boom");
    },
  });
  registry.register({
    id: "ok",
    title: "Fine",
    component: () => h("p", null, "still here"),
  });
  const quiet = console.error;
  console.error = () => {};
  try {
    render(h(MachineSectionsSlot, { machine, section: frame, registry }));
  } finally {
    console.error = quiet;
  }
  expect(screen.getByRole("alert")).toHaveTextContent("Broken couldn't load.");
  expect(screen.getByText("still here")).toBeInTheDocument();
});

it("refuses a section without an id, title or component", () => {
  const registry = createMachineSections();
  expect(() =>
    registry.register({ id: "", title: "x", component: () => null }),
  ).toThrow(TypeError);
  expect(() =>
    registry.register({
      id: "x",
      title: "x",
      component: undefined as never,
    }),
  ).toThrow(TypeError);
});
