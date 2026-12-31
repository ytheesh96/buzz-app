import manifest from "./manifest.json";

// Only this plugin's address grammar. General Buzz links belong to host Markdown.
export const PLUGIN_ID = manifest.id;
export const LEGACY_PLUGIN_ID = "com.squareup.docs";
export const PAGE_ID = "docs";
const UUID =
  /^(?!00000000-0000-0000-0000-000000000000$)[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

export function communityOrigin(input: string) {
  const value = input.trim();
  if (
    value.length > 2048 ||
    !/^(?:wss|https):\/\/[^/?#\\\s@]+\/?$/i.test(value)
  )
    throw new Error(
      "Use a secure community origin without credentials or a path.",
    );
  const url = new URL(value);
  url.protocol = "https:";
  if (url.hostname.endsWith(".")) url.hostname = url.hostname.slice(0, -1);
  return url.origin;
}

export type DocLinkOptions = Readonly<{ edit?: boolean }>;
export type ParsedDocLink = Readonly<{
  id: string;
  channel: string;
  community: string;
  edit?: false;
}>;

export function docLink(
  address: { id: string; channel: string },
  community: string,
  options?: DocLinkOptions,
) {
  if (!UUID.test(address.id) || !UUID.test(address.channel))
    throw new Error("Invalid doc address.");
  const url = new URL("buzz://plugin");
  url.searchParams.set("id", PLUGIN_ID);
  url.searchParams.set("page", PAGE_ID);
  url.searchParams.set("route.view", "doc");
  url.searchParams.set("route.community", communityOrigin(community));
  url.searchParams.set("route.channel", address.channel);
  url.searchParams.set("route.id", address.id);
  if (options?.edit === false) url.searchParams.set("route.edit", "false");
  return url.href;
}

/** An explicit working Doc address, distinct from the external plugin's routes. */
export function docLinkAddress(
  params: Readonly<Record<string, string>>,
): ParsedDocLink | undefined {
  const { id, channel, community, view, edit } = params;
  const sorted = Object.keys(params).sort().join();
  if (
    (sorted !== "channel,community,id,view" &&
      sorted !== "channel,community,edit,id,view") ||
    view !== "doc" ||
    (edit !== undefined && edit !== "true" && edit !== "false") ||
    !id ||
    !UUID.test(id) ||
    !channel ||
    !UUID.test(channel) ||
    !community
  )
    return;

  try {
    return {
      id,
      channel,
      community: communityOrigin(community),
      ...(edit === "false" ? { edit: false as const } : {}),
    };
  } catch {
    return;
  }
}

export function parseDocLink(value: string): ParsedDocLink | undefined {
  try {
    const url = new URL(value);
    const paramKeys = [...url.searchParams.keys()].sort().join();
    if (
      !/^buzz:\/\/plugin\/?\?/i.test(value) ||
      url.protocol !== "buzz:" ||
      url.hostname !== "plugin" ||
      url.username ||
      url.password ||
      url.port ||
      url.hash ||
      (url.pathname !== "" && url.pathname !== "/") ||
      (paramKeys !==
        "id,page,route.channel,route.community,route.id,route.view" &&
        paramKeys !==
          "id,page,route.channel,route.community,route.edit,route.id,route.view") ||
      ![PLUGIN_ID, LEGACY_PLUGIN_ID].includes(
        url.searchParams.get("id") ?? "",
      ) ||
      url.searchParams.get("page") !== PAGE_ID
    )
      return;
    return docLinkAddress(
      Object.fromEntries(
        [...url.searchParams]
          .filter(([key]) => key.startsWith("route."))
          .map(([key, value]) => [key.slice("route.".length), value]),
      ),
    );
  } catch {
    return;
  }
}
