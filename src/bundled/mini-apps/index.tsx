import type { PluginModule } from "../../plugins/api";
import { MiniApp } from "./MiniApp";
import { leaveRunning } from "./runner";

export const inject = ["conversation", "relay"];
export const apply: PluginModule["apply"] = (ctx) => {
  ctx.conversation.registerCodeBlock({
    id: "mini-app",
    title: "Mini app",
    matches: (language) => language.toLowerCase() === "mini-app",
    frameless: true,
    component: ({ code }) => <MiniApp code={code} relay={ctx.relay} />,
  });
  ctx.effect(() => leaveRunning);
};
