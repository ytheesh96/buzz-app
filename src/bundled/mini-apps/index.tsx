import type { PluginModule } from "../../plugins/api";
import { Large } from "./Large";
import { MiniApp } from "./MiniApp";
import { leaveAll } from "./runner";

export const inject = ["conversation", "relay", "pages"];
export const apply: PluginModule["apply"] = (ctx) => {
  ctx.conversation.registerCodeBlock({
    id: "mini-app",
    title: "Mini app",
    matches: (language) => language.toLowerCase() === "mini-app",
    frameless: true,
    component: ({ code }) => <MiniApp code={code} relay={ctx.relay} />,
  });
  ctx.pages.registerOverlay({ id: "mini-app-large", component: Large });
  ctx.effect(() => leaveAll);
};
