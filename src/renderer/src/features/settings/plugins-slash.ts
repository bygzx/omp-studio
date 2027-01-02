// `/plugins`（别名 `/plugin`）、`/marketplace`、`/reload-plugins`（studio 接管，不弹 omp 的 TSP 选择器）。
// /plugins、/marketplace 不带参数打开设置 → 集成与插件页；任务里带参数时原样交给 omp，草稿页没有 omp，报错、草稿放回输入框。
// /reload-plugins 在当前任务里重新加载（plugins-store 的 reloadTaskPlugins 按 omp 版本选 `/reload-plugins` 或 `/reload keep`）。
import { pushToast } from "../dialogs/index.ts";
import { showView } from "../../store/index.ts";
import { STUDIO_COMMAND_ALIASES, type StudioSlashCommand } from "../composer/studio-slash.ts";
import { reloadTaskPlugins } from "./plugins-store.ts";

const openPlugins = () => showView("settings", { section: "extensions" });

export const pluginsSlashCommands: readonly StudioSlashCommand[] = [
  ...["plugins", "marketplace"].map((name): StudioSlashCommand => ({
    name,
    ...(name === "plugins" ? { aliases: STUDIO_COMMAND_ALIASES.plugins } : {}),
    descKey: name === "plugins" ? "slash.pluginsDesc" : "slash.marketplaceDesc",
    run: (_taskId, args) => {
      if (args !== "") return "omp";
      openPlugins();
    },
    draft: (args, t) => {
      if (args !== "") throw new Error(t("slash.pluginsArgs"));
      openPlugins();
    },
  })),
  {
    name: "reload-plugins",
    descKey: "slash.reloadPluginsDesc",
    run: async (taskId, args, t) => {
      if (args !== "") throw new Error(t("slash.reloadPluginsArgs"));
      const outcome = await reloadTaskPlugins(taskId);
      pushToast({
        level: "info",
        message: outcome === "queued" ? t("slash.reloadPluginsQueued") : t("slash.reloadPluginsDone"),
      });
    },
  },
];
