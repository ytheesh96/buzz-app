// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { ConnectChoice } from "./ConnectChoice";

afterEach(cleanup);

const choice = (askInvite?: Parameters<typeof ConnectChoice>[0]["askInvite"]) =>
  render(
    <ConnectChoice
      host="relay.example.com"
      onCreate={() => {}}
      onImport={() => {}}
      onBack={() => {}}
      askInvite={askInvite}
    />,
  );

it("asks a members-only community's invite before a key exists, keeping the code of a pasted link", async () => {
  const user = userEvent.setup();
  const onCodeChange = vi.fn();
  choice({ community: "https://relay.example.com", onCodeChange });
  expect(screen.getByText(/admits members by invite/)).toBeVisible();
  // Creating a key stays possible: an administrator can add it later.
  expect(
    screen.getByRole("button", { name: "Create a key on this computer" }),
  ).toBeEnabled();

  await user.click(screen.getByLabelText("Invite link or code"));
  await user.paste("https://relay.example.com/invite/v2.code");
  expect(onCodeChange).toHaveBeenLastCalledWith("v2.code");
  await user.clear(screen.getByLabelText("Invite link or code"));
  await user.type(screen.getByLabelText("Invite link or code"), " v2.typed ");
  expect(onCodeChange).toHaveBeenLastCalledWith("v2.typed");
});

it("asks for no invite when the community doesn't need one", () => {
  choice();
  expect(screen.queryByLabelText("Invite link or code")).toBeNull();
});
