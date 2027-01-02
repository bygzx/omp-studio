import type { MessageEntry } from "../index.ts";
import type { btw as zhCN } from "../zh-CN/btw.ts";

export const btw = {
  title: "Side question",
  slashDesc: "Ask a side question; the answer stays out of the conversation",
  placeholder: "Ask",
  send: "Ask",
  close: "Close side question",
  topics: "Side-question topics",
  "status.running": "Answering",
  "status.cancelled": "Cancelled",
  "status.error": "Error",
  "status.interrupted": "Interrupted",
  askFailed: "Couldn't ask",
} satisfies Record<keyof typeof zhCN, MessageEntry>;
