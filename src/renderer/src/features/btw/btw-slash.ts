// `/btw [问题]`：打开旁路提问面板（历史 + 发起入口）；带了问题就直接发起一个新话题，回答与追问由过程区原生 aside 卡承接。
import type { StudioSlashCommand } from "../composer/studio-slash.ts";
import { askBtwQuestion } from "./btw-actions.ts";
import { openBtw } from "./btw-ui-store.ts";

export const btwSlash: StudioSlashCommand = {
  name: "btw",
  descKey: "btw.slashDesc",
  async run(taskId, args) {
    openBtw(taskId);
    if (args !== "") await askBtwQuestion(taskId, args);
  },
};
