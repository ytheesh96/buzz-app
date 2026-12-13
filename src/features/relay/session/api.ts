import { RelaySessionTraffic } from "./traffic";

/** The object `createRelaySession` returns. */
export abstract class RelaySessionApi extends RelaySessionTraffic {
  /** The object `createRelaySession` returns, built once after construction. */
  api() {
    const {
      session,
      channels,
      sidebarPreferences,
      channelWrites,
      ownerMentionStore,
      activity,
      memories,
      presence,
      channelActivity,
      typing,
      sidebarHeads,
      deletedWorkspaceFilings,
      channelKit,
      lifecycle,
      details,
      memberAdministration,
      catchups,
      catchupQueue,
      views,
      artifactSyncs,
      recent,
      resumes,
      unread,
      inboxFeed,
      requests,
      repositories,
      profiles,
      emoji,
      statuses,
      agentLibrary,
      sharedAgents,
      archives,
      workflows,
      stopLiveRecovery,
      recovery,
      quiet,
      lanes,
      lifetime,
      stopActivityRoster,
      stopActivityPreferences,
      stopInterests,
      stopHintGuard,
      stopWarmPreferences,
      liveListeners,
      incomingListeners,
      liveEventListeners,
      replayListeners,
      observations,
      timers,
      threadFollows,
      writes,
      identityNames,
    } = this;
    const store = this;
    return {
      session,
      async restore() {
        await Promise.all([channels.restore(), sidebarPreferences.ready]);
      },
      async clearCache() {
        // Keep memory admission closed through asynchronous and overlapping purges.
        store.cacheClearing++;
        try {
          store.accessEpoch++;
          channelWrites.cancelPendingRosterReads();
          store.cancelUploads();
          store.cacheClearEpoch++;
          ownerMentionStore?.clear();
          store.dropHintConfirmations();
          activity.clear();
          memories.clear();
          presence.clear();
          channelActivity.clear();
          store.activityRosterKey = undefined;
          typing.clear();
          sidebarHeads.clear();
          store.legacyWorkspaceCache = undefined;
          store.invalidateLegacyWorkspaces();
          deletedWorkspaceFilings.clear();
          sidebarPreferences.clear();
          channelKit.clear();
          lifecycle.clear();
          details.clear();
          memberAdministration.clear();
          // New windows must not yield to or receive errors from retired owners.
          catchups.clear();
          catchupQueue.clear();
          for (const clear of views.values()) clear(true);
          for (const view of artifactSyncs) view.restart();
          recent.clear();
          resumes.clear();
          unread.clear();
          inboxFeed.clear();
          requests.invalidate();
          store.retireBackoffs();
          repositories.clearHomes();
          profiles.clear();
          emoji.clear();
          statuses.clear();
          agentLibrary.clear();
          sharedAgents.clear();
          archives.clear();
          workflows.clear();
          const results = await Promise.allSettled([channels.clearCache()]);
          store.updateInterests();
          const failed = results.find((result) => result.status === "rejected");
          if (failed?.status === "rejected") throw failed.reason;
        } finally {
          store.cacheClearing--;
        }
      },
      dispose() {
        store.closed = true;
        resumes.clear();
        stopLiveRecovery();
        recovery?.dispose();
        repositories.clearHomes();
        typing.dispose();
        quiet.stop();
        lanes.clock.stop();
        channelWrites.cancelPendingRosterReads();
        lifetime.abort();
        activity.dispose();
        memories.dispose();
        presence.dispose();
        channelActivity.dispose();
        stopActivityRoster();
        stopActivityPreferences();
        sidebarHeads.clear();
        sidebarPreferences.dispose();
        // Before requests.dispose(): lifecycle rereads retired shared reads
        // until its own controllers abort.
        lifecycle.dispose();
        details.dispose();
        memberAdministration.dispose();
        stopInterests();
        stopHintGuard();
        stopWarmPreferences();
        for (const view of [...artifactSyncs]) view.dispose();
        artifactSyncs.clear();
        store.traffic?.dispose();
        liveListeners.clear();
        incomingListeners.clear();
        liveEventListeners.clear();
        replayListeners.clear();
        observations.clear();
        for (const timer of timers) clearTimeout(timer);
        for (const dispose of [...views.keys()]) dispose();
        threadFollows.dispose();
        unread.dispose();
        inboxFeed.dispose();
        writes?.dispose();
        requests.dispose();
        channels.dispose();
        profiles.dispose();
        emoji.dispose();
        statuses.dispose();
        workflows.dispose();
        identityNames.dispose();
        agentLibrary.dispose();
        sharedAgents.dispose();
        archives.dispose();
      },
      retainedChannels: channels.retainedChannels,
      diagnostics: () => ({
        ...channels.diagnostics(),
        profiles: profiles.stats(),
      }),
    };
  }
}
