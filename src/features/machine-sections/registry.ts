// Plugin sections in the Machines page inspector. A plugin registers a
// section with `ctx.reflect.get("machineSections")?.register(…)` inside a
// `ctx.effect`, so it goes away with the plugin. The inspector shows each
// section under the machine's agents, for machines the user owns.
import type { ComponentType } from "react";

/** What a section is told about the machine it renders for. */
export type MachineSectionMachine = Readonly<{
  /** The buzz-host client's machine id (`client.call(…, { machineId })`). */
  id: string;
  name: string;
  /** Reachable right now. */
  online: boolean;
}>;

export type MachineSectionProps = Readonly<{ machine: MachineSectionMachine }>;

export type MachineSection = Readonly<{
  /** Unique across plugins; a later registration with the same id replaces it. */
  id: string;
  /** The section heading. */
  title: string;
  component: ComponentType<MachineSectionProps>;
  /** Lower first. Default 0. */
  order?: number | undefined;
}>;

export type MachineSections = Readonly<{
  version: 1;
  /** Returns the function that removes it. */
  register(section: MachineSection): () => void;
  list(): readonly MachineSection[];
  subscribe(listener: () => void): () => void;
}>;

export function createMachineSections(): MachineSections {
  let sections: readonly MachineSection[] = [];
  const listeners = new Set<() => void>();
  const publish = (next: readonly MachineSection[]) => {
    sections = next;
    for (const listener of [...listeners]) listener();
  };
  return Object.freeze({
    version: 1 as const,
    register(section: MachineSection) {
      if (
        !section ||
        typeof section.id !== "string" ||
        !section.id ||
        typeof section.title !== "string" ||
        (typeof section.component !== "function" &&
          typeof section.component !== "object")
      )
        throw new TypeError(
          "A machine section needs an id, title and component",
        );
      const entry: MachineSection = Object.freeze({
        id: section.id,
        title: section.title,
        component: section.component,
        order: Number.isFinite(section.order) ? section.order : 0,
      });
      publish(
        [...sections.filter((s) => s.id !== entry.id), entry].sort(
          (a, b) => (a.order ?? 0) - (b.order ?? 0),
        ),
      );
      return () => {
        if (sections.includes(entry))
          publish(sections.filter((s) => s !== entry));
      };
    },
    list: () => sections,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
}

/** The app's one registry, provided to plugins as `machineSections`. */
export const machineSections = createMachineSections();

declare module "@deepseek-ai/cordis" {
  interface Context {
    /** Read with `ctx.reflect.get("machineSections")` so older hosts return `undefined`. */
    machineSections?: MachineSections;
  }
}
