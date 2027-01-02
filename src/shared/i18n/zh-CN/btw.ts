import type { MessageEntry } from "../index.ts";

export const btw = {
  title: "旁路提问",
  slashDesc: "问一个旁路问题，回答不进对话流",
  placeholder: "提问",
  send: "提问",
  close: "关闭旁路提问",
  topics: "旁路提问的话题",
  "status.running": "回答中",
  "status.cancelled": "已取消",
  "status.error": "出错",
  "status.interrupted": "已中断",
  askFailed: "提问失败",
} satisfies Record<string, MessageEntry>;
