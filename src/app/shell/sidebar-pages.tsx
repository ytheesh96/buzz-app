import { isValidElement, type ReactNode } from "react";

/** Built-in pages that get the sidebar's own Agents card instead of Home. */
const AGENT_PAGES = new Set([
  "buzz.agents/agents",
  "buzz.bestie/bestie",
  "local.buzz-host/machines",
]);

export const isAgentPage = (key: string) => AGENT_PAGES.has(key);

type Groups = { home: ReactNode; agents: ReactNode };

/** The sidebar's page rows in two groups: Home's and the Agents card's. A
 * sidebar that draws cards splits them with `sidebarPageGroups`; any other
 * sidebar shows both, one after the other. */
export function SidebarPages({ home, agents }: Groups) {
  return (
    <>
      {home}
      {agents}
    </>
  );
}

/** The two groups of a `SidebarPages` element, or undefined for any other
 * node, which a sidebar shows as one group. */
export function sidebarPageGroups(node: ReactNode): Groups | undefined {
  return isValidElement<Groups>(node) && node.type === SidebarPages
    ? node.props
    : undefined;
}
