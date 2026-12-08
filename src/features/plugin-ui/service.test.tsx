// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { Context } from "@deepseek-ai/cordis";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createElement as h, useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { PluginUi } from "./contract";
import { pluginUi } from "./service";

afterEach(cleanup);

const fail = (message: string): never => {
  throw new Error(message);
};

/** Reads `ui` the way a plugin does: optionally, from its own context. */
async function readUi(host: Context) {
  let ui: PluginUi | undefined;
  await host
    .plugin((ctx) => {
      ui = ctx.reflect.get("ui");
    })
    .await();
  return ui;
}

it("is absent on a host without it, so plugins can fall back", async () => {
  expect(await readUi(new Context())).toBeUndefined();
});

it("lets a plugin build a form in a dialog from host controls", async () => {
  const host = new Context();
  host.provide("ui", pluginUi);
  const ui = await readUi(host);
  if (!ui) throw new Error("ui was not provided");
  // React keys components by identity; a fresh one per read would remount.
  expect(ui.Dialog).toBe((await readUi(host))?.Dialog);
  const saved = vi.fn();
  const user = userEvent.setup();

  // Plain JS without the author types, passing props outside the contract.
  const loose = ui as unknown as Record<
    keyof PluginUi,
    (props: Record<string, unknown>) => ReturnType<PluginUi["Button"]>
  >;
  const { Button, Field, Switch } = ui;
  function Page() {
    const [open, setOpen] = useState(false);
    const [name, setName] = useState("");
    const [attempted, setAttempted] = useState(false);
    const [alerts, setAlerts] = useState(false);
    const save = (event: { preventDefault(): void }) => {
      event.preventDefault();
      setAttempted(true);
      if (!name) return;
      saved(name);
      setOpen(false);
    };
    return h(
      "section",
      null,
      // A Switch applies at once, so it lives on the page, not behind Save.
      h(Switch, {
        label: "Desktop alerts",
        checked: alerts,
        onCheckedChange: setAlerts,
      }),
      h(
        loose.Button,
        {
          variant: "glass",
          className: "plugin-chrome",
          onClick: () => setOpen(true),
        },
        "Edit profile",
      ),
      h(
        loose.Dialog,
        {
          open,
          onOpenChange: setOpen,
          title: "Profile",
          description: "Shown to people in this community.",
          dismissOnOutsideClick: false,
          // Host-owned options are not part of the contract.
          visit: true,
          // The footer sits outside the body, so Save names the form it submits.
          actions: h(
            Button,
            { variant: "prominent", type: "submit", form: "profile" },
            "Save",
          ),
        },
        // Fields that cannot take focus come first; the dialog skips them.
        h(
          "fieldset",
          { disabled: true },
          h(loose.Input, { "aria-label": "Locked" }),
        ),
        h(
          "div",
          { style: { display: "none" } },
          h(loose.Input, { "aria-label": "Later" }),
        ),
        h(
          "details",
          null,
          h("summary", { tabIndex: -1 }, "More"),
          h(loose.Input, { "aria-label": "Folded" }),
        ),
        h(
          "form",
          { id: "profile", onSubmit: save },
          h(
            Field,
            {
              label: "Display name",
              error: attempted && !name ? "Required" : "",
            },
            h(loose.Input, {
              value: name,
              onValueChange: (...args: unknown[]) => setName(args.join("|")),
            }),
          ),
        ),
      ),
    );
  }

  const view = render(h(Page));
  const alerts = screen.getByRole("switch", { name: "Desktop alerts" });
  await user.click(alerts);
  expect(alerts).toBeChecked();
  const trigger = screen.getByRole("button", { name: "Edit profile" });
  expect(trigger).toHaveAttribute("data-variant", "subtle");
  expect(trigger).not.toHaveClass("plugin-chrome");

  await user.click(trigger);
  const dialog = await screen.findByRole("dialog", { name: "Profile" });
  expect(dialog).toHaveAccessibleDescription(
    "Shown to people in this community.",
  );
  const input = screen.getByRole("textbox", { name: "Display name" });
  // Opens on the field, not on header Close, where Enter would discard it.
  await vi.waitFor(() => expect(input).toHaveFocus());
  expect(input).not.toHaveAttribute("aria-invalid");
  // The footer Save submits the body's form.
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(input).toHaveAttribute("aria-invalid", "true");
  expect(screen.getByRole("alert")).toHaveTextContent("Required");
  await user.type(input, "Ada");
  // Only the value reaches the plugin, never Base UI's event details.
  expect(input).toHaveValue("Ada");
  expect(input).not.toHaveAttribute("aria-invalid");
  await user.type(input, "{Enter}");
  expect(saved).toHaveBeenCalledExactlyOnceWith("Ada");
  await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

  // Escape returns focus. Then unmount the page with the dialog open; this is
  // component cleanup only, not the plugin runtime's disable path.
  await user.click(trigger);
  await screen.findByRole("dialog", { name: "Profile" });
  await user.keyboard("{Escape}");
  await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(trigger).toHaveFocus();
  await user.click(trigger);
  await screen.findByRole("dialog", { name: "Profile" });
  view.unmount();
  // No leftover portal, inert siblings or scroll lock.
  expect(document.body.innerHTML).toBe("<div></div>");
  await vi.waitFor(() => expect(document.body.style.overflowY).toBe(""));
});

it("lets a plugin offer actions in a host menu that leads to a dialog", async () => {
  const { Dialog, Button } = pluginUi;
  const Menu = pluginUi.Menu ?? fail("Menu was not provided");
  const snoozed = vi.fn();
  const user = userEvent.setup();
  function Card() {
    const [confirming, setConfirming] = useState(false);
    return h(
      // A card that clips its overflow, like a scrolling sheet.
      "article",
      { "data-testid": "card", style: { overflow: "hidden", height: 24 } },
      h(Menu, {
        "aria-label": "More",
        align: "end",
        items: [
          { label: "Snooze", onSelect: snoozed },
          { label: "Archive", onSelect: snoozed, disabled: true },
          {
            label: "Dismiss without answering",
            tone: "destructive",
            onSelect: () => setConfirming(true),
          },
        ],
      }),
      h(
        Dialog,
        {
          open: confirming,
          onOpenChange: setConfirming,
          title: "Dismiss item?",
          actions: h(Button, { onClick: () => setConfirming(false) }, "Cancel"),
        },
        "The agent will see you chose not to answer.",
      ),
    );
  }
  render(h(Card));
  const trigger = screen.getByRole("button", { name: "More" });

  // Keyboard: open, move with the arrows, and choose by typeahead.
  trigger.focus();
  await user.keyboard("{Enter}");
  const menu = await screen.findByRole("menu", { name: "More" });
  // Rendered outside the card, so the card's overflow cannot clip it.
  expect(screen.getByTestId("card")).not.toContainElement(menu);
  const item = (name: string) => screen.getByRole("menuitem", { name });
  await vi.waitFor(() => expect(item("Snooze")).toHaveFocus());
  await user.keyboard("{ArrowDown}");
  await vi.waitFor(() => expect(item("Snooze")).not.toHaveFocus());
  await user.keyboard("s");
  await vi.waitFor(() => expect(item("Snooze")).toHaveFocus());
  // A disabled item does nothing and keeps the menu open.
  await user.click(item("Archive"));
  expect(snoozed).not.toHaveBeenCalled();
  expect(menu).toBeInTheDocument();
  await user.keyboard("s");
  await vi.waitFor(() => expect(item("Snooze")).toHaveFocus());
  await user.keyboard("{Enter}");
  expect(snoozed).toHaveBeenCalledExactlyOnceWith();
  await vi.waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  expect(trigger).toHaveFocus();

  // A destructive item opens a confirmation; Escape returns to the trigger.
  await user.click(trigger);
  await user.click(
    await screen.findByRole("menuitem", { name: "Dismiss without answering" }),
  );
  await screen.findByRole("dialog", { name: "Dismiss item?" });
  await vi.waitFor(() =>
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus(),
  );
  await user.keyboard("{Escape}");
  await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(screen.queryByRole("menu")).toBeNull();
  expect(trigger).toHaveFocus();
});

it("treats plain-JS values of the wrong type as absent", async () => {
  const loose = pluginUi as unknown as Record<
    keyof PluginUi,
    (props: Record<string, unknown>) => ReturnType<PluginUi["Button"]>
  >;
  const user = userEvent.setup();
  render(
    h(
      "div",
      null,
      h(loose.Button, { disabled: 1, onClick: "x" }, "Go"),
      h(loose.Input, { "aria-label": "Name", disabled: 1, maxLength: "4" }),
      h(loose.Switch, { label: "Alerts", disabled: 1, checked: "yes" }),
      h(loose.Switch, { label: null, "aria-label": "Sync" }),
      h(loose.Menu, {
        label: "Actions",
        icon: "x",
        items: [
          null,
          { label: 5 },
          { label: "Go", onSelect: "x", disabled: 1 },
        ],
      }),
    ),
  );
  const go = screen.getByRole("button", { name: "Go" });
  expect(go).toBeEnabled();
  await user.click(go);
  const name = screen.getByRole("textbox", { name: "Name" });
  expect(name).toBeEnabled();
  expect(name).not.toHaveAttribute("maxlength");
  const alerts = screen.getByRole("switch", { name: "Alerts" });
  expect(alerts).not.toHaveAttribute("aria-disabled");
  expect(alerts).not.toBeChecked();
  expect(screen.getByRole("switch", { name: "Sync" })).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Actions" }));
  const item = await screen.findByRole("menuitem");
  expect(item).toHaveAccessibleName("Go");
  expect(item).not.toHaveAttribute("aria-disabled");
  await user.click(item);
});

it("lets a plugin build a list like the Plugins page: rows, a group, a header, an empty state", async () => {
  const host = new Context();
  host.provide("ui", pluginUi);
  const ui = (await readUi(host)) ?? fail("ui was not provided");
  const {
    ListRow,
    SettingsGroup,
    SectionHeader,
    EmptyState,
    Badge,
    SearchField,
    Segmented,
    Switch,
  } = ui;
  if (
    !ListRow ||
    !SettingsGroup ||
    !SectionHeader ||
    !EmptyState ||
    !Badge ||
    !SearchField ||
    !Segmented
  )
    throw new Error("Plugins-page pieces missing");
  const opened = vi.fn();
  const toggled = vi.fn();
  const picked = vi.fn();
  const searched = vi.fn();
  const user = userEvent.setup();
  render(
    h(
      "div",
      null,
      h(SectionHeader, { title: "Servers", subtitle: "On this machine" }),
      h(
        SettingsGroup,
        null,
        h(ListRow, {
          title: "GitHub",
          icon: h("svg", { "data-testid": "mark" }),
          badges: h(Badge, null, "HTTP"),
          description: "2 agents · 26 tools",
          meta: "Runs on omarchy",
          onClick: opened,
          "aria-label": "GitHub details",
          actions: h(Switch, {
            "aria-label": "GitHub on",
            onCheckedChange: toggled,
          }),
        }),
        h(ListRow, {
          title: "Filesystem",
          density: "compact",
          muted: true,
        }),
      ),
      h(Segmented, {
        label: "Runs as",
        value: "stdio",
        items: [
          { value: "stdio", label: "Local command" },
          { value: "http", label: "HTTP" },
          { value: 3 as unknown as string, label: "dropped" },
        ],
        onValueChange: picked,
      }),
      h(SearchField, {
        label: "Filter tools",
        value: "",
        onValueChange: searched,
      }),
      h(EmptyState, {
        icon: h("svg"),
        title: "No MCP servers yet",
        description: "Add one",
      }),
    ),
  );
  expect(screen.getByRole("heading", { name: "Servers" })).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "GitHub details" }));
  expect(opened).toHaveBeenCalledTimes(1);
  // The row's actions are separate controls, not part of the row's button.
  await user.click(screen.getByRole("switch", { name: "GitHub on" }));
  expect(toggled).toHaveBeenCalledWith(true);
  expect(opened).toHaveBeenCalledTimes(1);
  expect(screen.getByText("2 agents · 26 tools")).toBeInTheDocument();
  expect(screen.getByText("Runs on omarchy")).toBeInTheDocument();
  // A row without onClick is not a button.
  expect(screen.queryByRole("button", { name: /Filesystem/ })).toBeNull();
  expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
    "Local command",
    "HTTP",
  ]);
  await user.click(screen.getByRole("tab", { name: "HTTP" }));
  expect(picked).toHaveBeenCalledWith("http");
  await user.type(screen.getByRole("searchbox", { name: "Filter tools" }), "g");
  expect(searched).toHaveBeenCalledWith("g");
  expect(
    screen.getByRole("heading", { name: "No MCP servers yet" }),
  ).toBeInTheDocument();
  // The Switch keeps Base UI's hidden form input; no visible checkbox or select.
  expect(
    document.querySelector(
      'select, input[type=checkbox]:not([aria-hidden="true"])',
    ),
  ).toBeNull();
});
