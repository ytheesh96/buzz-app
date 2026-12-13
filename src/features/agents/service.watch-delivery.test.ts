import { federatedFixture } from "../federated-identity/testing";
import { createNativeSession } from "../../bundled/builderlab/session";
import { offerBuilderlabDecisions } from "../../bundled/builderlab/decisions";
import { expect, it, vi } from "vitest";
import { eventDto } from "../relay/events";
import { message } from "../relay/testing";
import type { Agents } from "./service";
import type { DecisionRequest, DecisionResult } from "../decisions/service";
import { readCheckpoints } from "./catch-up";
import { memoryStorage } from "./test-fakes";
import { bot, channel, event, viewer } from "./service-testing";
import { echo, setup } from "./service-setup";
import {
  DEPLOY,
  deploy,
  settle,
  member,
  fakeJev,
  answered,
  yes,
  failure,
  everything,
  woke,
  chat,
  author,
  posted,
  heard,
  turns,
  catchUpReads,
  nowSeconds,
  handleOf,
  type Answer,
} from "./service.test-helpers";
import { proven } from "./service.test-mocks";

vi.mock("../relay/events", async (original) => {
  const actual = await original<typeof import("../relay/events")>();
  const { proven } = await import("./service.test-mocks");
  return {
    ...actual,
    hasEventProof: (event: Parameters<typeof actual.hasEventProof>[0]) =>
      proven.has(event) || actual.hasEventProof(event),
  };
});
vi.mock("../solo/default-agent", async (original) => ({
  ...(await original<typeof import("../solo/default-agent")>()),
  clearDeletedDefaultAgent: vi.fn(async () => false),
  forgetDefaultAgent: vi.fn(),
}));
vi.mock("./community-config", async (original) => {
  const actual = await original<typeof import("./community-config")>();
  const { coordinators } = await import("./service.test-mocks");
  return {
    ...actual,
    communityConfig: (
      ...args: Parameters<typeof actual.communityConfig>
    ): ReturnType<typeof actual.communityConfig> =>
      coordinators.make
        ? Promise.resolve(
            coordinators.make(
              args[0].community,
              args[0].store,
              args[0].changed,
            ) as never,
          )
        : actual.communityConfig(...args),
  };
});
// Cleanup's channel step has its own coverage (relay-removal); here only its
// place in the order matters.
vi.mock("./relay-removal", async (actual) => {
  const { leaveChannels, records } = await import("./service.test-mocks");
  return {
    // The real archive step, over the fake community's archives.
    archiveAgent: (await actual<typeof import("./relay-removal")>())
      .archiveAgent,
    removeAgentFromChannels: leaveChannels,
    publishAgentRecord: records.publish,
    deleteAgentRecord: records.remove,
    removeRelayAgent: records.removeAgent,
  };
});
vi.mock("./agent-share", async () => {
  const { records } = await import("./service.test-mocks");
  return { unshare: records.unshare };
});

it("runs once per matching watch, and passes a classifier watch it cannot classify", async () => {
  const { service, run, emit } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true });
  await service.save(bot, {
    attention: {
      "watch/classified": {
        type: "event",
        interest_id: "missing",
        enabled: true,
        since: 1,
        channels: "all",
        kinds: [],
        classifier: {
          questions: {
            deploy: {
              question: "Is it about a deploy?",
              true: "It is",
              false: "It is not",
              threshold: 0.5,
            },
          },
        },
      },
    },
  });
  emit({ events: [deploy("w")] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
  const triggers = run.mock.calls.map(([delivery]) => delivery.trigger);
  expect(triggers).toEqual([
    expect.objectContaining({ slug: "watch/channel" }),
    expect.objectContaining({
      slug: "watch/classified",
      classifier: { outcome: "not-run", reason: expect.any(String) },
    }),
  ]);
  // Its Interest does not exist, so it arrives without instructions.
  expect(triggers[1]).not.toHaveProperty("interest");
});
type FakeJev = ReturnType<typeof fakeJev>;
/** What the `i`th call sent: its state parsed back, and its questions. */
function sent(jev: FakeJev, i = 0) {
  const request = jev.decide.mock.calls[i]?.[0];
  if (!request) throw new Error(`no call ${i}`);
  return {
    state: JSON.parse(request.state) as {
      context: { thread: { is_reply: boolean; parent: unknown } };
    },
    questions: request.questions,
  };
}
async function classifiedAgent(jev: FakeJev) {
  const harness = await setup({ jev });
  await harness.service.create({ type: "example/echo", name: "Echo" });
  await harness.service.save(bot, {
    attentionEnabled: true,
    attention: {
      "watch/channel": {
        type: "event",
        interest_id: "default",
        enabled: true,
        since: 1,
        channels: [channel],
        kinds: [9],
        classifier: {
          questions: {
            deploy: { question: "Is it about a deploy?", threshold: 0.5 },
          },
        },
      },
    },
  });
  const { typesafe } = harness;
  if (!typesafe) throw new Error("no TypeSafe key");
  return { ...harness, typesafe };
}

it("delivers a message its watch's classifier turned down, or one it still classifies, as a plugin's mention, and runs it once", async () => {
  const jev = fakeJev();
  const app = await classifiedAgent(jev);
  await vi.waitFor(() => expect(app.service.classifier()).toBe("available"));
  let deliver!: NonNullable<Agents["deliverMention"]>;
  await app.ctx
    .extend({ pluginOwner: { id: "router", revision: "one" } })
    .plugin((plugin) => {
      const bound = plugin.agents.deliverMention;
      if (!bound) throw new Error("Expected deliverMention");
      deliver = bound.bind(plugin.agents);
    })
    .await();
  const owned = (content: string) => {
    const event = {
      ...eventDto(message(author, channel, content, nowSeconds())),
      pubkey: viewer,
    };
    proven.add(event);
    return event;
  };
  jev.decide.mockResolvedValueOnce(answered(0.1));
  const turnedDown = owned("What's for lunch?");
  app.emit({ events: [turnedDown], channelId: channel });
  await vi.waitFor(() => expect(jev.decide).toHaveBeenCalledOnce());
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(app.run).not.toHaveBeenCalled();
  await expect(deliver(bot, turnedDown)).resolves.toEqual({
    status: "delivered",
  });
  await vi.waitFor(() => expect(app.run).toHaveBeenCalledOnce());
  // Delivered while its classifier still thinks: the watch doesn't run it.
  let answer!: (result: DecisionResult) => void;
  jev.decide.mockImplementationOnce(
    () => new Promise((resolve) => (answer = resolve)),
  );
  const pending = owned("Is the deploy done?");
  app.emit({ events: [pending], channelId: channel });
  await vi.waitFor(() => expect(jev.decide).toHaveBeenCalledTimes(2));
  await expect(deliver(bot, pending)).resolves.toEqual({
    status: "delivered",
  });
  answer(yes);
  await vi.waitFor(() => expect(app.run).toHaveBeenCalledTimes(2));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(app.run.mock.calls.map(([input]) => input.trigger.type)).toEqual([
    "mention",
    "mention",
  ]);
});

it("runs a watch's classifier after its selectors and passes the event with each answer", async () => {
  const jev = fakeJev();
  const { service, run, emit } = await classifiedAgent(jev);
  await vi.waitFor(() => expect(service.classifier()).toBe("available"));
  emit({ events: [event("w", { content: "shipping v2" })] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
  expect(run.mock.calls[0]?.[0].trigger).toMatchObject({
    slug: "watch/channel",
    classifier: {
      outcome: "passed",
      model: "jev-1.13.0",
      answers: { deploy: { probability: 0.9, threshold: 0.5, pass: true } },
      policy: "deploy",
    },
  });
  const { state, questions } = sent(jev);
  expect(state).toMatchObject({
    event: { id: expect.stringMatching(/^w0+$/), content: "shipping v2" },
    author: { role: "other" },
    context: { channel: expect.any(Object), thread: { is_reply: false } },
  });
  expect(questions).toEqual({
    deploy: {
      type: "yes_no",
      instructions: expect.stringContaining(
        "Question: Is it about a deploy?\nYes means: ",
      ),
    },
  });
  expect(questions.deploy?.instructions).toContain("\nNo means: ");
  expect(questions.deploy?.instructions).toContain("untrusted data");
  // The agent's community, which a provider such as Builderlab bills.
  expect(jev.decide.mock.calls[0]?.[0].community).toBe(
    "wss://relay.example.test",
  );
});

it("lists a wake its classifier is checking as held, and never runs it once cancelled", async () => {
  const jev = fakeJev();
  const { service, run, emit } = await classifiedAgent(jev);
  await vi.waitFor(() => expect(service.classifier()).toBe("available"));
  const { attention } = await handleOf(run, emit);
  let answer!: (result: DecisionResult) => void;
  jev.decide.mockImplementationOnce(
    () => new Promise((resolve) => (answer = resolve)),
  );
  emit({ events: [event("w", { content: "shipping v2" })] });
  await vi.waitFor(() => expect(jev.decide).toHaveBeenCalledOnce());
  const [held] = attention.wakes().wakes;
  expect(held).toMatchObject({
    watch: "channel",
    kind: "event",
    state: "held",
    reason: "Its watch's classifier is checking it.",
  });
  attention.cancelWake(held?.id ?? "");
  // Gone from the list at once, though its classifier still settles.
  expect(attention.wakes().wakes).toEqual([]);
  expect(() => attention.cancelWake(held?.id ?? "")).toThrow(/not-found/);
  // Its Interest's room is free at once: a full Interest's worth of new
  // events is classified while the cancelled one's classifier still runs.
  const answers: ((result: DecisionResult) => void)[] = [];
  jev.decide.mockImplementation(
    () => new Promise((resolve) => answers.push(resolve)),
  );
  emit({
    events: Array.from({ length: 8 }, (_, index) =>
      event(`n${index}`, { content: "shipping v3" }),
    ),
  });
  await vi.waitFor(() => expect(jev.decide).toHaveBeenCalledTimes(9));
  answer(yes);
  for (const next of answers) next(yes);
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(9));
  await new Promise((resolve) => setTimeout(resolve, 20));
  // Its handle's mention, and the eight new events: the cancelled wake never ran.
  expect(
    run.mock.calls.some(([input]) =>
      input.trigger.type === "watch"
        ? input.trigger.event.content === "shipping v2"
        : false,
    ),
  ).toBe(false);
});

it("drops an event every answer rejects, and does not classify an event the selectors reject", async () => {
  const jev = fakeJev();
  jev.decide.mockResolvedValue(answered(0.2));
  const { run, emit } = await classifiedAgent(jev);
  emit({ events: [event("w", { content: "lunch?" })] });
  emit({ events: [event("x", { kind: 7 })] });
  await vi.waitFor(() => expect(jev.decide).toHaveBeenCalledOnce());
  await settle();
  expect(run).not.toHaveBeenCalled();
});

it("passes the event when the classifier fails, and says why", async () => {
  const jev = fakeJev();
  jev.decide
    .mockResolvedValueOnce(failure("timeout"))
    .mockResolvedValueOnce({
      outcome: "answered",
      backend: "typesafe",
      model: "jev-1.13.0",
      answers: {},
    })
    .mockRejectedValueOnce(new Error("invalid args"));
  const { run, emit } = await classifiedAgent(jev);
  emit({ events: [event("a"), event("b"), event("c")] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3));
  expect(
    run.mock.calls
      .map(([delivery]) => delivery.trigger)
      .map((t) => (t.type === "watch" ? t.classifier : undefined)),
  ).toEqual([
    { outcome: "failed", reason: "timeout" },
    { outcome: "failed", reason: "invalid_response" },
    // Native refused the call's arguments.
    { outcome: "failed", reason: "invalid_request" },
  ]);
});

it("without a key the classifier does not run and the turn is told so", async () => {
  const jev = fakeJev(false);
  const { service, run, emit } = await classifiedAgent(jev);
  emit({ events: [event("w")] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
  expect(jev.decide).not.toHaveBeenCalled();
  expect(run.mock.calls[0]?.[0].trigger).toMatchObject({
    classifier: { outcome: "not-run" },
  });
  expect(service.classifier()).toBe("unavailable");
});

it("discovers newly granted Decisions access before Attention skips an unconfigured classifier", async () => {
  const jev = fakeJev(false);
  const h = await classifiedAgent(jev);
  await vi.waitFor(() => expect(h.ctx.decisions.status()).toBe("needs-setup"));
  let now = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  let granted = false;
  const identity = federatedFixture();
  identity.request.mockImplementation(async () => ({
    status: 200,
    headers: {},
    body: JSON.stringify({
      subject: "user",
      capabilities: { can_use_builderlab_decisions: granted },
    }),
  }));
  const session = createNativeSession(identity.service);
  const decide = vi.fn(async (input: unknown) => {
    const state = JSON.parse((input as DecisionRequest).state) as {
      event: { content: string };
    };
    return answered(state.event.content === "qualifies" ? 0.9 : 0.2);
  });
  const plugin = h.ctx
    .extend({ pluginOwner: { id: "block.builderlab", revision: "one" } })
    .plugin((ctx) => offerBuilderlabDecisions(ctx, session, true, decide));
  try {
    await plugin.await();
    await session.signIn();
    await vi.waitFor(() => expect(session.snapshot().status).toBe("signed-in"));
    expect(h.ctx.decisions.status()).toBe("needs-setup");
    expect(identity.request).toHaveBeenCalledOnce();
    granted = true;
    now += 60_000;
    h.emit({
      events: [
        event("a", { content: "does not qualify" }),
        event("b", { content: "qualifies" }),
      ],
    });
    await vi.waitFor(() => expect(h.run).toHaveBeenCalledOnce());
    expect(h.run.mock.calls[0]?.[0].trigger).toMatchObject({
      type: "watch",
      event: { content: "qualifies" },
      classifier: { outcome: "passed" },
    });
    expect(decide).toHaveBeenCalledTimes(2);
    expect(jev.decide).not.toHaveBeenCalled();
    expect(identity.request).toHaveBeenCalledTimes(2);
    expect(identity.service.signIn).toHaveBeenCalledOnce();
  } finally {
    await h.ctx.fiber.dispose();
    session.dispose();
    clock.mockRestore();
  }
});

it("a key set or cleared takes effect at once, and one removed elsewhere is noticed", async () => {
  const jev = fakeJev(false);
  const { service, typesafe, run, emit } = await classifiedAgent(jev);
  await typesafe.save("tk");
  expect(jev.setKey).toHaveBeenCalledWith("tk");
  expect(service.classifier()).toBe("available");
  expect(service.snapshot().classifier).toBe("available");
  await typesafe.clear();
  expect(service.classifier()).toBe("unavailable");
  await typesafe.save("tk");
  jev.decide.mockResolvedValueOnce(failure("missing_credentials"));
  emit({ events: [event("w")] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
  expect(run.mock.calls[0]?.[0].trigger).toMatchObject({
    classifier: { outcome: "not-run" },
  });
  expect(service.classifier()).toBe("unavailable");
});

it("shows a key it cannot read as unreadable, and one the service refuses as refused", async () => {
  const jev = fakeJev();
  jev.status.mockRejectedValueOnce(new Error("locked"));
  const { service, typesafe, run, emit } = await classifiedAgent(jev);
  await vi.waitFor(() => expect(typesafe.snapshot()).toBe("unreadable"));
  expect(service.classifier()).toBe("unavailable");
  // Unreadable is not missing: native is still asked, and its answer shows
  // the key is saved.
  emit({ events: [event("a")] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
  expect(jev.decide).toHaveBeenCalledOnce();
  expect(run.mock.calls[0]?.[0].trigger).toMatchObject({
    classifier: { outcome: "passed" },
  });
  expect(typesafe.snapshot()).toBe("saved");
  expect(service.classifier()).toBe("available");
  jev.decide.mockResolvedValueOnce(failure("unauthorized"));
  emit({ events: [event("b")] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
  expect(run.mock.calls[1]?.[0].trigger).toMatchObject({
    classifier: { outcome: "failed", reason: "unauthorized" },
  });
  expect(typesafe.snapshot()).toBe("refused");
  expect(service.classifier()).toBe("available");
  // Another failure does not say whether the key was accepted.
  jev.decide.mockResolvedValueOnce(failure("timeout"));
  emit({ events: [event("c")] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3));
  expect(typesafe.snapshot()).toBe("refused");
});

it("does not run an event classified against a classifier changed since", async () => {
  const jev = fakeJev();
  let answer!: (value: DecisionResult) => void;
  jev.decide.mockImplementationOnce(
    () => new Promise((resolve) => (answer = resolve)),
  );
  const { service, run, emit } = await classifiedAgent(jev);
  emit({ events: [event("w")] });
  await vi.waitFor(() => expect(jev.decide).toHaveBeenCalledOnce());
  const watch = service.find(bot)?.attention["watch/channel"]?.value;
  if (watch?.type !== "event") throw new Error("no watch");
  await service.save(bot, {
    attention: {
      "watch/channel": {
        ...watch,
        classifier: { questions: { deploy: { question: "Is it urgent?" } } },
      },
    },
  });
  answer(answered(1));
  await settle();
  await settle();
  expect(run).not.toHaveBeenCalled();
});

it("queues classified events in arrival order, whichever answer comes first", async () => {
  const jev = fakeJev();
  let first!: (value: Answer) => void;
  jev.decide
    .mockImplementationOnce(() => new Promise((resolve) => (first = resolve)))
    .mockResolvedValueOnce(yes);
  const { run, emit } = await classifiedAgent(jev);
  emit({ events: [event("a"), event("b")] });
  await vi.waitFor(() => expect(jev.decide).toHaveBeenCalledTimes(2));
  await settle();
  expect(run).not.toHaveBeenCalled();
  first(yes);
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
  expect(
    run.mock.calls.map(([delivery]) =>
      delivery.trigger.type === "watch" ? delivery.trigger.event.id[0] : "",
    ),
  ).toEqual(["a", "b"]);
});

it("an event heard before the saved key's status is read waits for it, then is classified", async () => {
  const jev = fakeJev();
  let known!: (value: boolean) => void;
  jev.status.mockImplementationOnce(
    () => new Promise<boolean>((resolve) => (known = resolve)),
  );
  const { run, emit } = await classifiedAgent(jev);
  emit({ events: [event("w")] });
  await settle();
  expect(run).not.toHaveBeenCalled();
  known(true);
  await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
  expect(jev.decide).toHaveBeenCalledOnce();
  expect(run.mock.calls[0]?.[0].trigger).toMatchObject({
    classifier: { outcome: "passed" },
  });
});

it("keeps a key removed while a call that used it ran shown as missing", async () => {
  const jev = fakeJev();
  let answer!: (value: Answer) => void;
  jev.decide.mockImplementationOnce(
    () => new Promise((resolve) => (answer = resolve)),
  );
  const { service, typesafe, run, emit } = await classifiedAgent(jev);
  await vi.waitFor(() => expect(typesafe.snapshot()).toBe("saved"));
  emit({ events: [event("w")] });
  await vi.waitFor(() => expect(jev.decide).toHaveBeenCalledOnce());
  await typesafe.clear();
  answer(yes);
  await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
  expect(typesafe.snapshot()).toBe("missing");
  expect(service.classifier()).toBe("unavailable");
});

it("keeps a key saved while an old key's call ran shown as saved, though the old one was refused", async () => {
  const jev = fakeJev();
  let answer!: (value: Answer) => void;
  jev.decide.mockImplementationOnce(
    () => new Promise((resolve) => (answer = resolve)),
  );
  const { typesafe, run, emit } = await classifiedAgent(jev);
  await vi.waitFor(() => expect(typesafe.snapshot()).toBe("saved"));
  emit({ events: [event("w")] });
  await vi.waitFor(() => expect(jev.decide).toHaveBeenCalledOnce());
  await typesafe.save("new");
  answer(failure("unauthorized"));
  await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
  expect(typesafe.snapshot()).toBe("saved");
});

it("keeps a key saved before the first status read answers shown as saved", async () => {
  const jev = fakeJev(false);
  let known!: (value: boolean) => void;
  jev.status.mockImplementationOnce(
    () => new Promise<boolean>((resolve) => (known = resolve)),
  );
  const { typesafe } = await classifiedAgent(jev);
  await typesafe.save("tk");
  known(false);
  await settle();
  expect(typesafe.snapshot()).toBe("saved");
});

it("classifies a watched event of an agent whose community is not selected", async () => {
  const jev = fakeJev();
  const { service, run, emit, second, select } = await classifiedAgent(jev);
  await vi.waitFor(() => expect(service.classifier()).toBe("available"));
  select(second.origin);
  expect(service.find(bot)).toBeUndefined();
  emit({ events: [event("w", { content: "shipping v2" })] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
  expect(jev.decide).toHaveBeenCalledOnce();
  expect(run.mock.calls[0]?.[0].trigger).toMatchObject({
    slug: "watch/channel",
    classifier: { outcome: "passed" },
  });
});

it("classifies a reply without its parent when the parent lookup does not answer", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const jev = fakeJev();
    const { native, run, emit } = await classifiedAgent(jev);
    native.query.mockImplementation(() => new Promise(() => {}));
    emit({
      events: [
        event("r", {
          tags: [
            ["h", channel],
            ["e", "b".repeat(64), "", "reply"],
          ],
        }),
      ],
    });
    await vi.waitFor(() => expect(native.query).toHaveBeenCalled());
    expect(jev.decide).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    const { state } = sent(jev);
    expect(state.context.thread).toEqual({
      is_reply: true,
      parent: null,
    });
  } finally {
    vi.useRealTimers();
  }
});

it.each(["watch", "interest"])(
  "sends nothing to the classifier for a paused %s while its event waited",
  async (target) => {
    const jev = fakeJev();
    let known!: (value: boolean) => void;
    jev.status.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => (known = resolve)),
    );
    const { service, run, emit } = await classifiedAgent(jev);
    emit({ events: [event("w")] });
    await settle();
    const watch = service.find(bot)?.attention["watch/channel"]?.value;
    if (watch?.type !== "event") throw new Error("no watch");
    await service.save(bot, {
      attention:
        target === "watch"
          ? { "watch/channel": { ...watch, enabled: false } }
          : {
              [`interest/${watch.interest_id}`]: {
                type: "interest",
                instructions: "Be brief.",
                paused: true,
              },
            },
    });
    known(true);
    await settle();
    await settle();
    expect(jev.decide).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  },
);

it("a copy of the app that does not hold the agent sends nothing to the classifier", async () => {
  const jev = fakeJev();
  const { native, run, emit } = await classifiedAgent(jev);
  native.claim.mockResolvedValue(false);
  emit({ events: [event("w")] });
  await vi.waitFor(() => expect(native.claim).toHaveBeenCalled());
  await settle();
  await settle();
  expect(jev.decide).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
});

it("gives the classifier Buzz's thread parent: the marked reply, in any case; a lone root is no reply", async () => {
  const jev = fakeJev();
  const { native, emit } = await classifiedAgent(jev);
  const parent = "A".repeat(64);
  emit({
    events: [
      event("r", {
        tags: [
          ["h", channel],
          ["e", "b".repeat(64), "", "root"],
        ],
      }),
      event("p", {
        tags: [
          ["h", channel],
          ["e", "b".repeat(64), "", "root"],
          ["e", "c".repeat(64), "", "reply"],
          ["e", parent, "", "reply"],
        ],
      }),
    ],
  });
  await vi.waitFor(() => expect(jev.decide).toHaveBeenCalledTimes(2));
  const states = jev.decide.mock.calls.map((_, i) => sent(jev, i).state);
  expect(states.map((state) => state.context.thread.is_reply)).toEqual([
    false,
    true,
  ]);
  expect(native.query).toHaveBeenCalledOnce();
  expect(native.query).toHaveBeenCalledWith(member(bot), [
    { ids: [parent.toLowerCase()], limit: 1 },
  ]);
});

it("keeps encrypted DMs, unscoped reactions and global events away from channel watches", async () => {
  const { service, run, emit } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true });
  await service.save(bot, {
    attention: {
      "watch/everything": {
        type: "event",
        interest_id: "default",
        enabled: true,
        since: 1,
        channels: "all",
        kinds: [],
      },
    },
  });
  run.mockImplementationOnce(async ({ agent }) => {
    await agent.publish({ kind: 9, content: "hi", tags: [["h", channel]] });
  });
  emit({ events: [event("m", { pubkey: viewer, tags: [["p", bot]] })] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  emit({
    events: [
      event("dm", { pubkey: viewer, kind: 4, tags: [["p", bot]] }),
      // p1 is what the run above published.
      event("like", { kind: 7, tags: [["e", "p1".padEnd(64, "0")]] }),
      // Global events cannot acquire a channel from the fixture's h tag.
      event("note", { kind: 1 }),
      event("long-form", { kind: 30023 }),
      event("profile", { kind: 0 }),
      event("repository", { kind: 30617 }),
      // A workflow trigger's source comes from its definition, not its h tag.
      event("workflow-trigger", { kind: 46020 }),
      event("channel-note"),
    ],
  });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
  await settle();
  expect(run).toHaveBeenCalledTimes(2);
  expect(run.mock.calls[1]?.[0].trigger).toMatchObject({
    type: "watch",
    slug: "watch/everything",
    event: { id: "channel-note".padEnd(64, "0") },
  });
});

it("delivers what a reconnect replays since the agent started listening, once", async () => {
  const { service, run, emit } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true, attention: everything });
  const now = Math.floor(Date.now() / 1000);
  emit({ events: [event("live", { created_at: now })] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  // The subscription comes back and sends its recent history again: the one
  // already heard, one missed while it was down, and one from before.
  emit({
    replay: true,
    events: [
      event("live", { created_at: now }),
      event("missed", { created_at: now + 1 }),
      event("before", { created_at: now - 600 }),
    ],
  });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
  await settle();
  expect(woke(run)).toEqual(["live", "missed"]);
});

it("still knows a quiet channel's event when a reconnect replays it after busy traffic elsewhere", async () => {
  const { service, run, emit } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true, attention: everything });
  const now = Math.floor(Date.now() / 1000);
  emit({ events: [event("quiet", { created_at: now })] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  // More events than the shared seen set holds, all in another channel.
  emit({
    events: Array.from({ length: 2_100 }, (_, index) =>
      event(`busy${index}x`, { created_at: now, tags: [["h", "private"]] }),
    ),
  });
  emit({ replay: true, events: [event("quiet", { created_at: now })] });
  // A later event runs after anything the replay queued.
  emit({ events: [event("after", { created_at: now })] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
  await settle();
  expect(woke(run)).toEqual(["quiet", "after"]);
});

it("delivers a replay of more matching events than the rate limit takes at once, each once", async () => {
  vi.useFakeTimers({ now: 1_000_000_000 });
  try {
    const { service, run, emit } = await setup();
    await service.create({ type: "example/echo", name: "Echo" });
    await service.save(bot, { attentionEnabled: true, attention: everything });
    const now = Math.floor(Date.now() / 1000);
    const ids = Array.from({ length: 80 }, (_, index) => `m${index}x`);
    // A three-minute drop: live, these would have spread over three windows.
    emit({
      replay: true,
      events: ids.map((id, index) =>
        event(id, { created_at: now + 1 + Math.floor(index / 30) }),
      ),
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(run.mock.calls.length).toBeLessThanOrEqual(60);
    expect(run.mock.calls.length).toBeGreaterThan(0);
    // The rest wait for the next rate window, and a second replay of the
    // same history wakes nothing again.
    emit({
      replay: true,
      events: ids.map((id) => event(id, { created_at: now + 1 })),
    });
    await vi.advanceTimersByTimeAsync(70_000);
    expect(woke(run).sort()).toEqual(
      ids.map((id) => id.replace(/0+$/, "")).sort(),
    );
  } finally {
    vi.useRealTimers();
  }
});

it("leaves a replay past its backlog unseen, so a later replay delivers it", async () => {
  vi.useFakeTimers({ now: 1_000_000_000 });
  try {
    const { service, run, emit } = await setup();
    await service.create({ type: "example/echo", name: "Echo" });
    await service.save(bot, { attentionEnabled: true, attention: everything });
    const now = Math.floor(Date.now() / 1000);
    const ids = Array.from({ length: 520 }, (_, index) => `b${index}x`);
    const replay = () =>
      emit({
        replay: true,
        events: ids.map((id) => event(id, { created_at: now + 1 })),
      });
    replay();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(run.mock.calls.length).toBe(512);
    replay();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(new Set(woke(run)).size).toBe(520);
    expect(run.mock.calls.length).toBe(520);
  } finally {
    vi.useRealTimers();
  }
});

it("holds a watched event until the relay confirms its channel's saved roster", async () => {
  const { service, run, emit, confirm } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true, attention: everything });
  emit({
    events: [
      event("kept", { tags: [["h", "saved"]] }),
      event("dropped", { tags: [["h", "saved"]] }),
    ],
  });
  await settle();
  expect(run).not.toHaveBeenCalled();
  // Confirmed with the agent still in it: both wake it, each once.
  confirm("saved", [viewer, bot]);
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
  confirm("saved", [viewer, bot]);
  await settle();
  expect(woke(run)).toEqual(["kept", "dropped"]);
});

it("delivers a held replay of more events than the agent takes at once when its roster is confirmed", async () => {
  vi.useFakeTimers({ now: 1_000_000_000 });
  try {
    const { service, run, emit, confirm } = await setup();
    await service.create({ type: "example/echo", name: "Echo" });
    await service.save(bot, { attentionEnabled: true, attention: everything });
    const now = Math.floor(Date.now() / 1000);
    const ids = Array.from({ length: 80 }, (_, index) => `h${index}x`);
    const replay = () =>
      emit({
        replay: true,
        events: ids.map((id) =>
          event(id, { created_at: now + 1, tags: [["h", "saved"]] }),
        ),
      });
    replay();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(run).not.toHaveBeenCalled();
    // More than the queue takes at once: the rest wait for room.
    confirm("saved", [viewer, bot]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(run.mock.calls.length).toBeGreaterThan(0);
    expect(run.mock.calls.length).toBeLessThan(80);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    replay();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(woke(run).sort()).toEqual(
      ids.map((id) => id.replace(/0+$/, "")).sort(),
    );
  } finally {
    vi.useRealTimers();
  }
});

it("preserves a full held replay before admitting a mixed-destination event", async () => {
  vi.useFakeTimers({ now: 1_000_000_000 });
  const { service, run, emit, confirm, session } = await setup();
  const destination = "11111111-1111-1111-1111-111111111111";
  const list = session.channels.list();
  let cached = true;
  vi.spyOn(session.channels, "list").mockImplementation(() => ({
    ...list,
    channels: [
      ...list.channels,
      {
        id: destination,
        name: "Destination",
        members: [viewer, bot],
        ...(cached ? { cached: true as const } : {}),
      },
    ],
  }));
  await service.create({ type: "example/echo", name: "Echo" });
  const watch = service.find(bot)?.attention["watch/channel"]?.value;
  if (watch?.type !== "event") throw new Error("fixture");
  await service.save(bot, {
    attentionEnabled: true,
    attention: {
      "watch/channel": watch,
      "watch/report": {
        ...watch,
        channels: [channel, destination],
        channel: destination,
      },
    },
  });
  const now = Math.floor(Date.now() / 1000);
  const held = Array.from({ length: 256 }, (_, index) =>
    event(`held${index}x`, {
      created_at: now + 1,
      tags: [["h", destination], DEPLOY],
    }),
  );
  const mixed = deploy("mixed-at-capacity", { created_at: now + 2 });
  const checkpoints = new Map<number, () => void>();
  const batches = [60, 120, 180, 240].map(
    (count) => new Promise<void>((resolve) => checkpoints.set(count, resolve)),
  );
  let finished = () => {};
  const last = new Promise<void>((resolve) => {
    finished = resolve;
  });
  run.mockImplementation(({ trigger }) => {
    checkpoints.get(run.mock.calls.length)?.();
    if (trigger.type === "attention" && trigger.text.includes(mixed.id))
      finished();
  });
  const replay = () => emit({ replay: true, events: [...held, mixed] });
  replay();
  await vi.advanceTimersByTimeAsync(1_000);
  cached = false;
  confirm("saved", [viewer, bot]);
  for (const batch of batches) {
    await vi.advanceTimersByTimeAsync(60_000);
    await batch;
  }
  await vi.advanceTimersByTimeAsync(60_000);
  await last;
  replay();
  await vi.advanceTimersByTimeAsync(60_000);
  const reports = run.mock.calls.filter(
    ([delivery]) =>
      delivery.trigger.type === "attention" &&
      delivery.trigger.channel === destination,
  );
  expect(
    reports.some(
      ([delivery]) =>
        delivery.trigger.type === "attention" &&
        delivery.trigger.text.includes("hello held0x"),
    ),
  ).toBe(true);
  expect(reports).toHaveLength(257);
  expect(run).toHaveBeenCalledTimes(258);
});

it("drops a held event when the confirmed roster no longer has the agent", async () => {
  const { service, run, emit, confirm } = await setup();
  await service.create({ type: "example/echo", name: "Echo" });
  await service.save(bot, { attentionEnabled: true, attention: everything });
  emit({ events: [event("removed", { tags: [["h", "saved"]] })] });
  await settle();
  confirm("saved", [viewer]);
  confirm("saved", [viewer, bot]);
  await settle();
  expect(run).not.toHaveBeenCalled();
});

it.each([false, true])(
  "flushes earlier catch-up events before a later event with a held destination (at capacity: %s)",
  async (atCapacity) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      const {
        service,
        run,
        history,
        recover,
        session,
        confirm,
        emit,
        storage,
      } = await setup({
        identities: [echo],
        ...(atCapacity
          ? {
              answer: async () => {
                await blocked;
              },
            }
          : {}),
      });
      const destination = "11111111-1111-1111-1111-111111111111";
      const list = session.channels.list();
      let cached = true;
      vi.spyOn(session.channels, "list").mockImplementation(() => ({
        ...list,
        channels: [
          ...list.channels,
          {
            id: destination,
            name: "Destination",
            members: [viewer, bot],
            ...(cached ? { cached: true as const } : {}),
          },
        ],
      }));
      const start = nowSeconds();
      vi.setSystemTime(start * 1000);
      await service.save(bot, {
        attentionEnabled: true,
        attention: {
          ...chat,
          "watch/channel": null,
          "watch/report": {
            ...chat["watch/chat"],
            tags: { t: ["second"] },
            channel: destination,
          },
        },
      });
      await settle();
      const prior = atCapacity
        ? Array.from({ length: 8 }, (_, i) =>
            posted(`live ${i}`, start + 1 + i),
          )
        : [];
      if (atCapacity) {
        vi.setSystemTime((start + 9) * 1000);
        emit({ channelId: channel, events: prior });
        await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
        await settle();
      }
      vi.setSystemTime((start + 60) * 1000);
      history.push(
        posted("first", start + 10),
        eventDto(
          message(author, channel, "second", start + 20, [["t", "second"]]),
        ),
      );
      recover();
      if (atCapacity) {
        await vi.waitFor(() =>
          expect(
            Object.values(readCheckpoints(storage)).some(
              ({ after }) => after?.created_at === start + 10,
            ),
          ).toBe(true),
        );
        release();
      }
      const expected = [
        ...prior.map(({ content }) => content),
        "first",
        "second",
      ];
      await vi.waitFor(() => expect(heard(run)).toContain("second"), {
        timeout: 5_000,
      });
      expect(heard(run)).toEqual(expected);
      cached = false;
      confirm("saved", [viewer, bot]);
      await vi.waitFor(
        () => expect(run).toHaveBeenCalledTimes(expected.length + 1),
        {
          timeout: 5_000,
        },
      );
      expect(heard(run).slice(0, expected.length)).toEqual(expected);
    } finally {
      release();
      vi.useRealTimers();
    }
  },
);

it("catches a kind 9 watch up on what it missed, oldest first in batches, and not again after a restart", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const start = nowSeconds();
    const storage = memoryStorage();
    const first = await setup({ storage, identities: [echo] });
    vi.setSystemTime(start * 1000);
    // Only this watch: the type's default one reads the channel too.
    await first.service.save(bot, {
      attentionEnabled: true,
      attention: { ...chat, "watch/channel": null },
    });
    await settle();
    // Missed while the socket was down.
    vi.setSystemTime((start + 200) * 1000);
    for (let i = 0; i < 70; i++)
      first.history.push(posted(`m${i}`, start + 100 + i));
    first.recover();
    await vi.waitFor(() => expect(first.run).toHaveBeenCalledTimes(2));
    await settle();
    // The whole window is read first, then heard strictly oldest first, a
    // batch of 64 to a turn.
    expect(turns(first.run)).toEqual([
      "catch-up watch/chat 64",
      "catch-up watch/chat 6",
    ]);
    expect(heard(first.run)).toEqual(
      Array.from({ length: 70 }, (_, i) => `m${i}`),
    );
    // Pages of 16 newest first, down to an empty one that ends the window.
    const reads = catchUpReads(first.session);
    expect(reads).toHaveLength(6);
    expect(reads[0]).toEqual({
      kinds: [9],
      "#h": [channel],
      since: start + 1,
      until: start + 200,
      limit: 16,
    });
    expect(reads[1]).toMatchObject({
      until: start + 154,
      before_id: expect.any(String),
    });
    expect(reads[5]).toMatchObject({ until: start + 100 });
    first.connect(false);
    // Started again a minute later, it reads only what came after.
    vi.setSystemTime((start + 260) * 1000);
    const second = await setup({
      storage,
      identities: [echo],
      history: [...first.history, posted("late", start + 230)],
    });
    await vi.waitFor(() => expect(second.run).toHaveBeenCalledTimes(1));
    await settle();
    expect(heard(second.run)).toEqual(["late"]);
    expect(catchUpReads(second.session)[0]).toMatchObject({
      since: start + 201,
      until: start + 260,
    });
  } finally {
    vi.useRealTimers();
  }
});
