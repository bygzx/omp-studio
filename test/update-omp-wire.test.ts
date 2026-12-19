// npm run omp:update-wire 的原子性、rich-text 目标和 hello 边界回归。
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  updateWire,
  WIRE_FILES,
  type UpdateWireOptions,
  type WireFile,
  type WireFetchResponse,
} from "../scripts/update-omp-wire.ts";
import { buildTspEnv, TspSession } from "../src/main/tsp/tsp-session.ts";
import { TSP_KINDS, isRichTextNode } from "../src/shared/tsp/tsp.generated.ts";

const repoRoot = path.resolve(import.meta.dirname, "..");
const fakeTsp = path.join(repoRoot, "test", "fake-omp", "fake-tsp-omp.ts");
const VERSION = "19.8.0";
const BASE = `https://example.test/v${VERSION}/packages`;

const SOURCE_TEXTS: Readonly<Record<string, string>> = {
  "coding-agent/src/modes/rpc/wire/rpc-wire.generated.ts": "export interface RpcHello {}\n",
  "wire/src/tsp.ts": [
    'import type { RichTextAtom } from "./rich-text";',
    'import type { ShellVizPresentation } from "./shell-viz";',
    'export * from "./rich-text";',
    'export { ShellVizPresentation } from "./shell-viz";',
    "",
  ].join("\n"),
  "wire/src/shell-viz.ts": [
    'import type { ShellTraceState } from "./shell-trace";',
    "export interface ShellVizPresentation { trace?: ShellTraceState }",
    "",
  ].join("\n"),
  "wire/src/shell-trace.ts": "export interface ShellTraceState {}\n",
  "wire/src/rich-text.ts": [
    "export interface RichTextAtom {}",
    "export function isRichTextNode(): boolean { return true; }",
    "",
  ].join("\n"),
};

let scratch: string;
beforeAll(async () => {
  scratch = await mkdtemp(path.join(os.tmpdir(), "omp-studio-update-wire-"));
});
afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
});

function fetchFrom(
  texts: Readonly<Record<string, string>>,
  overrides: Partial<Record<string, WireFetchResponse>> = {},
) {
  return async (url: string): Promise<WireFetchResponse> => {
    for (const file of WIRE_FILES) {
      if (!url.endsWith(`/${file.source}`)) continue;
      const override = overrides[file.source];
      if (override) return override;
      const text = texts[file.source];
      if (text === undefined) return { ok: false, status: 404, text: async () => "" };
      return { ok: true, status: 200, text: async () => text };
    }
    return { ok: false, status: 404, text: async () => "" };
  };
}

async function snapshot(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  async function walk(current: string, prefix: string): Promise<void> {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full, rel);
      else out[rel] = (await readFile(full)).toString("base64");
    }
  }
  try {
    await walk(dir, "");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return out;
}

async function seedExisting(root: string): Promise<void> {
  await mkdir(path.join(root, "omp-wire"), { recursive: true });
  await mkdir(path.join(root, "tsp"), { recursive: true });
  await writeFile(path.join(root, "omp-wire", "rpc-wire.generated.ts"), "旧 RPC\n");
  await writeFile(path.join(root, "tsp", "tsp.generated.ts"), "旧 TSP\n");
}

function options(
  root: string,
  fetch: NonNullable<UpdateWireOptions["fetch"]>,
  extra: Partial<UpdateWireOptions> = {},
): UpdateWireOptions {
  return { version: VERSION, root, baseUrl: BASE, fetch, ...extra };
}

describe("update-omp-wire", () => {
  it("下载全部目标（含 rich-text），把相对 import/export 指向生成的本地文件，再统一写入", async () => {
    const root = path.join(scratch, "success");
    const written = await updateWire(options(root, fetchFrom(SOURCE_TEXTS)));
    expect(written.map((entry) => entry.target)).toEqual(WIRE_FILES.map((entry) => entry.target));
    expect(written.map((entry) => entry.target)).toContain("tsp/rich-text.generated.ts");

    const rpc = await readFile(path.join(root, "omp-wire", "rpc-wire.generated.ts"), "utf8");
    expect(rpc).toContain(`此文件从 omp v${VERSION} 原样拷贝`);
    expect(rpc).toContain(`来源：${BASE}/coding-agent/src/modes/rpc/wire/rpc-wire.generated.ts`);
    expect(rpc.endsWith("export interface RpcHello {}\n")).toBe(true);

    const tsp = await readFile(path.join(root, "tsp", "tsp.generated.ts"), "utf8");
    expect(tsp).toContain('from "./rich-text.generated.ts"');
    expect(tsp).toContain('from "./shell-viz.generated.ts"');
    expect(tsp).toContain('export * from "./rich-text.generated.ts"');
    expect(tsp).not.toMatch(/from "\.\/(?![\w-]+\.generated\.ts")/);

    const shellViz = await readFile(path.join(root, "tsp", "shell-viz.generated.ts"), "utf8");
    expect(shellViz).toContain('from "./shell-trace.generated.ts"');
    const richText = await readFile(path.join(root, "tsp", "rich-text.generated.ts"), "utf8");
    expect(richText).toContain("export interface RichTextAtom {}");

    const files = await snapshot(root);
    expect(Object.keys(files).sort()).toEqual(WIRE_FILES.map((entry) => entry.target).sort());
  });

  it("任一项 HTTP 失败时不写任何目标，已有文件逐字节不变", async () => {
    const root = path.join(scratch, "http-failure");
    await seedExisting(root);
    const before = await snapshot(root);
    const fetch = fetchFrom(SOURCE_TEXTS, {
      "wire/src/rich-text.ts": { ok: false, status: 404, text: async () => "" },
    });
    await expect(updateWire(options(root, fetch))).rejects.toThrow(/下载失败：HTTP 404/);
    expect(await snapshot(root)).toEqual(before);
    expect(Object.keys(before)).toEqual(["omp-wire/rpc-wire.generated.ts", "tsp/tsp.generated.ts"]);
  });

  it("下载抛错时同样不写任何目标", async () => {
    const root = path.join(scratch, "network-failure");
    await seedExisting(root);
    const before = await snapshot(root);
    const fetch = async (url: string): Promise<WireFetchResponse> => {
      if (url.endsWith("/wire/src/shell-trace.ts")) throw new Error("connection reset");
      return fetchFrom(SOURCE_TEXTS)(url);
    };
    await expect(updateWire(options(root, fetch))).rejects.toThrow(/下载失败：connection reset/);
    expect(await snapshot(root)).toEqual(before);
  });

  it("转换失败时不写任何目标，已有文件逐字节不变", async () => {
    const root = path.join(scratch, "transform-failure");
    await seedExisting(root);
    const before = await snapshot(root);
    const transform = (file: WireFile, text: string): string => {
      if (file.target === "tsp/tsp.generated.ts") throw new Error("模拟转换失败");
      return text;
    };
    await expect(updateWire(options(root, fetchFrom(SOURCE_TEXTS), { transform }))).rejects.toThrow(
      /tsp\/tsp\.generated\.ts 转换失败：模拟转换失败/,
    );
    expect(await snapshot(root)).toEqual(before);
  });

  it.each([
    ['import { helper } from "./missing";', "未解析的 import"],
    ['export * from "./missing";', "未解析的 export"],
    ['import "./missing";', "未解析的副作用 import"],
  ])("未解析的相对引用（%s）时不写任何目标", async (reference) => {
    const root = path.join(scratch, `unresolved-${Math.random().toString(36).slice(2)}`);
    await seedExisting(root);
    const before = await snapshot(root);
    const texts = { ...SOURCE_TEXTS, "wire/src/tsp.ts": `${reference}\n` };
    await expect(updateWire(options(root, fetchFrom(texts)))).rejects.toThrow(
      /tsp\/tsp\.generated\.ts 引用了没拷的文件：.*\.\/missing/,
    );
    expect(await snapshot(root)).toEqual(before);
  });
});

describe("omp 19.8 生成类型与 hello 边界", () => {
  it("生成类型包含 rich-text 导出和新增 kind", () => {
    expect(TSP_KINDS).toEqual(expect.arrayContaining(["attachment", "el", "shell"]));
    expect(isRichTextNode).toBeTypeOf("function");
  });

  it("hello 不声明 attachment、el 或未实现的 feature（styles、live-audio、window 等）", async () => {
    const fixture = path.join(scratch, "hello-idle.jsonl");
    await writeFile(
      fixture,
      `${JSON.stringify({ t: 0, dir: "out", verb: "o", body: { id: "s:1", mode: "inline" } })}\n`,
    );
    const log = path.join(scratch, "hello.log.jsonl");
    const session = await TspSession.start({
      launch: {
        command: process.execPath,
        args: [fakeTsp, fixture, "--speed=1000", `--log=${log}`],
        cwd: scratch,
        env: { ...buildTspEnv(process.env, "9.9.9") },
      },
      cols: 100,
      appVersion: "9.9.9",
      appearance: { dark: true, reduceMotion: false },
      assignJob: () => () => undefined,
      onBatch: () => undefined,
      onExit: () => undefined,
    });
    try {
      await session.ready;
    } finally {
      await session.close().catch(() => undefined);
    }
    const records = (await readFile(log, "utf8"))
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as { kind: string; verb?: string; body?: Record<string, unknown> });
    const hello = records.find((record) => record.kind === "tsp" && record.verb === "r")?.body;
    const kinds = hello?.["kinds"] as string[];
    const features = hello?.["features"] as string[];
    for (const kind of ["attachment", "el", "json"]) expect(kinds).not.toContain(kind);
    expect(features).toEqual(["blobs", "settle", "adopt", "dock", "reduce-motion", "scroll", "jobs"]);
    for (const feature of ["styles", "live-audio", "window"]) expect(features).not.toContain(feature);
  }, 60_000);
});
