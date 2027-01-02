// 密钥候选的“送进 omp 原生粘贴保护”路由 + omp secret 粘贴对话框的只读解析。
//
// 这里不是保护规则的权威：真正的检测、确认对话框、命名 / 仅本会话 / 普通文字的决定、RichText secret 原子和提交都在
// omp 里（`input-controller.ts` 的 `#handleComposerTextPaste` / `#namePastedSecrets`）。studio 的 send/edit 两条路径
// 原本直接发 `send` / `edit`，绕过 omp 的粘贴检测，所以含有凭据形状的文本必须先降级成“括号粘贴 + 等确认”，再提交。
//
// `secretCandidateSpans` 是 omp 19.8.0 `secrets/detect.ts` + `secrets/patterns.ts` + `pi-ai` 的 `SENSITIVE_TOKEN_RE`
// 的保守镜像：只用来在发送前决定“这条消息是否要走 omp 的粘贴保护路径”，以及命中保护后把本机落盘的草稿 / 历史 / 日志里的
// 同形文本打码（比 omp 更宽：高熵 token 跳过 tokenizer 效率过滤）。权威检测始终是 omp 自己；普通文本（没有候选）仍走
// 原来的 TSP `send` / `edit`，不改变既有协议。
import { isComposerEditorRole } from "./composer-state.ts";
import { findNode, liveSurfaces, nodeRole, plainText, treeNodes, type DocNode, type TspDocument } from "./document.ts";

export interface SecretCandidateSpan {
  readonly start: number;
  readonly end: number;
  readonly value: string;
  readonly kind: "pattern" | "url-password" | "high-entropy";
  readonly label: string;
}

/** pi-ai 的 `SENSITIVE_TOKEN_RE`（大小写不敏感），omp 的 Credential 规则。 */
const SENSITIVE_TOKEN_SOURCE =
  /(?<![a-zA-Z0-9_*-])(gh[opusr]_[a-zA-Z0-9_*]{36,}|github_pat_[a-zA-Z0-9_*]{36,}|glpat-[a-zA-Z0-9_*-]{20,}|sk-proj-[a-zA-Z0-9_*-]{36,}|sk-ant-[a-zA-Z0-9_*-]{36,}|sk-[a-zA-Z0-9_*-]{48,})(?![a-zA-Z0-9_*-])/gi
    .source;

const B = "(?<![A-Za-z0-9_-])";
const E = "(?![A-Za-z0-9_-])";
const PATTERNS: readonly { name: string; source: string; flags?: string }[] = [
  { name: "Credential", source: SENSITIVE_TOKEN_SOURCE, flags: "gi" },
  { name: "AWSAccessKey", source: `${B}(?:AKIA|ASIA)[A-Z0-9]{16}${E}` },
  { name: "GoogleAPIKey", source: `${B}AIza[A-Za-z0-9_-]{30,}${E}` },
  { name: "SlackToken", source: `${B}xox[abprs]-[A-Za-z0-9-]{10,}${E}` },
  { name: "NpmToken", source: `${B}npm_[A-Za-z0-9]{30,}${E}` },
  { name: "StripeKey", source: `${B}(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{20,}${E}` },
  { name: "StripeWebhookSecret", source: `${B}whsec_[A-Za-z0-9]{20,}${E}` },
  { name: "HuggingFaceToken", source: `${B}hf_[A-Za-z0-9]{30,}${E}` },
  { name: "SendGridKey", source: `${B}SG\\.[A-Za-z0-9_-]{22}\\.[A-Za-z0-9_-]{43}${E}` },
  { name: "JWT", source: `${B}eyJ[A-Za-z0-9_-]{10,}\\.eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}${E}` },
  {
    name: "BearerToken",
    source: `(?<=\\bBearer )[A-Za-z0-9._~+/=-]{20,}${E}`,
    flags: "gi",
  },
  { name: "PrivateKey", source: "-----BEGIN [A-Z ]*PRIVATE KEY-----[\\s\\S]*?-----END [A-Z ]*PRIVATE KEY-----" },
];
const URL_PASSWORD_SOURCE = /[a-z][a-z0-9+.-]*:\/\/[^/:@?#\s]*:([^/?#\s]+)@/gi.source;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NON_SECRET_TOKEN_RE = /^(?:@s:|[a-z][a-z0-9+.-]*:\/\/|\.{1,2}\/|~\/|[a-z]:[\\/]|[a-z_]\w*=(?=[^=]))/i;
const EMAIL_RE = /^[^@]+@[^@]+\.[^@]+$/;
const PATH_SEGMENTS_RE = /[^/\\]+[/\\][^/\\]+/;
const NAME_SEGMENT_RE = /^(?:(?:[a-z]+|[A-Z]+|[a-zA-Z]{4,})\d*|\d+|\d{3,4}(?:[a-z]{1,2}|[A-Z]{1,2}))$/;
const NAME_WORD_RE = /[a-z]{3}/;
const NAME_SEPARATOR_RE = /[-_.,()<>[\]{}&]+|::/;
const FILE_EXTENSION_RE = /\.(?:[a-z][a-z0-9]{0,4}|[A-Z][A-Z0-9]{0,4})$/;
const TOKEN_CHARS_RE = /^[\x21-\x7e]+$/;

function isHexDigest(value: string): boolean {
  const length = value.length;
  return (length === 32 || length === 40 || length === 64) && /^[a-f0-9]+$/i.test(value);
}

function isReadableName(value: string): boolean {
  const extension = FILE_EXTENSION_RE.exec(value);
  const stem = extension ? value.slice(0, extension.index) : value;
  if (extension && isHexDigest(stem)) return true;
  let worded = false;
  for (const segment of stem.split(NAME_SEPARATOR_RE)) {
    if (segment === "") continue;
    if (!NAME_SEGMENT_RE.test(segment)) return false;
    worded ||= NAME_WORD_RE.test(segment);
  }
  return worded;
}

function highEntropySpan(text: string): SecretCandidateSpan | undefined {
  const value = text.trim();
  const length = value.length;
  if (length < 20 || length > 512 || !TOKEN_CHARS_RE.test(value)) return;
  if (
    /^\$\$[\s\S]*\$\$$/.test(value) ||
    NON_SECRET_TOKEN_RE.test(value) ||
    EMAIL_RE.test(value) ||
    PATH_SEGMENTS_RE.test(value) ||
    UUID_RE.test(value) ||
    isHexDigest(value) ||
    isReadableName(value.startsWith("@") ? value.slice(1) : value)
  ) {
    return;
  }
  const lower = /[a-z]/.test(value);
  const upper = /[A-Z]/.test(value);
  const digit = /[0-9]/.test(value);
  const symbol = /[^a-zA-Z0-9]/.test(value);
  if (
    Number(lower) + Number(upper) + Number(digit) + Number(symbol) < 3 &&
    !(length >= 32 && digit && (lower || upper))
  ) {
    return;
  }
  const counts = new Map<string, number>();
  for (const char of value) counts.set(char, (counts.get(char) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const probability = count / length;
    entropy -= probability * Math.log2(probability);
  }
  if (entropy < 3.6) return;
  const start = text.length - text.trimStart().length;
  return { start, end: start + length, value, kind: "high-entropy", label: "High-entropy token" };
}

function mergeSpans(spans: readonly SecretCandidateSpan[]): SecretCandidateSpan[] {
  const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end);
  const out: SecretCandidateSpan[] = [];
  for (const span of sorted) {
    const last = out.at(-1);
    if (last && span.start < last.end) {
      if (span.end > last.end) {
        out[out.length - 1] = { ...last, end: span.end, value: last.value + span.value.slice(last.end - span.start) };
      }
      continue;
    }
    out.push(span);
  }
  return out;
}

/**
 * 文本里可能被 omp 的 secret 粘贴检测认出的片段（omp 19.8.0 规则的保守超集：只多不少）。
 * 返回值只用于路由和落盘打码，不直接向用户展示或代替 omp 的确认。
 */
export function secretCandidateSpans(text: string): SecretCandidateSpan[] {
  if (text === "") return [];
  const spans: SecretCandidateSpan[] = [];
  for (const { name, source, flags } of PATTERNS) {
    const pattern = new RegExp(source, (flags ?? "").includes("g") ? flags : `${flags ?? ""}g`);
    for (const match of text.matchAll(pattern)) {
      if (match.index === undefined || match[0] === "") continue;
      spans.push({
        start: match.index,
        end: match.index + match[0].length,
        value: match[0],
        kind: "pattern",
        label: name,
      });
    }
  }
  const urlPattern = new RegExp(URL_PASSWORD_SOURCE, "dgi");
  for (const match of text.matchAll(urlPattern)) {
    const password = match[1] ?? "";
    if (password.length < 8) continue;
    const range = match.indices?.[1];
    if (!range) continue;
    spans.push({
      start: range[0],
      end: range[1],
      value: password,
      kind: "url-password",
      label: "URL password",
    });
  }
  if (spans.length === 0) {
    const token = highEntropySpan(text);
    if (token) spans.push(token);
  }
  return mergeSpans(spans);
}

/** 这条文本是否要走 omp 的原生粘贴保护路径（普通文本继续走原来的 send / edit）。 */
export function mayContainSecret(text: string): boolean {
  return secretCandidateSpans(text).length > 0;
}

export const SECRET_REDACTED = "[protected secret]";

/** 把文本里命中候选规则的片段换成占位符（用于草稿 / 历史 / 日志的落盘打码）。 */
export function redactSecretCandidates(text: string, replacement = SECRET_REDACTED): string {
  const spans = secretCandidateSpans(text);
  if (spans.length === 0) return text;
  let out = "";
  let cursor = 0;
  for (const span of spans) {
    out += text.slice(cursor, span.start) + replacement;
    cursor = span.end;
  }
  return out + text.slice(cursor);
}

/** 括号粘贴的按键字节：omp 的输入控制器按粘贴事件处理（检测 secret、折叠大段粘贴）。 */
export function pasteKeys(text: string): string {
  return `\x1b[200~${text}\x1b[201~`;
}

const SECRET_LINE_ROLE = "omp.secret-paste.line";
const HOOK_SELECT_ROLE = "omp.overlay.hook-select";

export interface SecretPastePromptInfo {
  readonly sf: string;
  /** `omp.overlay.hook-select` 的节点 id。 */
  readonly dialogId: string;
  readonly title: string;
  readonly head: string;
  readonly tail: string;
  readonly facts: string;
  readonly inputId: string | null;
  readonly inputText: string;
  readonly detail: string;
  readonly listId: string | null;
  readonly plainItemId: string | null;
  readonly confirmId: string | null;
  /** 当前提示框的文字指纹：用户输入名字也会变，只用来等“这一步变了”，不代表已确认。 */
  readonly key: string;
}

function ancestor(surfaceNodes: ReadonlyMap<string, DocNode>, node: DocNode, role: string): DocNode | null {
  for (
    let current: DocNode | undefined = node;
    current;
    current = current.parent === null ? undefined : surfaceNodes.get(current.parent)
  ) {
    if (nodeRole(current) === role) return current;
  }
  return null;
}

/** omp 的 secret 粘贴确认框（`omp.overlay.hook-select` 里带 `omp.secret-paste.line` 的那个）；没有为 null。 */
export function findSecretPastePrompt(doc: TspDocument): SecretPastePromptInfo | null {
  for (const surface of liveSurfaces(doc)) {
    for (const region of ["dock", "layer"]) {
      if (!surface.nodes.has(region)) continue;
      for (const node of treeNodes(surface, region)) {
        if (nodeRole(node) !== SECRET_LINE_ROLE) continue;
        const dialog = ancestor(surface.nodes, node, HOOK_SELECT_ROLE);
        if (!dialog) continue;
        const titleNode = findNode(surface, (candidate) => nodeRole(candidate) === "omp.hook-select.title", dialog.id);
        const factsNode = findNode(surface, (candidate) => nodeRole(candidate) === "omp.secret-paste.facts", dialog.id);
        const value = findNode(surface, (candidate) => nodeRole(candidate) === "omp.secret-paste.value", dialog.id);
        let head = "";
        let tail = "";
        if (value) {
          for (const id of value.c) {
            const child = surface.nodes.get(id);
            if (!child) continue;
            if (nodeRole(child) === "omp.secret-paste.censor") continue;
            if (id.endsWith("/head")) head = plainText(child);
            else if (id.endsWith("/tail")) tail = plainText(child);
          }
        }
        const input = findNode(surface, (candidate) => candidate.k === "input", dialog.id);
        const detailNode = findNode(
          surface,
          (candidate) => nodeRole(candidate) === "omp.hook-select.field-detail",
          dialog.id,
        );
        const list = findNode(surface, (candidate) => nodeRole(candidate) === "omp.hook-select.options", dialog.id);
        const plainItem = list?.c.find((id) => {
          const item = surface.nodes.get(id);
          return (
            item !== undefined &&
            (id.endsWith("/plain") || String(item.p["label"] ?? "").toLowerCase() === "not a secret")
          );
        });
        const confirm = findNode(
          surface,
          (candidate) => {
            if (nodeRole(candidate) !== "omp.btn" && candidate.k !== "button") return false;
            const actions = candidate.p["actions"];
            return (
              typeof actions === "object" &&
              actions !== null &&
              (actions as Record<string, unknown>)["click"] === "confirm"
            );
          },
          dialog.id,
        );
        const inputText = typeof input?.p["text"] === "string" ? input.p["text"] : "";
        const detail = detailNode ? plainText(detailNode) : "";
        return {
          sf: surface.id,
          dialogId: dialog.id,
          title: titleNode ? plainText(titleNode) : "",
          head,
          tail,
          facts: factsNode ? plainText(factsNode) : "",
          inputId: input?.id ?? null,
          inputText,
          detail,
          listId: list?.id ?? null,
          plainItemId: plainItem ?? null,
          confirmId: confirm?.id ?? null,
          key: [
            dialog.id,
            titleNode ? plainText(titleNode) : "",
            head,
            tail,
            factsNode ? plainText(factsNode) : "",
            inputText,
            detail,
          ].join("\u0000"),
        };
      }
    }
  }
  return null;
}

export interface ComposerEditorState {
  readonly sf: string;
  readonly id: string;
  readonly text: string;
  readonly decor: readonly unknown[];
}

/** omp 输入框（dock 里普通编辑器态卡片的 editor/input，见 isComposerEditorRole）连同 decor；没有为 null。 */
export function composerEditorState(doc: TspDocument): ComposerEditorState | null {
  for (const surface of liveSurfaces(doc)) {
    if (!surface.nodes.has("dock")) continue;
    const card = findNode(surface, (node) => isComposerEditorRole(nodeRole(node)), "dock");
    if (!card) continue;
    const editor = findNode(surface, (node) => node.k === "editor", card.id);
    if (!editor) continue;
    const decor = Array.isArray(editor.p["decor"]) ? (editor.p["decor"] as readonly unknown[]) : [];
    return {
      sf: surface.id,
      id: editor.id,
      text: typeof editor.p["text"] === "string" ? editor.p["text"] : "",
      decor,
    };
  }
  return null;
}

function richAtomHasSecret(atom: unknown): boolean {
  if (typeof atom !== "object" || atom === null) return false;
  const record = atom as Record<string, unknown>;
  if (record["type"] === "secret") return true;
  if (record["type"] === "paste") return richTextHasSecret(record["content"]);
  return false;
}

function richTextHasSecret(value: unknown): boolean {
  if (typeof value === "string") return false;
  if (Array.isArray(value)) return value.some((part) => richTextHasSecret(part));
  return richAtomHasSecret(value);
}

/** 输入框的 decor 里有没有 omp 的 secret 原子（用户选择了保护，而不是按普通文字）。 */
export function editorHasSecretAtoms(doc: TspDocument): boolean {
  const editor = composerEditorState(doc);
  if (!editor) return false;
  for (const entry of editor.decor) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    if (richAtomHasSecret(record["richAtom"])) return true;
  }
  return false;
}
