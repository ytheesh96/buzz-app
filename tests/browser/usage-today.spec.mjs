import { test, expect } from "./fixture.mjs";
import { open } from "./timeline.mjs";

const localAgentKey =
  "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";

// One real journey through the composed app: only the local agent and the
// usage its harness recorded are fake.
test.use({
  localAgentActivity: true,
  enabledPlugins: ["buzz.usage"],
  historyCounts: { alpha: 2, beta: 1 },
});

test("today's agent spend shows beside Send and opens Usage", async ({
  page,
  app,
}) => {
  await open(page, app);
  await page.waitForFunction(
    (key) => !!window.localAgentFixture?.services().agents.find(key),
    localAgentKey,
  );
  // $0.84 the harness recorded, plus 200k input and 20k output tokens at
  // the named model's list price.
  const spend = page.getByRole("button", {
    name: "Estimated agent spend today: $1.74",
    exact: true,
  });
  await expect(spend).toBeVisible();

  await spend.click();
  const agents = page.getByRole("list", { name: "By agent", exact: true });
  await expect(agents.getByRole("listitem")).toHaveCount(1);
  const agentRow = agents.getByRole("button", {
    name: "Local tester, $1.74. Open in Agents",
  });
  await expect(agentRow).toBeVisible();
  await agentRow.click();
  await expect(agents).toBeHidden();
  await expect(
    page.getByRole("tablist", { name: "Local tester sections", exact: true }),
  ).toBeVisible();

  await open(page, app);
  await spend.click();
  await page.getByRole("button", { name: "Open Usage", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Usage", exact: true }).first(),
  ).toBeVisible();
});
