// What a machine's buzz-host says about its one Claude (`claude.*`, buzz-host
// README "Claude on this computer"), keeping only what these screens show. A
// sign-in address is never kept: `signInAddress` reads it from an answer at the
// moment it is opened.

export type ClaudeSignInMethod =
  | "subscription"
  | "api-key"
  | "setup-token"
  | "other";

export type ClaudeAgent = Readonly<{
  pubkey: string;
  name: string;
  running: boolean;
  /** Turning Claude on couldn't start it; doing that again tries again. */
  startFailed?: boolean;
  /** Claude is off, and turning it on leaves this one off: it was stopped by
   * hand before. */
  leftStopped?: boolean;
}>;

export type ClaudeInstall = Readonly<{
  state:
    | "idle"
    | "downloading"
    | "installing"
    | "done"
    | "failed"
    | "cancelled";
  percent?: number;
  error?: string;
}>;

/** One sign-in started from Buzz. */
export type ClaudeAttempt = Readonly<{
  state:
    | "idle"
    | "starting"
    | "waiting"
    | "checking"
    | "done"
    | "failed"
    | "timed-out"
    | "cancelled";
  error?: string;
}>;

export type ClaudeStatus = Readonly<{
  on: boolean;
  agents: readonly ClaudeAgent[];
  installed: boolean;
  /** Null when Claude can't be asked, such as before it is installed. */
  signedIn: boolean | null;
  method: ClaudeSignInMethod | null;
  /** Who set the API key in use: Buzz, or the person outside it. */
  keySource?: string;
  /** Who runs Claude for it, when `method` is `other`: Amazon Bedrock, say. */
  provider?: string;
  /** A subscription is signed in, even while something else is used instead.
   * Null when the machine can't tell. */
  subscription: boolean | null;
  /** Buzz saved an API key on that machine. */
  keySaved: boolean;
  install: ClaudeInstall;
  attempt: ClaudeAttempt;
}>;

const INSTALL_STATES = [
  "idle",
  "downloading",
  "installing",
  "done",
  "failed",
  "cancelled",
] as const;
const ATTEMPT_STATES = [
  "idle",
  "starting",
  "waiting",
  "checking",
  "done",
  "failed",
  "timed-out",
  "cancelled",
] as const;
const METHODS = ["subscription", "api-key", "setup-token", "other"] as const;

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : {};
const oneOf = <T extends string>(
  value: unknown,
  known: readonly T[],
): T | undefined => known.find((item) => item === value);
const words = (value: unknown) =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

export function parseInstall(raw: unknown): ClaudeInstall {
  const value = record(raw);
  const error = words(value.error);
  const percent =
    typeof value.percent === "number" && Number.isFinite(value.percent)
      ? Math.min(100, Math.max(0, Math.round(value.percent)))
      : undefined;
  return {
    state: oneOf(value.state, INSTALL_STATES) ?? "idle",
    ...(percent !== undefined ? { percent } : {}),
    ...(error ? { error } : {}),
  };
}

export function parseAttempt(raw: unknown): ClaudeAttempt {
  const value = record(raw);
  const error = words(value.error);
  return {
    state: oneOf(value.state, ATTEMPT_STATES) ?? "idle",
    ...(error ? { error } : {}),
  };
}

/** The page of a waiting sign-in, to open now and forget. Only Anthropic's own
 * pages are ever opened. */
export function signInAddress(raw: unknown): string | undefined {
  const { state, url } = record(raw);
  if (state !== "waiting" || typeof url !== "string") return undefined;
  try {
    const { protocol, hostname, port, username, password } = new URL(url);
    const theirs = ["claude.ai", "claude.com", "anthropic.com"].some(
      (host) => hostname === host || hostname.endsWith(`.${host}`),
    );
    const plain = protocol === "https:" && !port && !username && !password;
    return plain && theirs ? url : undefined;
  } catch {
    return undefined;
  }
}

/** `claude.status`; undefined for an answer that isn't one. */
export function parseClaudeStatus(raw: unknown): ClaudeStatus | undefined {
  const value = record(raw);
  if (typeof value.on !== "boolean") return undefined;
  const signIn = record(value.signIn);
  const source = words(signIn.source);
  const provider = words(signIn.provider);
  return {
    on: value.on,
    agents: (Array.isArray(value.agents) ? value.agents : []).flatMap(
      (agent) => {
        const { pubkey, name, running, startFailed, leftStopped } =
          record(agent);
        return typeof pubkey === "string" && /^[0-9a-f]{64}$/.test(pubkey)
          ? [
              {
                pubkey,
                name: words(name) ?? pubkey.slice(0, 8),
                running: running === true,
                ...(startFailed === true ? { startFailed } : {}),
                ...(leftStopped === true ? { leftStopped } : {}),
              },
            ]
          : [];
      },
    ),
    installed: record(value.claude).installed === true,
    signedIn: typeof signIn.signedIn === "boolean" ? signIn.signedIn : null,
    method: oneOf(signIn.method, METHODS) ?? null,
    ...(source ? { keySource: source } : {}),
    ...(provider ? { provider } : {}),
    subscription:
      typeof signIn.subscription === "boolean" ? signIn.subscription : null,
    keySaved: record(signIn.key).set === true,
    install: parseInstall(value.install),
    attempt: parseAttempt(value.attempt),
  };
}

/** What a machine says went wrong, closed as the sentence it is shown as. */
export const sentence = (text: string) =>
  /[.!?…)]$/.test(text) ? text : `${text}.`;

/** Nothing to answer with. Not said of a Claude that couldn't be asked. */
export const needsSignIn = ({
  signedIn,
  installed,
}: Pick<ClaudeStatus, "signedIn" | "installed">) =>
  signedIn === false || (signedIn === null && !installed);

const PROVIDERS: Readonly<Record<string, string>> = {
  bedrock: "Amazon Bedrock",
  vertex: "Google Vertex AI",
  foundry: "Microsoft Foundry",
};

/** How Claude is signed in, in words. */
export function signInLabel({
  method,
  keySource,
  provider,
}: Pick<ClaudeStatus, "method" | "keySource" | "provider">): string {
  switch (method) {
    case "subscription":
      return "Claude subscription";
    case "api-key":
      return keySource === "buzz" ? "API key" : "API key set outside Buzz";
    case "setup-token":
      return "Setup token";
    default:
      return (
        (provider && Object.hasOwn(PROVIDERS, provider)
          ? PROVIDERS[provider]
          : undefined) ?? "Set up outside Buzz"
      );
  }
}

/** Said when a subscription is there and Claude uses something else. */
export function insteadOfSubscription(
  { method, subscription }: ClaudeStatus,
  /** Somebody just signed in with one, whatever the machine can tell. */
  justSignedIn = false,
): string | undefined {
  if (!method || method === "subscription") return undefined;
  if (!subscription && !justSignedIn) return undefined;
  return method === "api-key"
    ? "This key is used and billed, not your subscription."
    : "This is used, not your subscription.";
}

/** "Scout, Mailroom and Quill"; more than `most` end in "and 4 more". */
export function names(list: readonly string[], most = 4): string {
  const shown = list.length > most ? list.slice(0, most - 1) : list;
  const rest = list.length - shown.length;
  const parts = rest ? [...shown, `${rest} more`] : [...shown];
  const last = parts.pop() ?? "";
  return parts.length ? `${parts.join(", ")} and ${last}` : last;
}

export const agentCount = (count: number) =>
  count === 0 ? "No agents yet" : `${count} agent${count === 1 ? "" : "s"}`;
