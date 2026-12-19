// 判断"omp 读的输入变没变"的廉价指纹：omp 版本 + 一组文件/目录的指纹（不存在记 "-"）。几次 stat/读小文件，不起 omp。
// 用在三处缓存上：斜杠命令列表（slash-commands.ts）、`omp config list --json`（omp-handlers.ts）、模型目录和默认模型（default-model.ts）。
// 文件指纹带修改时间、大小和内容摘要；目录递归列子项（相对路径 + 每项的指纹），所以只改已有文件内容、在嵌套目录里增删文件都会让指纹变，
// 不依赖目录修改时间。递归有界（maxTreeDepth 层、maxTreeEntries 项、单文件 maxFileBytes 字节），超过上限的文件只按修改时间、大小记。
import { createHash } from "node:crypto";
import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";

const maxTreeDepth = 8;
const maxTreeEntries = 512;
const maxFileBytes = 256 * 1024;

function missing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

async function fileFingerprint(file: string, mtimeMs: number, size: number): Promise<string> {
  if (size > maxFileBytes) return `${mtimeMs}:${size}`;
  try {
    const content = await readFile(file);
    const digest = createHash("sha256").update(content).digest("hex");
    return `${mtimeMs}:${size}:${digest}`;
  } catch (error) {
    if (missing(error)) return "-";
    throw error;
  }
}

async function pathFingerprint(target: string): Promise<string> {
  let info;
  try {
    info = await stat(target);
  } catch (error) {
    if (missing(error)) return "-";
    throw error;
  }
  if (!info.isDirectory()) return fileFingerprint(target, info.mtimeMs, info.size);

  const hash = createHash("sha256");
  let entries = 0;
  const walk = async (dir: string, prefix: string, depth: number): Promise<void> => {
    const children = await readdir(dir, { withFileTypes: true }).catch((error: unknown) => {
      if (missing(error)) return [];
      throw error;
    });
    children.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const child of children) {
      if (entries >= maxTreeEntries) break;
      entries++;
      const childPath = path.join(dir, child.name);
      const relative = prefix === "" ? child.name : `${prefix}/${child.name}`;
      if (child.isDirectory()) {
        hash.update(`d:${relative}\n`);
        if (depth < maxTreeDepth) await walk(childPath, relative, depth + 1);
        continue;
      }
      if (child.isFile()) {
        try {
          const childInfo = await stat(childPath);
          hash.update(`f:${relative}:${await fileFingerprint(childPath, childInfo.mtimeMs, childInfo.size)}\n`);
        } catch (error) {
          if (!missing(error)) throw error;
          hash.update(`f:${relative}:-\n`);
        }
        continue;
      }
      hash.update(`o:${relative}\n`);
    }
  };
  await walk(target, "", 0);
  return `d:${info.mtimeMs}:${entries}:${hash.digest("hex")}`;
}

export async function inputStamp(version: string, paths: readonly string[]): Promise<string> {
  const fingerprints = await Promise.all(paths.map(pathFingerprint));
  return [version, ...fingerprints].join("|");
}
