// 后台作业类型 → 类型图标名（src/renderer/src/features/composer/job-type-icon.ts）：bash / eval / task 各有图标，其它落到未知。
import { describe, expect, it } from "vitest";
import { jobTypeIcon } from "../src/renderer/src/features/composer/job-type-icon.ts";

describe("jobTypeIcon", () => {
  it("bash / eval / task 映射到各自的现有图标", () => {
    expect(jobTypeIcon("bash")).toBe("terminal");
    expect(jobTypeIcon("eval")).toBe("code");
    expect(jobTypeIcon("task")).toBe("users");
  });

  it("未知类型（含不算药丸作业的 agent）落到通用插头", () => {
    expect(jobTypeIcon("agent")).toBe("plug");
    expect(jobTypeIcon("")).toBe("plug");
    expect(jobTypeIcon("future")).toBe("plug");
  });
});
