import type { PluginModule } from "../../plugins/api";

export const inject: NonNullable<PluginModule["inject"]>;
export const apply: PluginModule["apply"];
