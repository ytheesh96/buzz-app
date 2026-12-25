// What went wrong on an agent's machine, in plain words.

/** How a machine that isn't answering reads: this app's own connection errors
 * (features/agents/machine-connection.ts) and the network's codes. */
const NO_ANSWER =
  /^Connection to buzz-host closed|^buzz-host did not answer|^Nothing answered at this address|\b(ECONN(REFUSED|RESET|ABORTED)|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|EPIPE)\b/;
/** A buzz-host from before the method existed. */
const TOO_OLD = /\bUnknown method\b/;

/** What buzz-host answers a save made over an older version, and a friend
 * whose access leaves something out. */
const LIMITS = [
  [
    /^CHANGED: Its instructions/,
    "Its instructions were changed somewhere else, so yours weren’t saved. Loading the new version replaces the text below; copy yours first if you need it.",
  ],
  [
    /Desktops are not enabled for this guest token/,
    "The person who shared this machine with you hasn’t allowed desktops.",
  ],
  [
    /Guest accounts can turn on Orchestrator only for sandboxed agents/,
    "On a machine shared with you, only agents in the Docker sandbox can do this.",
  ],
];

const textOf = (error) => String(error?.message ?? error ?? "");

export const isTooOld = (error) => TOO_OLD.test(textOf(error));

/** One plain line for a failed call. Any other error, such as a permission or
 * setup problem, is the machine's own answer, so it stays. */
export function plainProblem(error) {
  const text = textOf(error);
  if (NO_ANSWER.test(text))
    return "Its machine didn’t answer. Check that it’s on and connected.";
  if (TOO_OLD.test(text))
    return "Its machine runs an older buzz-host that can’t do this yet. Update buzz-host there.";
  return LIMITS.find(([answer]) => answer.test(text))?.[1] ?? text;
}
