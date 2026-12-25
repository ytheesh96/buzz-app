import {
  claudePluginSwitch,
  provideClaudePlugin,
} from "../bundled/one-claude/plugin-switch";
import { keepPartsOn } from "../bundled/one-claude/plugin-list";
import type { PluginModule } from "../plugins/api";
import { hostOnlyComponent } from "../plugins/provenance";
import { MiniAppsOffer, offersMiniApps } from "./MiniAppsOffer";
import { PluginRequestCard } from "./PluginRequestCard";

export const inject = [
  "conversation",
  "relay",
  "pluginManagement",
  "pluginReviewHold",
];
export const apply: PluginModule["apply"] = (ctx) => {
  const authorizeGit = async (repository: string) => {
    const connection = ctx.relay.snapshot();
    return connection.status === "ready"
      ? ((await connection.session.authorizeGit?.(repository)) ?? null)
      : null;
  };
  const plugins = ctx.pluginManagement.manager();
  // Turning Claude on or off for this computer covers its plugin too.
  ctx.effect(() => provideClaudePlugin(claudePluginSwitch(plugins)));
  ctx.effect(() => keepPartsOn(plugins));
  // Mini apps is off until someone turns it on; until then its blocks say so.
  ctx.conversation.registerCodeBlock({
    id: "mini-apps-offer",
    title: "Mini apps are off",
    matches: (language) => offersMiniApps(plugins, language),
    component: () => <MiniAppsOffer plugins={plugins} />,
  });
  const holdReview = () => ctx.pluginReviewHold.hold();
  ctx.conversation.registerMessage({
    id: "plugin-request",
    title: "Plugin request",
    matches: (message) => !!message.pluginRequest,
    // Called, not rendered, so the renderer's own props hold only `message`;
    // plugins can't read this renderer's component.
    component: hostOnlyComponent(({ message }) =>
      PluginRequestCard({ message, plugins, authorizeGit, holdReview }),
    ),
  });
};
