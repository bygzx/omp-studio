// OMP-12：omp 19.8.0 真实探针 fixture（fixtures/tsp/{mention,model-picker}-19-8.jsonl）经 fake-tsp-omp + TspSession 回放，
// 核对 modeless / caret anchor / search bar / flow up / preview aside，以及未声明 `window` 时 omp 仍下发完整列表。
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildTspEnv, TspSession, type TspSessionExit } from "../src/main/tsp/tsp-session.ts";
import { liveSurfaces, nodeRole } from "../src/shared/tsp/document.ts";
import type { TspEvent } from "../src/shared/tsp/tsp.generated.ts";
import { loadTspFixture, recordedUserEvents } from "./tsp-fixtures.ts";

const root = path.resolve(import.meta.dirname, "..");
const fakeTsp = path.join(root, "test", "fake-omp", "fake-tsp-omp.ts");
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
let scratch: string;
let replayCounter = 0;

beforeAll(async () => {
  scratch = await mkdtemp(path.join(os.tmpdir(), "omp-studio-picker-"));
});
afterAll(async () => {
  await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

interface PickerSnapshot {
  id: string;
  role: string | null;
  p: Record<string, unknown>;
}

interface Replay {
  pickers: PickerSnapshot[];
  hello: Record<string, unknown> | undefined;
  documentHasPicker: boolean;
}

async function replay(name: string): Promise<Replay> {
  replayCounter += 1;
  const lines = loadTspFixture(name);
  const log = path.join(scratch, `${name}-${replayCounter}.jsonl`);
  const pickers: PickerSnapshot[] = [];
  const exited = Promise.withResolvers<TspSessionExit>();
  const session = await TspSession.start({
    launch: {
      command: process.execPath,
      args: [fakeTsp, name, "--speed=1000", `--log=${log}`, "--exit-after-end"],
      cwd: scratch,
      env: { ...buildTspEnv(process.env, "9.9.9") },
    },
    cols: 120,
    appVersion: "9.9.9",
    appearance: { dark: true, reduceMotion: false },
    assignJob: () => () => undefined,
    onBatch: () => undefined,
    onExit: (exit) => exited.resolve(exit),
    onChange: (doc) => {
      for (const surface of liveSurfaces(doc)) {
        for (const node of surface.nodes.values()) {
          if (node.k !== "picker") continue;
          pickers.push({
            id: node.id,
            role: nodeRole(node),
            p: JSON.parse(JSON.stringify(node.p)) as Record<string, unknown>,
          });
        }
      }
    },
  });
  try {
    await session.ready;
    for (const line of lines) {
      if (line.dir !== "in") continue;
      if (line.verb === "k") {
        session.sendKeys(String(line.body));
        await sleep(60);
      } else if (line.verb === "e" && typeof line.body === "object" && line.body !== null) {
        const event = line.body as Record<string, unknown>;
        if (event["ev"] === "ack") continue;
        session.sendEvent(line.body as unknown as TspEvent);
        await sleep(20);
      }
    }
    const exit = await exited.promise;
    expect(exit.closing).toBe(false);
    expect(exit.exitCode).toBe(0);
    const records = (await readFile(log, "utf8").catch(() => ""))
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as { kind?: string; verb?: string; body?: Record<string, unknown> });
    const hello = records.find(
      (record) => record.kind === "tsp" && record.verb === "r" && record.body?.["r"] === "hello",
    )?.body;
    let documentHasPicker = false;
    for (const surface of liveSurfaces(session.document)) {
      for (const node of surface.nodes.values()) if (node.k === "picker") documentHasPicker = true;
    }
    return { pickers, hello, documentHasPicker };
  } finally {
    await session.close().catch(() => undefined);
  }
}

function latestPicker(pickers: readonly PickerSnapshot[], id: string): PickerSnapshot | undefined {
  return pickers.findLast((picker) => picker.id === id);
}

const fixtureNames = ["mention-19-8", "model-picker-19-8"] as const;

describe("OMP-12 真实 omp 19.8.0 picker fixture", () => {
  it.each(fixtureNames)("%s 不含真实路径或凭据", async (name) => {
    const raw = await readFile(path.join(root, "fixtures", "tsp", `${name}.jsonl`), "utf8");
    expect(raw).not.toMatch(/\/Users\/|\/var\/folders\/|omp-tsp-probe-/);
    expect(raw).not.toContain(os.homedir());
    expect(raw).not.toMatch(/sk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}/);
  });

  it("mention-19-8：modeless、search bar、flow up、caret anchor、query/completion 都来自真实 omp 帧", async () => {
    const lines = loadTspFixture("mention-19-8");
    const { pickers, hello, documentHasPicker } = await replay("mention-19-8");
    const picker = latestPicker(pickers, "dock/composer/composer/^complete");
    expect(picker?.role).toBe("omp.mention-picker");
    expect(picker?.p).toMatchObject({
      modal: false,
      size: "md",
      density: "snug",
      layout: "rows",
      search: "bar",
      flow: "up",
      query: "cr",
      completion: "ates/",
      preview: "none",
      anchor: { caret: "dock/composer/composer/line/input" },
      selected: "file:crates/",
      order: ["file:crates/"],
    });
    expect(picker?.p["items"]).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "file:crates/", label: "crates/" })]),
    );
    expect(picker?.p["scopes"]).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "files", label: "Files", icon: "file", count: 1 })]),
    );
    // 关闭后 picker 被 omp 删掉。
    expect(documentHasPicker).toBe(false);
    const keys = lines.filter((line) => line.dir === "in" && line.verb === "k").map((line) => line.body);
    expect(keys).toEqual(expect.arrayContaining(["@", "cr", "\u001b[A", "\u001b"]));
    expect(recordedUserEvents(lines)).toEqual([]);
    // 没声明 window：hello 回复里没有它，omp 下发完整的 order（没有 window 字段）。
    expect(hello?.["features"]).not.toContain("window");
    expect(hello?.["features"]).not.toContain("aside");
    expect(picker?.p["window"]).toBeUndefined();
  });

  it("model-picker-19-8：preview aside + anchor composer + search list 的新布局", async () => {
    const lines = loadTspFixture("model-picker-19-8");
    const { pickers, hello } = await replay("model-picker-19-8");
    const picker = pickers.find((snapshot) => snapshot.p["preview"] === "aside");
    expect(picker?.p).toMatchObject({
      size: "md",
      anchor: "composer",
      search: "list",
      density: "snug",
      layout: "rows",
      preview: "aside",
    });
    expect(Array.isArray(picker?.p["items"])).toBe(true);
    expect(picker?.p["items"]).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "probe/probe-chat", label: "Probe Chat" })]),
    );
    expect(recordedUserEvents(lines)).toEqual([]);
    expect(lines.some((line) => line.dir === "in" && line.verb === "k" && line.body === "\u001bp")).toBe(true);
    expect(hello?.["features"]).not.toContain("window");
  });
});
