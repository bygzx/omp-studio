// 从 omp 官方仓库对应版本的 tag 拷贝协议类型：RPC wire（服务进程用）和 TSP（任务界面用，连同它引用的 shell-viz / shell-trace / rich-text）。
// 用法：npm run omp:update-wire -- <omp 版本>。依据：docs/architecture/omp-rpc.md「类型从哪来」、docs/architecture/omp-boundaries.md「协议」。
// 拷过来只改一处：相对 import/export 补上 `.generated.ts`（我们的 tsconfig 是 nodenext，相对路径必须带扩展名）。
// 全部下载、转换、校验通过后才统一写盘，任一步失败都不碰现有目标文件。
// 换完 TSP 类型要看 src/main/tsp/tsp-session.ts 的 UNSUPPORTED_KINDS：新种类没写组件前加进去，不向 omp 声明。
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

export interface WireFile {
  source: string;
  target: string;
}

export const WIRE_FILES: readonly WireFile[] = [
  { source: "coding-agent/src/modes/rpc/wire/rpc-wire.generated.ts", target: "omp-wire/rpc-wire.generated.ts" },
  { source: "wire/src/tsp.ts", target: "tsp/tsp.generated.ts" },
  { source: "wire/src/shell-viz.ts", target: "tsp/shell-viz.generated.ts" },
  { source: "wire/src/shell-trace.ts", target: "tsp/shell-trace.generated.ts" },
  { source: "wire/src/rich-text.ts", target: "tsp/rich-text.generated.ts" },
];
export const WIRE_SIBLINGS: ReadonlySet<string> = new Set(["tsp", "shell-viz", "shell-trace", "rich-text"]);

export interface WireFetchResponse {
  readonly ok: boolean;
  readonly status: number;
  text(): Promise<string>;
}

export interface UpdateWireOptions {
  version: string;
  /** 生成的根目录，默认仓库的 src/shared。 */
  root?: string;
  /** 下载基址前缀（对应 packages 目录），默认官方 GitHub raw 的对应 tag。 */
  baseUrl?: string;
  /** 可注入下载源；默认用全局 fetch。 */
  fetch?: (url: string) => Promise<WireFetchResponse>;
  /** 可注入转换步骤（测试用）；默认补齐相对 import/export 的扩展名。 */
  transform?: (file: WireFile, text: string, version: string) => string;
}

export interface WrittenWireFile {
  target: string;
  file: string;
  chars: number;
}

export class WireUpdateError extends Error {
  override name = "WireUpdateError";
}

const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
const REWRITABLE_RELATIVE = /(\bfrom\s+|\bimport\s*\(\s*|\bimport\s+)(["'])\.\/([\w-]+)\2/g;
const RELATIVE_IMPORT = /\b(?:from\s+|import\s*\(\s*|import\s+)(["'])\.\.?\/[^"']*\1/g;

/** 把指向同目录兄弟文件的相对 import/export 补成 `.generated.ts`；未拷的引用留到校验阶段报错。 */
export function rewriteRelativeImports(text: string, siblings: ReadonlySet<string> = WIRE_SIBLINGS): string {
  return text.replace(REWRITABLE_RELATIVE, (whole, lead: string, quote: string, name: string) =>
    siblings.has(name) ? `${lead}${quote}./${name}.generated.ts${quote}` : whole,
  );
}

/** 找出转换后仍指向相对路径、且不是已生成兄弟文件的 import/export。 */
export function findUnresolvedReference(body: string): string | null {
  for (const match of body.matchAll(RELATIVE_IMPORT)) {
    const quote = match[1]!;
    if (match[0].endsWith(`.generated.ts${quote}`)) continue;
    return match[0];
  }
  return null;
}

function fileHeader(version: string, url: string): string {
  return [
    `// omp-studio：此文件从 omp v${version} 原样拷贝（只给相对 import 补了扩展名），不要手改。`,
    `// 来源：${url}`,
    "// 更新：npm run omp:update-wire -- <omp 版本>",
    "// Copyright (c) 2025 Mario Zechner; Copyright (c) 2025-2026 Can Bölük; Copyright (c) 2026 Stencil Labs, Inc.",
    "// MIT License，全文见 src/shared/oh-my-pi-LICENSE.txt（随安装包分发到 resources/licenses/oh-my-pi-MIT.txt）。",
    "",
  ].join("\n");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function defaultFetch(url: string): Promise<WireFetchResponse> {
  return fetch(url);
}

/**
 * 下载、转换、校验全部文件后统一写入。下载/转换/校验任一步失败时，所有目标文件保持原样（不创建、不截断）。
 */
export async function updateWire(options: UpdateWireOptions): Promise<WrittenWireFile[]> {
  const { version } = options;
  if (!VERSION_PATTERN.test(version)) {
    throw new WireUpdateError("用法：npm run omp:update-wire -- <omp 版本，如 19.8.0>");
  }
  const root = options.root ?? path.join(import.meta.dirname, "..", "src", "shared");
  const base = options.baseUrl ?? `https://raw.githubusercontent.com/can1357/oh-my-pi/v${version}/packages`;
  const fetchText = options.fetch ?? defaultFetch;
  const transform = options.transform ?? ((_file: WireFile, text: string) => rewriteRelativeImports(text));

  // 先全部下载成功。
  const downloads = await Promise.all(
    WIRE_FILES.map(async (file) => {
      const url = `${base}/${file.source}`;
      let res: WireFetchResponse;
      try {
        res = await fetchText(url);
      } catch (error) {
        throw new WireUpdateError(`下载失败：${errorMessage(error)} ${url}`);
      }
      if (!res.ok) throw new WireUpdateError(`下载失败：HTTP ${res.status} ${url}`);
      let text: string;
      try {
        text = await res.text();
      } catch (error) {
        throw new WireUpdateError(`下载失败：${errorMessage(error)} ${url}`);
      }
      return { file, url, text };
    }),
  );

  // 再全部转换并校验；这一步失败时还没写过任何目标文件。
  const prepared = downloads.map(({ file, url, text }) => {
    let body: string;
    try {
      body = transform(file, text, version);
    } catch (error) {
      throw new WireUpdateError(`${file.target} 转换失败：${errorMessage(error)}`);
    }
    const unresolved = findUnresolvedReference(body);
    if (unresolved !== null) {
      throw new WireUpdateError(`${file.target} 引用了没拷的文件：${unresolved}，把它加进 files`);
    }
    return { file, url, target: file.target, content: fileHeader(version, url) + body, chars: body.length };
  });

  // 全部就绪后才写：先写完所有临时文件，再逐个改名；任一临时文件写失败都会清掉临时文件，目标文件不变。
  const temps: { temp: string; file: string }[] = [];
  try {
    for (const { target, content } of prepared) {
      const dest = path.join(root, target);
      await mkdir(path.dirname(dest), { recursive: true });
      const temp = `${dest}.omp-update-wire.tmp`;
      await writeFile(temp, content, "utf8");
      temps.push({ temp, file: dest });
    }
  } catch (error) {
    await Promise.all(temps.map(({ temp }) => rm(temp, { force: true })));
    throw new WireUpdateError(`写入失败：${errorMessage(error)}`);
  }
  const written: WrittenWireFile[] = [];
  for (const [index, { temp, file }] of temps.entries()) {
    try {
      await rename(temp, file);
    } catch (error) {
      await Promise.all(temps.slice(index).map((entry) => rm(entry.temp, { force: true })));
      throw new WireUpdateError(`写入失败：${errorMessage(error)}`);
    }
    const entry = prepared[index]!;
    written.push({ target: entry.target, file, chars: entry.chars });
  }
  return written;
}

async function main(): Promise<void> {
  const version = process.argv[2];
  if (!version || !VERSION_PATTERN.test(version)) {
    console.error("用法：npm run omp:update-wire -- <omp 版本，如 19.8.0>");
    process.exitCode = 1;
    return;
  }
  try {
    const written = await updateWire({ version });
    for (const { file, chars } of written) console.log(`已写入 ${file}（omp v${version}，${chars} 字符）`);
  } catch (error) {
    console.error(errorMessage(error));
    process.exitCode = 1;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await main();
}
