// What an agent's Buzz tools need of its community, and where its replies go,
// the same for every harness.
import { relayKeyOf } from "../../buzz-mcp/app-client";
import { type AgentKey, pubkeyOf } from "../agents/membership";
import type { AgentReads } from "../agents/reads";
import { MemoryReads, READ_TIMEOUT_MS } from "./core-memory";

/** The community side of a harness's `appClient` options, through each
 * agent's reads as they are when asked. */
export class CommunityTools {
  private readonly shared = new MemoryReads();

  constructor(
    private readonly reads: (agent: AgentKey) => AgentReads | undefined,
  ) {}

  options(agent: AgentKey) {
    const reads = this.reads(agent);
    return {
      relayAuthor: reads?.relayAuthor?.(),
      signingAuthority: relayKeyOf(reads),
      archives: reads?.archives,
      searchFrom: reads?.searchFrom?.(),
      memories: (slug?: string, strong?: boolean) =>
        this.memories(agent, slug, { strong }),
      remembered: () => this.forget(agent),
    };
  }

  /** The agent's memory, or only entry `slug`, as its community's reads give
   * it. `stop` ends the read sooner than its own limit. */
  async memories(
    agent: AgentKey,
    slug?: string,
    {
      strong,
      stop,
    }: Readonly<{
      strong?: boolean | undefined;
      stop?: AbortSignal | undefined;
    }> = {},
  ) {
    const reads = this.reads(agent);
    if (!reads) throw new Error("Buzz is not connected");
    const limit = AbortSignal.timeout(READ_TIMEOUT_MS);
    return this.shared.read(
      reads,
      pubkeyOf(agent),
      stop ? AbortSignal.any([limit, stop]) : limit,
      slug,
      strong,
    );
  }

  /** After a memory write, a read that may have started before it is not
   * shared with later callers. */
  private forget(agent: AgentKey) {
    const reads = this.reads(agent);
    if (reads) this.shared.forget(reads.connection, pubkeyOf(agent));
  }
}

/** The tags that place an agent's reply under `parent`, or at the channel's
 * top level without one. `root` is the thread a subthread's parent is in. */
export const replyTags = (channel: string, parent?: string, root?: string) => [
  ["h", channel],
  ...(root ? [["e", root, "", "root"]] : []),
  ...(parent ? [["e", parent, "", "reply"]] : []),
];
