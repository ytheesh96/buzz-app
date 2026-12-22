import type { PluginModule } from "../../plugins/api";
import { MiniApp } from "./MiniApp";
import { stopRunning } from "./runner";

export const inject = ["conversation"];
export const apply: PluginModule["apply"] = (ctx) => {
  ctx.conversation.registerCodeBlock({
    id: "mini-app",
    title: "Mini app",
    matches: (language) => language.toLowerCase() === "mini-app",
    component: MiniApp,
  });
  ctx.effect(() => stopRunning);
};
