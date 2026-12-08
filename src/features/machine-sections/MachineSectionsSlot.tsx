// Renders the registered plugin sections for one machine, each under its own
// heading and error boundary, so a failing plugin leaves the inspector usable.
import { type ReactNode, useSyncExternalStore } from "react";
import {
  ContributionBoundary,
  contributionKey,
} from "../conversation/ContributionBoundary";
import {
  type MachineSectionMachine,
  type MachineSections,
  machineSections as appSections,
} from "./registry";

export function MachineSectionsSlot({
  machine,
  section: Section,
  registry = appSections,
}: {
  machine: MachineSectionMachine;
  /** The inspector's own section frame: heading plus body. */
  section(props: { title: string; children: ReactNode }): ReactNode;
  registry?: MachineSections;
}) {
  const sections = useSyncExternalStore(
    registry.subscribe,
    registry.list,
    registry.list,
  );
  return sections.map((entry) => {
    const Component = entry.component;
    return (
      <Section
        key={`${entry.id}:${contributionKey(entry)}`}
        title={entry.title}
      >
        <ContributionBoundary
          key={contributionKey(entry)}
          fallback={
            <p role="alert" className="m-0 text-caption text-subtle">
              {`${entry.title} couldn't load.`}
            </p>
          }
        >
          <Component machine={machine} />
        </ContributionBoundary>
      </Section>
    );
  });
}
