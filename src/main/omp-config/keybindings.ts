// 读 omp 的用户键位文件（只读，不写、不迁移）：`<agent 目录>/keybindings.yml`，其次 `.yaml`，再其次旧的 `.json`
// （omp 的 `R_s`：yml > yaml > json；omp 自己加载 json 时会把它迁移成 yml，studio 不碰）。格式和默认键见 omp://keybindings.md。
// 解析不了的文件按"没有覆盖"处理（omp 自己也是记一条警告、用默认键位），不让转发键整个失效。
// 命名 profile（`OMP_PROFILE`）会先读默认 profile 的文件再叠加：和会话索引、models.yml 一样，studio 目前只认默认 profile。
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";
import { resolveOmpKeybindings, type OmpKeybinding } from "../../shared/tsp/omp-keybindings.ts";
import { log } from "../log/log.ts";

const fileNames = ["keybindings.yml", "keybindings.yaml", "keybindings.json"] as const;

/**
 * 把 JSONC（JSON + 行注释、块注释 + 尾逗号，omp 的 `JSONC.parse`）剥成标准 JSON 文本。
 * 字符串感知：`"..."` 里的注释符、逗号、转义都不动；注释换成一个空格，避免把两侧 token 粘在一起。
 * 不负责校验：剥完仍交给 `JSON.parse`，非法 JSON 照样抛错。
 */
export function stripJsonc(text: string): string {
  // 第一步：去掉字符串外的注释。
  let withoutComments = "";
  let i = 0;
  while (i < text.length) {
    const ch = text.charAt(i);
    if (ch === '"') {
      const start = i++;
      while (i < text.length) {
        const c = text.charAt(i);
        i++;
        if (c === "\\") i++;
        else if (c === '"') break;
      }
      withoutComments += text.slice(start, i);
      continue;
    }
    if (ch === "/" && text.charAt(i + 1) === "/") {
      i += 2;
      while (i < text.length && text.charAt(i) !== "\n" && text.charAt(i) !== "\r") i++;
      continue;
    }
    if (ch === "/" && text.charAt(i + 1) === "*") {
      i += 2;
      while (i < text.length && !(text.charAt(i) === "*" && text.charAt(i + 1) === "/")) i++;
      i = Math.min(i + 2, text.length);
      withoutComments += " ";
      continue;
    }
    withoutComments += ch;
    i++;
  }

  // 第二步：去掉字符串外、后面只跟空白 + `]`/`}` 的尾逗号（注释已剥除，只需看空白）。
  let result = "";
  i = 0;
  while (i < withoutComments.length) {
    const ch = withoutComments.charAt(i);
    if (ch === '"') {
      const start = i++;
      while (i < withoutComments.length) {
        const c = withoutComments.charAt(i);
        i++;
        if (c === "\\") i++;
        else if (c === '"') break;
      }
      result += withoutComments.slice(start, i);
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < withoutComments.length && /\s/.test(withoutComments.charAt(j))) j++;
      const next = withoutComments.charAt(j);
      if (next === "]" || next === "}") {
        i++;
        continue;
      }
    }
    result += ch;
    i++;
  }
  return result;
}

/** 用户文件解析后的值；没有文件、读不了或解析不了时 null。 */
async function readUserKeybindings(agentDir: string): Promise<unknown> {
  for (const name of fileNames) {
    const file = path.join(agentDir, name);
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
      log.warn("reading the omp keybindings file failed", { name, message: String(error) });
      return null;
    }
    try {
      // `.json` 按 omp 的 JSONC 语义（允许 `//`、`/* */` 注释和尾逗号）剥成标准 JSON 再解析；
      // `.yml`/`.yaml` 仍走 YAML（YAML 是 JSON 的超集）。
      return name === "keybindings.json" ? JSON.parse(stripJsonc(text)) : parse(text);
    } catch (error) {
      log.warn("parsing the omp keybindings file failed", { name, message: String(error) });
      return null;
    }
  }
  return null;
}

export async function readOmpKeybindings(agentDir: string): Promise<OmpKeybinding[]> {
  return resolveOmpKeybindings(await readUserKeybindings(agentDir));
}
