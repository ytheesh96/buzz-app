import { mergeLegacyWorkspaces } from "../workspace-migration";
import { emptyLineup } from "../../channel-templates/model";
import { projectTemplateId, templateEntry } from "../../solo/workspace";
import {
  readSidebarPreferences,
  workspaceBaseRecord,
  projectWorkspaceGroups,
  MAX_WORKSPACE_ASSIGNMENTS,
  type SidebarAssignmentIntent,
  type SidebarGroups,
} from "../sidebar-preferences";
import { createSidebarPreferencesStore } from "../sidebar-preferences-store";
import { RelaySessionWrites } from "./writes";

/** Legacy workspaces, workspace assignments and sidebar preferences. */
export abstract class RelaySessionWorkspaces extends RelaySessionWrites {
  protected invalidateLegacyWorkspaces() {
    this.legacyWorkspaceCache = undefined;
    this.legacySoloCache = undefined;
    this.legacyWorkspaceEpoch.abort(
      new Error("Saved workspaces changed while loading. Try again."),
    );
    this.legacyWorkspaceEpoch = new AbortController();
  }

  protected async readLegacyWorkspaces(signal: AbortSignal, fresh = false) {
    const { transport, preferenceReader, channelKit } = this;

    const decode = transport?.decodeSidebarPreferences;
    if (!transport?.workspaceMigration || !decode) return undefined;
    const epoch = this.legacyWorkspaceEpoch;
    if (!fresh && this.legacyWorkspaceCache)
      return {
        groups: this.legacyWorkspaceCache,
        soloWorkspaces: this.legacySoloCache ?? [],
      };
    const active = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
    const [team, solo] = await Promise.allSettled([
      preferenceReader
        .read(
          [
            {
              kinds: [30078],
              authors: [transport.viewer],
              "#d": ["channel-sections"],
              limit: 1,
              consistency: "strong",
            },
          ],
          { signal: active, fresh: true, priority: "foreground" },
        )
        .then(async (events) => {
          const { sections, assignments } = await decode(events, active);
          return { sections, assignments };
        }),
      channelKit.readLegacyGroups(active),
    ]);
    signal.throwIfAborted();
    const soloWorkspaces =
      solo.status === "fulfilled"
        ? (solo.value?.groups.map(({ id }) => id) ?? [])
        : undefined;
    if (team.status === "rejected")
      return solo.status === "fulfilled"
        ? {
            soloWorkspaces,
            partial: mergeLegacyWorkspaces(
              { sections: [], assignments: {} },
              solo.value,
            ),
          }
        : undefined;
    if (solo.status === "rejected") return { partial: team.value };
    let groups: SidebarGroups;
    try {
      groups = mergeLegacyWorkspaces(team.value, solo.value);
    } catch {
      return { partial: team.value };
    }
    if (this.legacyWorkspaceEpoch === epoch) {
      this.legacyWorkspaceCache = groups;
      this.legacySoloCache = soloWorkspaces;
    }
    return { groups, soloWorkspaces };
  }

  protected async readPreferences(
    signal?: AbortSignal,
    consistency?: "strong",
  ) {
    const { transport, lifetime, preferenceReader } = this;

    const decode = transport?.decodeSidebarPreferences;
    if (this.closed || !transport || !decode)
      throw new Error("Saved sidebar preferences are unavailable in this host");
    const combined = AbortSignal.any([
      lifetime.signal,
      AbortSignal.timeout(10_000),
      ...(signal ? [signal] : []),
    ]);
    if (!transport.workspaceMigration)
      return readSidebarPreferences(
        preferenceReader,
        transport.viewer,
        decode,
        combined,
        consistency,
      );
    // The main read can be cancelled before it reaches the decoder.
    const loadingLegacy = this.readLegacyWorkspaces(combined).catch(
      () => undefined,
    );
    const current = await readSidebarPreferences(
      preferenceReader,
      transport.viewer,
      async (events, active) =>
        decode(events, active, (await loadingLegacy)?.groups),
      combined,
      consistency,
      true,
    );
    const legacy = await loadingLegacy;
    const solo = legacy?.soloWorkspaces?.length
      ? { soloWorkspaces: legacy.soloWorkspaces }
      : {};
    if (current.sectionOrder) return { ...current, ...solo };
    if (!legacy?.groups)
      return {
        ...current,
        ...legacy?.partial,
        ...solo,
        workspaceMigrationPending: true as const,
      };
    return {
      ...current,
      ...projectWorkspaceGroups(workspaceBaseRecord(legacy.groups)),
      ...solo,
    };
  }

  protected workspaceWrite<T>(
    write:
      | ((
          intent: T,
          signal: AbortSignal,
          legacy?: SidebarGroups,
        ) => Promise<SidebarGroups>)
      | undefined,
  ) {
    const { lifetime, transport } = this;

    if (!write) return undefined;
    return async (intent: T, signal: AbortSignal) => {
      const active = AbortSignal.any([
        lifetime.signal,
        AbortSignal.timeout(20_000),
        signal,
        ...(transport?.workspaceMigration
          ? [this.legacyWorkspaceEpoch.signal]
          : []),
      ]);
      if (!transport?.workspaceMigration) return write(intent, active);
      const legacy = await this.readLegacyWorkspaces(active, true);
      active.throwIfAborted();
      // A verified unified head permits a write during a legacy-only outage.
      return write(intent, active, legacy?.groups);
    };
  }

  /** Builds `removeWorkspace`; the constructor calls it in its original place. */
  protected createRemoveWorkspace() {
    const { transport } = this;
    return this.workspaceWrite(transport?.removeSidebarSection);
  }

  /** Builds `assignWorkspace`; the constructor calls it in its original place. */
  protected createAssignWorkspace() {
    const { transport } = this;
    return this.workspaceWrite(transport?.writeSidebarAssignment);
  }

  protected async writeWorkspaceAssignment(
    intent: SidebarAssignmentIntent,
    signal: AbortSignal,
  ): Promise<SidebarGroups> {
    const { assignWorkspace, channels, transport, deletedWorkspaceFilings } =
      this;

    if (!assignWorkspace)
      throw new Error("Workspace placement is unavailable.");
    const assignments =
      this.sidebarPreferences.queries.snapshot().data?.assignments;
    const roster = channels.queries.list();
    if (
      transport?.workspaceMigration &&
      intent.channelId &&
      (intent.sectionId || intent.createSection) &&
      assignments &&
      Object.keys(assignments).length >= MAX_WORKSPACE_ASSIGNMENTS
    ) {
      const deleted = [...deletedWorkspaceFilings].find((id) =>
        Object.hasOwn(assignments, id),
      );
      const archived =
        !deleted &&
        roster.status === "ready" &&
        !roster.coverage &&
        channels.roster().state === "verified"
          ? roster.channels.find(
              (channel) =>
                channel.channelType === "solo" &&
                channel.archived &&
                Object.hasOwn(assignments, channel.id),
            )?.id
          : undefined;
      const channelId = deleted ?? archived;
      const sectionId = channelId && assignments[channelId];
      if (channelId && sectionId)
        return assignWorkspace(
          { ...intent, reclaim: { channelId, sectionId } },
          signal,
        );
    }
    return assignWorkspace(intent, signal);
  }

  protected forgetDeletedFiling(id: string) {
    const { transport } = this;

    const { snapshot } = this.sidebarPreferences.queries;
    if (
      !transport?.workspaceMigration ||
      !Object.hasOwn(snapshot().data?.assignments ?? {}, id)
    )
      return;
    if (this.deletedWorkspaceFilings.size >= MAX_WORKSPACE_ASSIGNMENTS) {
      const oldest = this.deletedWorkspaceFilings.values().next().value;
      if (oldest !== undefined) this.deletedWorkspaceFilings.delete(oldest);
    }
    this.deletedWorkspaceFilings.add(id);
    void this.sidebarPreferences
      .forgetDeletedFiling(id)
      .then(() => {
        if (!Object.hasOwn(snapshot().data?.assignments ?? {}, id))
          this.deletedWorkspaceFilings.delete(id);
      })
      .catch(() => {});
  }

  protected async deleteWorkspaceSettings(id: string) {
    const { channelKit, lifetime } = this;

    const kit = channelKit.capability;
    if (!kit.available) return;
    const active = AbortSignal.any([
      lifetime.signal,
      AbortSignal.timeout(20_000),
    ]);
    await kit.refresh();
    active.throwIfAborted();
    const catalog = kit.snapshot();
    if (catalog.status !== "ready")
      throw new Error(
        catalog.error ?? "Workspace settings could not be loaded.",
      );
    const entry = templateEntry(catalog.entries, await projectTemplateId(id));
    if (entry?.record.value.type === "template")
      await kit.save(
        { ...entry.record.value, ...emptyLineup(), name: "Deleted workspace" },
        entry.eventId,
        true,
        active,
      );
  }

  /** Builds `sidebarPreferences`; the constructor calls it in its original place. */
  protected createSidebarPreferences() {
    const { transport, assignWorkspace, lifetime, options, removeWorkspace } =
      this;
    return createSidebarPreferencesStore({
      read: this.readPreferences.bind(this),
      readAfterWrite: (signal) => this.readPreferences(signal, "strong"),
      available: !!transport?.decodeSidebarPreferences,
      write: assignWorkspace
        ? this.writeWorkspaceAssignment.bind(this)
        : undefined,
      writeStar: (() => {
        const write = transport?.writeSidebarStar;
        return write
          ? (intent, signal) =>
              write(
                intent,
                AbortSignal.any([
                  lifetime.signal,
                  AbortSignal.timeout(20_000),
                  signal,
                ]),
              )
          : undefined;
      })(),
      notify: this.notify.bind(this),
      writeMute: (() => {
        const write = transport?.writeSidebarMute;
        return write
          ? (intent, signal) =>
              write(
                intent,
                AbortSignal.any([
                  lifetime.signal,
                  AbortSignal.timeout(20_000),
                  signal,
                ]),
              )
          : undefined;
      })(),
      writeSort: (() => {
        const write = transport?.writeSidebarSort;
        return write
          ? (group, mode, sectionIds, signal) =>
              write(
                group,
                mode,
                sectionIds,
                AbortSignal.any([
                  lifetime.signal,
                  AbortSignal.timeout(20_000),
                  signal,
                ]),
              )
          : undefined;
      })(),
      persistence: options.persistence,
      removeSection: removeWorkspace
        ? async (id, signal) => {
            const result = await removeWorkspace(id, signal);
            if (!result.sections.some((section) => section.id === id))
              void this.deleteWorkspaceSettings(id).catch((error: unknown) => {
                console.warn(
                  "The deleted workspace's settings were kept",
                  error,
                );
              });
            return result;
          }
        : undefined,
      renameSection: this.workspaceWrite(transport?.renameSidebarSection),
      writeOrder: this.workspaceWrite(transport?.writeSidebarSectionOrder),
      writeFilter: (() => {
        const write = transport?.writeSidebarFilter;
        return write
          ? (group, mode, sectionIds, signal, activeWindowSeconds) =>
              write(
                group,
                mode,
                sectionIds,
                AbortSignal.any([
                  lifetime.signal,
                  AbortSignal.timeout(20_000),
                  signal,
                ]),
                activeWindowSeconds,
              )
          : undefined;
      })(),
    });
  }
}
