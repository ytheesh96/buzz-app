import { expect, it } from "vitest";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  nip44,
} from "nostr-tools";
import {
  admitSidebar,
  decodeSidebar,
  signSidebar,
  validateSidebarPayload,
  SIDEBAR_PLAINTEXT_BYTES,
} from "./sidebar-signing.mjs";

const secret = generateSecretKey();
const other = generateSecretKey();

function rawEvent(coordinate, payload, key = secret, tags) {
  const author = getPublicKey(key);
  const conv = nip44.v2.utils.getConversationKey(key, author);
  try {
    return finalizeEvent(
      {
        kind: 30078,
        created_at: 100,
        content: nip44.v2.encrypt(JSON.stringify(payload), conv),
        tags: tags ?? [
          ["d", coordinate],
          ["t", coordinate],
        ],
      },
      key,
    );
  } finally {
    conv.fill(0);
  }
}

it("roundtrips sign, admit and decode for every sidebar coordinate including main-agent", () => {
  const agent = "ab".repeat(32);
  const cases = [
    [
      "channel-workspaces",
      {
        version: 1,
        sectionOrder: ["pages", "solo", "group:work"],
        sections: [{ id: "work", name: "Work", icon: "🏢", order: 0 }],
        assignments: { alpha: "work" },
      },
    ],
    [
      "channel-stars",
      { version: 1, channels: { alpha: { starred: true, updatedAt: 1 } } },
    ],
    [
      "channel-mutes",
      { version: 1, channels: { alpha: { muted: false, updatedAt: 2 } } },
    ],
    [
      "channel-workspace-sort",
      {
        version: 1,
        groups: { channels: "recent" },
        meta: {
          v: 1,
          g: { channels: [100, "1234567890abcdef", "recent"] },
        },
        pluginSort: {
          v: 1,
          g: {
            "section:work": [
              100,
              "1234567890abcdef",
              "plugin:example.sort/custom/by-age",
            ],
          },
        },
      },
    ],
    [
      "channel-workspace-filter",
      {
        version: 1,
        groups: { channels: "active" },
        activeWindowSeconds: { channels: 7 * 86400 },
        unreadsWindowSeconds: { channels: 86400 },
        meta: {
          v: 1,
          g: { channels: [100, "1234567890abcdef", "active"] },
        },
      },
    ],
    ["main-agent", { version: 1, agent }],
    ["main-agent", { version: 1, agent: null }],
  ];
  for (const [coordinate, payload] of cases) {
    const event = signSidebar({ coordinate, payload, createdAt: 100 }, secret);
    expect(() => admitSidebar(event, secret)).not.toThrow();
    expect(decodeSidebar([event], secret)).toEqual({ [coordinate]: payload });
  }
});

it("rejects arbitrary payloads, mismatched metadata projections, invalid compact filings and bad main-agent records", () => {
  const cases = [
    ["unknown-coordinate", { version: 1 }],
    ["channel-stars", { version: 2, channels: {} }],
    [
      "channel-workspaces",
      {
        version: 1,
        sectionOrder: [],
        sections: [],
        assignments: {},
        unexpected: true,
      },
    ],
    [
      "channel-workspaces",
      {
        version: 1,
        sectionOrder: [],
        sections: [{ id: "work", name: "Work", order: 0 }],
        filings: { work: ["a".repeat(64)] }, // Unpacked 64-hex ID must be compact.
      },
    ],
    [
      "channel-workspaces",
      {
        version: 1,
        sectionOrder: [],
        sections: [{ id: "work", name: "Work", order: 0 }],
        assignments: { alpha: "work" },
        packedUnfiled: ["alpha"], // packedUnfiled requires filings.
      },
    ],
    [
      "channel-workspaces",
      {
        version: 1,
        sectionOrder: [],
        sections: [],
        assignments: {},
        legacyImportClosed: true,
        removedSections: ["old"],
      },
    ],
    [
      "channel-workspaces",
      {
        version: 1,
        sectionOrder: [],
        sections: [{ id: "work", name: "Work", order: 0 }],
        assignments: {},
        unifiedOnly: "Ag", // Trailing bit set for 1 item.
      },
    ],
    [
      "channel-sort",
      {
        version: 1,
        groups: { channels: "alpha" },
        meta: { v: 1, g: { channels: [100, "1234567890abcdef", "recent"] } },
      },
    ],
    [
      "channel-sort",
      {
        version: 1,
        groups: { channels: 123 },
      },
    ],
    [
      "channel-sections",
      {
        version: 1,
        sections: [],
        assignments: {},
        meta: {
          v: 1,
          s: {
            old: {
              live: [100, "1234567890abcdef", false],
              name: [100, "1234567890abcdef", ""],
            },
          },
        },
      },
    ],
    [
      "channel-filter",
      {
        version: 1,
        groups: { channels: "active" },
        activeWindowSeconds: { channels: 3600 }, // Not a whole day.
      },
    ],
    [
      "channel-filter",
      {
        version: 1,
        groups: { channels: "unreads" },
        unreadsWindowSeconds: { channels: 3600 }, // Not a whole day.
      },
    ],
    ["main-agent", { version: 1, agent: "not-hex" }],
    ["main-agent", { version: 1, agent: null, extra: 1 }],
  ];
  for (const [coordinate, payload] of cases) {
    expect(() => validateSidebarPayload(coordinate, payload)).toThrow();
    expect(() =>
      signSidebar({ coordinate, payload, createdAt: 100 }, secret),
    ).toThrow();
  }
});

it("admitSidebar rejects wrong tags, foreign authors, tampered signatures and over-budget plaintext", () => {
  const validPayload = { version: 1, agent: null };
  expect(() =>
    admitSidebar(
      rawEvent("main-agent", validPayload, secret, [["d", "main-agent"]]),
      secret,
    ),
  ).toThrow();
  expect(() =>
    admitSidebar(
      rawEvent("main-agent", validPayload, secret, [
        ["d", "main-agent"],
        ["t", "main-agent"],
        ["extra", "1"],
      ]),
      secret,
    ),
  ).toThrow();
  expect(() =>
    admitSidebar(rawEvent("main-agent", validPayload, other), secret),
  ).toThrow();
  const signed = signSidebar(
    { coordinate: "main-agent", payload: validPayload, createdAt: 100 },
    secret,
  );
  expect(() =>
    admitSidebar({ ...signed, sig: "0".repeat(128) }, secret),
  ).toThrow();
  const oversized = {
    version: 1,
    channels: Object.fromEntries(
      Array.from({ length: 500 }, (_, i) => [
        `${String(i).padStart(4, "0")}-${"a".repeat(250)}`,
        { starred: true, updatedAt: 1 },
      ]),
    ),
  };
  expect(Buffer.byteLength(JSON.stringify(oversized))).toBeGreaterThan(
    SIDEBAR_PLAINTEXT_BYTES,
  );
  expect(() =>
    signSidebar(
      { coordinate: "channel-stars", payload: oversized, createdAt: 100 },
      secret,
    ),
  ).toThrow("Sidebar plaintext budget exceeded");
});
