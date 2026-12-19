// 输入框的文件附件登记（路径不可信，也不给渲染进程）：拖入 / 粘贴 / 选择器拿到的路径在这里校验并换成不透明的 id，
// 渲染进程只拿 id + 名字 + 大小；发送时凭 id 换回路径（tsp-runner 的 sendPrompt）。
// 草稿恢复时主进程按保存的路径和快照重新核对文件：缺失 / 变化 / 不可访问都明确标出，发送时也拒绝，不静默替换内容。
import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import path from "node:path";
import { limits, type ComposerFile, type DraftFileStatus } from "../../shared/ipc.ts";

const maxRegistered = 500;

export interface ComposerFileSnapshot {
  size: number;
  mtimeMs: number;
}

/** 主进程持有的登记项（路径不出主进程）。 */
export interface ComposerFileRecord {
  id: string;
  path: string;
  name: string;
  size: number;
  snapshot: ComposerFileSnapshot;
}

const registry = new Map<string, ComposerFileRecord>();

const isSafePath = (candidate: string): boolean =>
  path.isAbsolute(candidate) && !candidate.includes('"') && !candidate.includes("\0");

function remember(record: ComposerFileRecord): void {
  registry.set(record.id, record);
  if (registry.size > maxRegistered) registry.delete(registry.keys().next().value!);
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");
}

/** 绝对路径、不含 `"`（会破坏 @"…" 提及）、确实是普通文件才登记；其余原样返回（目录、不存在、相对路径…）。 */
export async function registerComposerFiles(
  paths: readonly string[],
): Promise<{ files: ComposerFile[]; rest: string[] }> {
  const files: ComposerFile[] = [];
  const rest: string[] = [];
  for (const candidate of paths.slice(0, limits.promptMaxFiles)) {
    const info = isSafePath(candidate) ? await stat(candidate).catch(() => null) : null;
    if (!info?.isFile()) {
      rest.push(candidate);
      continue;
    }
    const id = randomUUID();
    const name = path.basename(candidate);
    remember({ id, path: candidate, name, size: info.size, snapshot: { size: info.size, mtimeMs: info.mtimeMs } });
    files.push({ id, name, size: info.size });
  }
  return { files, rest };
}

/** 主进程自己存盘的草稿文件引用（恢复 / 再保存时用）：把路径和快照放回登记表，不碰渲染进程。 */
export function rememberComposerFile(record: ComposerFileRecord): void {
  if (!isSafePath(record.path)) return;
  remember(record);
}

export function getComposerFile(id: string): ComposerFileRecord | undefined {
  return registry.get(id);
}

export function forgetComposerFile(id: string): void {
  registry.delete(id);
}

/** 核对一个文件相对快照的当前状态（不抛错）：缺失 / 变化 / 不可访问 / ok。 */
export async function inspectComposerFile(filePath: string, snapshot: ComposerFileSnapshot): Promise<DraftFileStatus> {
  if (!isSafePath(filePath)) return "unavailable";
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return "changed";
    if (info.size !== snapshot.size || info.mtimeMs !== snapshot.mtimeMs) return "changed";
    return "ok";
  } catch (error) {
    return isMissing(error) ? "missing" : "unavailable";
  }
}

/** 恢复草稿里的文件附件：登记路径并核对状态；路径不合法直接 unavailable，不登记。 */
export async function restoreComposerFile(record: ComposerFileRecord): Promise<DraftFileStatus> {
  if (!isSafePath(record.path)) return "unavailable";
  remember(record);
  return inspectComposerFile(record.path, record.snapshot);
}

/** id → 路径（顺序同 ids）；没登记过的 id、已经不存在的文件、内容变过的文件、不可访问的文件都 reject（发送失败，草稿会放回去）。 */
export async function resolveComposerFiles(ids: readonly string[]): Promise<string[]> {
  return Promise.all(
    ids.map(async (id) => {
      const file = registry.get(id);
      if (file === undefined) throw new Error("the attached file is no longer available");
      let info;
      try {
        info = await stat(file.path);
      } catch (error) {
        throw new Error(
          isMissing(error)
            ? `the attached file is gone: ${file.name}`
            : `the attached file is not accessible: ${file.name}`,
          { cause: error },
        );
      }
      if (!info.isFile()) throw new Error(`the attached file is gone: ${file.name}`);
      if (info.size !== file.snapshot.size || info.mtimeMs !== file.snapshot.mtimeMs)
        throw new Error(`the attached file has changed: ${file.name}`);
      return file.path;
    }),
  );
}
