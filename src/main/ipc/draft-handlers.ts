// 输入框草稿的持久化（userData/drafts.json + userData/draft-attachments/<sha256(key)>.json）：
// 切任务、重启应用都不丢文字、图片、文件附件、大段粘贴和芯片位置 / 编号关系。key 是任务 id 或 `new:<projectId>`（空状态里的草稿）。
// 渲染进程传来的都当不可信：形状、长度、附件上限在这里校验；文件路径仍只由主进程持有（draft-handlers + composer-files），不返回给渲染进程。
// 落盘边界：文字和粘贴原文里的凭据候选片段打码为 [protected secret]（和 OMP-7 的 omp 粘贴保护一致），不新增明文副本。
import { createHash } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { app } from "electron";
import {
  limits,
  type ComposerFile,
  type DraftImageData,
  type DraftSaveResult,
  type DraftSaveWarning,
  type HandlerGroup,
  type PersistedDraft,
} from "../../shared/ipc.ts";
import { writeFileAtomic } from "../tasks/atomic-write.ts";
import { parseInteger, parseRecord, parseString, IpcValidationError } from "./validate.ts";
import { redactSecretCandidates } from "../../shared/tsp/secret-paste.ts";
import {
  forgetComposerFile,
  getComposerFile,
  rememberComposerFile,
  restoreComposerFile,
  type ComposerFileRecord,
} from "../files/composer-files.ts";

const maxDrafts = 300;

interface StoredFile {
  id: string;
  name: string;
  size: number;
  /** 绝对路径：只留在主进程和 drafts.json，绝不返回渲染进程。 */
  path: string;
  sizeAtAttach: number;
  mtimeMsAtAttach: number;
}

interface StoredDraft {
  text: string;
  files: StoredFile[];
}

interface StoredAttachments {
  images: DraftImageData[];
  pastes: Record<string, string>;
  pasteCounter: number;
}

const emptyAttachments = (): StoredAttachments => ({ images: [], pastes: {}, pasteCounter: 0 });

let drafts: Map<string, StoredDraft> | null = null;
const attachmentCache = new Map<string, StoredAttachments>();
let writing: Promise<void> = Promise.resolve();

const draftsFile = () => path.join(app.getPath("userData"), "drafts.json");
const attachmentFile = (key: string) =>
  path.join(app.getPath("userData"), "draft-attachments", `${createHash("sha256").update(key).digest("hex")}.json`);

/** 所有读写串行（一次失败不连累后面的操作）：文字和附件分开保存时不会互相覆盖。 */
function serialize<T>(task: () => Promise<T>): Promise<T> {
  const run = writing.then(task, task);
  writing = run.then(
    () => {},
    () => {},
  );
  return run;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isEnoent = (error: unknown): boolean => error instanceof Error && "code" in error && error.code === "ENOENT";

const isSafePath = (candidate: string): boolean =>
  path.isAbsolute(candidate) && !candidate.includes('"') && !candidate.includes("\0");

function parseStoredFile(value: unknown): StoredFile | null {
  if (!isRecord(value)) return null;
  const { id, name, path: filePath, size, sizeAtAttach, mtimeMsAtAttach } = value;
  if (
    typeof id !== "string" ||
    id.length === 0 ||
    id.length > 64 ||
    typeof name !== "string" ||
    typeof filePath !== "string" ||
    !isSafePath(filePath) ||
    typeof size !== "number" ||
    !Number.isFinite(size) ||
    size < 0 ||
    typeof sizeAtAttach !== "number" ||
    !Number.isFinite(sizeAtAttach) ||
    typeof mtimeMsAtAttach !== "number" ||
    !Number.isFinite(mtimeMsAtAttach)
  )
    return null;
  return { id, name, size, path: filePath, sizeAtAttach, mtimeMsAtAttach };
}

function parseStoredDraft(value: unknown): StoredDraft | null {
  if (typeof value === "string") return { text: value, files: [] };
  if (!isRecord(value)) return null;
  const text = typeof value["text"] === "string" ? value["text"] : "";
  const files = Array.isArray(value["files"])
    ? value["files"].flatMap((item) => {
        const file = parseStoredFile(item);
        return file === null ? [] : [file];
      })
    : [];
  return { text, files };
}

const recordOf = (file: StoredFile): ComposerFileRecord => ({
  id: file.id,
  path: file.path,
  name: file.name,
  size: file.size,
  snapshot: { size: file.sizeAtAttach, mtimeMs: file.mtimeMsAtAttach },
});

const asRecord = (value: ComposerFileRecord | StoredFile): ComposerFileRecord =>
  "snapshot" in value ? value : recordOf(value);

async function load(): Promise<Map<string, StoredDraft>> {
  if (drafts !== null) return drafts;
  try {
    const raw: unknown = JSON.parse(await readFile(draftsFile(), "utf8"));
    const map = new Map<string, StoredDraft>();
    if (isRecord(raw)) {
      for (const [key, value] of Object.entries(raw)) {
        const entry = parseStoredDraft(value);
        if (entry !== null) map.set(key, entry);
      }
    }
    drafts = map;
    // 主进程自己存盘的文件引用：先放回登记表，重启后不必等 getDraftStates 也能发送 / 再保存。
    for (const entry of map.values()) for (const file of entry.files) rememberComposerFile(recordOf(file));
  } catch (error) {
    // 只有文件不存在才是"还没有草稿"；其它错误（EBUSY…）抛给调用方，免得下一次保存把原文件覆盖成空的。
    if (!isEnoent(error)) throw error;
    drafts = new Map();
  }
  return drafts;
}

async function persistDrafts(next: Map<string, StoredDraft>): Promise<void> {
  const snapshot = JSON.stringify(Object.fromEntries(next));
  await writeFileAtomic(draftsFile(), snapshot, "draft");
  drafts = next;
}

function normalizeStoredAttachments(raw: unknown): StoredAttachments {
  if (!isRecord(raw)) return emptyAttachments();
  try {
    const { images } = parseImageList(raw["images"]);
    const { pastes, pasteCounter } = parsePasteMap(raw["pastes"], raw["pasteCounter"]);
    return { images, pastes, pasteCounter };
  } catch {
    return emptyAttachments();
  }
}

async function loadAttachments(key: string): Promise<StoredAttachments> {
  const cached = attachmentCache.get(key);
  if (cached !== undefined) return cached;
  try {
    const parsed = normalizeStoredAttachments(JSON.parse(await readFile(attachmentFile(key), "utf8")));
    attachmentCache.set(key, parsed);
    return parsed;
  } catch (error) {
    if (!isEnoent(error)) throw error;
    const empty = emptyAttachments();
    attachmentCache.set(key, empty);
    return empty;
  }
}

async function persistAttachments(key: string, value: StoredAttachments): Promise<void> {
  const empty = value.images.length === 0 && Object.keys(value.pastes).length === 0;
  if (empty) {
    await rm(attachmentFile(key), { force: true });
    attachmentCache.set(key, emptyAttachments());
    return;
  }
  await writeFileAtomic(attachmentFile(key), JSON.stringify(value), "draft-attachment");
  attachmentCache.set(key, value);
}

async function deleteAttachments(key: string): Promise<void> {
  await rm(attachmentFile(key), { force: true });
  attachmentCache.delete(key);
}

// ───── 附件载荷校验（渲染进程传来的都不可信） ─────

const imageMimeTypes = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
type ImageMimeType = (typeof imageMimeTypes)[number];
const base64Pattern = /^[A-Za-z0-9+/]+={0,2}$/;
const isImageMime = (value: unknown): value is ImageMimeType =>
  typeof value === "string" && (imageMimeTypes as readonly string[]).includes(value);

function parseDimension(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 100_000 ? value : undefined;
}

function parseImageList(value: unknown): { images: DraftImageData[]; warnings: DraftSaveWarning[] } {
  const warnings: DraftSaveWarning[] = [];
  if (value === undefined) return { images: [], warnings };
  if (!Array.isArray(value)) throw new IpcValidationError("attachments.images 必须是数组");
  const images: DraftImageData[] = [];
  let total = 0;
  for (const item of value) {
    if (images.length >= limits.draftMaxImages) {
      warnings.push("images");
      break;
    }
    if (!isRecord(item)) {
      warnings.push("images");
      continue;
    }
    const mimeType = item["mimeType"];
    const data = item["data"];
    if (
      !isImageMime(mimeType) ||
      typeof data !== "string" ||
      !base64Pattern.test(data) ||
      data.length > limits.draftMaxImageChars
    ) {
      warnings.push("images");
      continue;
    }
    if (total + data.length > limits.draftMaxTotalImageChars) {
      warnings.push("images");
      continue;
    }
    total += data.length;
    const width = parseDimension(item["width"]);
    const height = parseDimension(item["height"]);
    images.push({ mimeType, data, ...(width !== undefined && height !== undefined ? { width, height } : {}) });
  }
  return { images, warnings };
}

function parsePasteMap(
  value: unknown,
  counterValue: unknown,
): { pastes: Record<string, string>; pasteCounter: number; warnings: DraftSaveWarning[] } {
  const warnings: DraftSaveWarning[] = [];
  const pastes: Record<string, string> = {};
  let count = 0;
  let total = 0;
  let maxKey = 0;
  if (value !== undefined) {
    if (!isRecord(value)) throw new IpcValidationError("attachments.pastes 必须是对象");
    const entries = Object.entries(value)
      .map(([key, content]) => [Number(key), content] as const)
      .filter(
        (entry): entry is readonly [number, string] =>
          Number.isInteger(entry[0]) && entry[0] > 0 && typeof entry[1] === "string",
      )
      .sort(([a], [b]) => a - b);
    for (const [n, content] of entries) {
      if (count >= limits.draftMaxPastes || total + content.length > limits.draftMaxPasteChars) {
        warnings.push("pastes");
        continue;
      }
      total += content.length;
      count += 1;
      maxKey = Math.max(maxKey, n);
      pastes[String(n)] = redactSecretCandidates(content);
    }
  }
  let pasteCounter = 0;
  if (counterValue !== undefined) pasteCounter = parseInteger(counterValue, "attachments.pasteCounter", 0, 1_000_000);
  return { pastes, pasteCounter: Math.max(pasteCounter, maxKey), warnings };
}

function parseFileIds(value: unknown): { ids: string[]; warning: boolean } {
  if (value === undefined) return { ids: [], warning: false };
  if (!Array.isArray(value)) throw new IpcValidationError("attachments.files 必须是数组");
  const ids: string[] = [];
  let warning = false;
  for (const item of value) {
    if (ids.length >= limits.draftMaxFiles) {
      warning = true;
      break;
    }
    if (!isRecord(item) || typeof item["id"] !== "string" || item["id"].length === 0 || item["id"].length > 64) {
      warning = true;
      continue;
    }
    ids.push(item["id"]);
  }
  return { ids, warning };
}

const uniqueWarnings = (warnings: readonly DraftSaveWarning[]): DraftSaveWarning[] => [...new Set(warnings)];

function sameStoredFiles(a: readonly StoredFile[], b: readonly StoredFile[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((file, index) => JSON.stringify(file) === JSON.stringify(b[index]));
}

/** 任务删除/归档后去掉它的草稿和持久化附件；不然条目一直占着 maxDrafts，攒满后新任务存不了草稿，附件文件也留在磁盘上。 */
export async function forgetDraft(taskId: string): Promise<void> {
  await serialize(async () => {
    const map = new Map(await load());
    const removed = map.get(taskId);
    if (removed !== undefined) {
      map.delete(taskId);
      await persistDrafts(map);
    }
    await deleteAttachments(taskId);
    if (removed === undefined) return;
    const remaining = new Set<string>();
    for (const entry of map.values()) for (const file of entry.files) remaining.add(file.id);
    for (const file of removed.files) if (!remaining.has(file.id)) forgetComposerFile(file.id);
  });
}

export const draftHandlers: HandlerGroup<"getDrafts" | "saveDraft" | "getDraftStates" | "saveDraftAttachments"> = {
  async getDrafts() {
    return serialize(async () => {
      const map = await load();
      return Object.fromEntries(
        [...map].filter(([, entry]) => entry.text !== "").map(([key, entry]) => [key, entry.text]),
      );
    });
  },

  async saveDraft(key, text) {
    const k = parseString(key, "key", 220);
    // 凭据形状的片段（和 omp 的 paste 检测同形）永远不写进 drafts.json；保护决定 / 确认在 omp 里，这里只是落盘边界。
    const value = redactSecretCandidates(parseString(text, "text", limits.draftMaxChars, { allowEmpty: true }));
    await serialize(async () => {
      const map = new Map(await load());
      if (value === "") {
        if (map.delete(k)) await persistDrafts(map);
        await deleteAttachments(k);
        return;
      }
      const existing = map.get(k);
      if (existing === undefined && map.size >= maxDrafts) throw new Error("too many drafts");
      if (existing?.text === value) return;
      const next = new Map(map);
      next.set(k, { text: value, files: existing?.files ?? [] });
      await persistDrafts(next);
    });
  },

  async getDraftStates() {
    return serialize(async () => {
      const map = await load();
      const states: Record<string, PersistedDraft> = {};
      for (const [key, entry] of map) {
        const attachments = await loadAttachments(key);
        const files: ComposerFile[] = [];
        for (const file of entry.files) {
          const status = await restoreComposerFile(recordOf(file));
          files.push({ id: file.id, name: file.name, size: file.size, status });
        }
        const hasContent =
          entry.text !== "" ||
          attachments.images.length > 0 ||
          Object.keys(attachments.pastes).length > 0 ||
          files.length > 0;
        if (!hasContent) continue;
        states[key] = {
          text: entry.text,
          images: attachments.images.map((image) => ({ ...image })),
          files,
          pastes: { ...attachments.pastes },
          pasteCounter: attachments.pasteCounter,
        };
      }
      return states;
    });
  },

  async saveDraftAttachments(key, raw): Promise<DraftSaveResult> {
    const k = parseString(key, "key", 220);
    const record = parseRecord(raw, "attachments");
    const { images, warnings: imageWarnings } = parseImageList(record["images"]);
    const { pastes, pasteCounter, warnings: pasteWarnings } = parsePasteMap(record["pastes"], record["pasteCounter"]);
    const parsedFiles = parseFileIds(record["files"]);

    return serialize(async () => {
      const map = new Map(await load());
      const entry = map.get(k);
      const files: StoredFile[] = [];
      const seen = new Set<string>();
      let fileWarning = parsedFiles.warning;
      for (const id of parsedFiles.ids) {
        if (seen.has(id)) continue;
        if (files.length >= limits.draftMaxFiles) {
          fileWarning = true;
          break;
        }
        const known = getComposerFile(id) ?? entry?.files.find((file) => file.id === id);
        if (known === undefined) {
          fileWarning = true;
          continue;
        }
        const stored = asRecord(known);
        if (!isSafePath(stored.path)) {
          fileWarning = true;
          continue;
        }
        rememberComposerFile(stored);
        seen.add(id);
        files.push({
          id: stored.id,
          name: redactSecretCandidates(stored.name),
          size: stored.size,
          path: stored.path,
          sizeAtAttach: stored.snapshot.size,
          mtimeMsAtAttach: stored.snapshot.mtimeMs,
        });
      }

      const attachments: StoredAttachments = { images, pastes, pasteCounter };
      const emptyAttachmentsValue = images.length === 0 && Object.keys(pastes).length === 0;
      const willHaveContent = (entry?.text ?? "") !== "" || files.length > 0 || !emptyAttachmentsValue;
      if (entry === undefined && willHaveContent && map.size >= maxDrafts) throw new Error("too many drafts");

      // 先写附件文件，再更新 drafts.json 的条目；任一步失败都不改内存里的文字，渲染进程的草稿也保持原样。
      await persistAttachments(k, attachments);

      let nextMap: Map<string, StoredDraft> | null = null;
      if (willHaveContent) {
        const nextEntry: StoredDraft = { text: entry?.text ?? "", files };
        if (entry === undefined || !sameStoredFiles(entry.files, files)) {
          nextMap = new Map(map);
          nextMap.set(k, nextEntry);
        }
      } else if (entry !== undefined) {
        nextMap = new Map(map);
        nextMap.delete(k);
      }
      if (nextMap !== null) await persistDrafts(nextMap);

      return {
        warnings: uniqueWarnings([...imageWarnings, ...pasteWarnings, ...(fileWarning ? (["files"] as const) : [])]),
      };
    });
  },
};
