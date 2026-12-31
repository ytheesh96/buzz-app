// What Usage last showed for a choice of filters, kept in the usage cache so it
// shows at once after a restart. Only what the page draws is kept: sessions'
// requests run to tens of megabytes.
import type { Agent, SessionUsage } from "../../features/agents/service";
import type { UsageCache } from "../../features/agents/session-usage";
import type { Period, Stats } from "./stats";

export type Summary = Readonly<{
  savedAt: number;
  period: Period;
  result: Stats;
}>;

const SLOT = "usage-page";
/** Change it with the shape of `Summary`: others are then ignored. */
const VERSION = "1";

/** The agent without its configuration, which the page doesn't draw. */
const brief = ({ key, pubkey, name, picture, type, relay, owner }: Agent) =>
  ({ key, pubkey, name, picture, type, relay, owner }) as Agent;
const briefSession = ({
  id,
  title,
  channelId,
  root,
  lastAt,
  gaps,
}: SessionUsage) =>
  ({ id, title, channelId, root, lastAt, gaps }) as unknown as SessionUsage;

export function summarize(
  result: Stats,
  period: Period,
  savedAt: number,
): Summary {
  return {
    savedAt,
    period,
    result: {
      ...result,
      agents: result.agents.map((entry) => ({
        ...entry,
        agent: brief(entry.agent),
      })),
      routines: result.routines.map((entry) => ({
        ...entry,
        ...(entry.agent && { agent: brief(entry.agent) }),
      })),
      costliest: result.costliest.map((entry) => ({
        ...entry,
        agent: brief(entry.agent),
        session: briefSession(entry.session),
      })),
    },
  };
}

export async function loadSummary(cache: UsageCache, key: string) {
  const found = (await cache.load<Summary>(SLOT, key)).get(key);
  return found?.stamp === VERSION ? found.value : undefined;
}

export const saveSummary = (cache: UsageCache, key: string, summary: Summary) =>
  cache.save(SLOT, key, VERSION, summary);
