import type { Context } from "@deepseek-ai/cordis";
import { agentKeys } from "./agent-keys";
import { channelSubscriptions } from "./ChannelSubscriptions";
import { registerWhereGatewayAdvertised } from "./gated-page";
import { createTrigger, requestCreate } from "./create-trigger";
import { Card, type RunUserAction } from "./Cards";
import {
  CARD_SCHEMAS,
  fromIntegrationSource,
  messageCard,
} from "./message-data";
import { executeUserAction } from "./user-actions";
import { webhookSettings } from "./WebhookSettings";

export const inject = [
  "conversation",
  "relay",
  "panels",
  "host",
  "pages",
  "federatedIdentity",
  "shortcuts",
  "navigation",
];
export function apply(ctx: Context) {
  const trusted = fromIntegrationSource(ctx.relay);
  const runAction: RunUserAction | undefined = ctx.federatedIdentity
    .apiAvailable
    ? (message, action) => {
        const connection = ctx.relay.snapshot();
        return (
          trusted(message) &&
          connection.status === "ready" &&
          !!connection.origin &&
          executeUserAction(ctx.federatedIdentity, connection.origin, action)
        );
      }
    : undefined;
  for (const { id, title } of CARD_SCHEMAS) {
    ctx.conversation.registerMessage({
      id,
      title,
      matches: (message) => messageCard(message)?.id === id && trusted(message),
      component: ({ message }) => {
        const card = messageCard(message);
        return card?.id === id ? (
          <Card layout={card.layout} delivery={{ message, run: runAction }} />
        ) : null;
      },
      ownsSurface: true,
    });
  }
  const subscriptions = channelSubscriptions({
    relay: ctx.relay,
    host: ctx.host,
  });
  ctx.panels.register({
    id: "webhook-subscriptions",
    title: "Webhooks",
    matches: () => false,
    channelLauncher: subscriptions.Launcher,
    channelPlacement: "side",
    component: subscriptions.Panel,
  });
  if (ctx.federatedIdentity.apiAvailable) {
    const create = createTrigger();
    const listed = registerWhereGatewayAdvertised(ctx, ctx.host, {
      id: "webhooks",
      title: "Webhooks",
      primary: true,
      placement: "topbar",
      component: webhookSettings({
        relay: ctx.relay,
        host: ctx.host,
        keys: agentKeys(ctx.federatedIdentity),
        create,
      }),
    });
    ctx.shortcuts.register({
      id: "create-webhook",
      title: "Create a webhook",
      binding: { key: "i", mod: true, shift: true },
      allowInEditable: true,
      when: listed,
      run: () =>
        requestCreate(create, () =>
          ctx.navigation.open({
            version: 1,
            kind: "page",
            pluginId: "buzz.webhooks",
            pageId: "webhooks",
          }),
        ),
    });
  }
}
