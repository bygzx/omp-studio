// `@` 文件引用补全（spec 4.14 FileMenu）：光标前面的词以 `@` 开头时，向主进程要项目文件列表（use-file-menu.ts）；
// Tab/Enter 把它替换成 `@相对路径 `，omp 自己会把 `@路径` 展开成文件内容。这里只放纯函数。

export interface AtReference {
  /** `@` 在文本里的下标。 */
  start: number;
  /** `@` 后面、光标前面已经敲的字符。 */
  query: string;
}

/** 光标前的词是 `@xxx` 或 `@"xxx`（`@` 在文本开头或空白之后）时返回它；邮箱 `a@b` 不算。 */
export function atReference(text: string, caret: number): AtReference | null {
  const before = text.slice(0, caret);
  // 引号里的路径可以带空格（`@"my dir/`，还没闭合）；闭合的 `@"…"` 后面不再补全。
  const match = /(^|\s)@(?:"([^"]*)|([^\s@]*))$/.exec(before);
  if (!match) return null;
  const query = match[2] ?? match[3] ?? "";
  return { start: (match.index ?? 0) + (match[1]?.length ?? 0), query };
}

/**
 * 把 `@query` 换成 `@path `（文件，后面补一个空格，方便接着写）或 `@目录/`（目录，不补空格，
 * 菜单继续列这个目录）；返回新文本和新光标位置。
 */
export function applyFileCompletion(
  text: string,
  caret: number,
  reference: AtReference,
  file: string,
): { text: string; caret: number } {
  // 原来的引用带引号时，把后面的同一段路径和闭合引号一起换掉。
  const quotedReference = text[reference.start + 1] === '"';
  const after = quotedReference ? text.slice(caret).replace(/^[^"]*"?/, "") : text.slice(caret).replace(/^[^\s@]*/, "");
  const directory = file.endsWith("/");
  // 后面已经是空白就不再补空格，光标越过它；目录后面不越过，不然查询词离开了 `@目录/`。
  const spaced = !directory && /^\s/.test(after);
  // 路径带空格时用 omp 的 `@"…"` 写法；目录保持开引号，方便接着往下钻。
  const needsQuotes = /\s/.test(file);
  const inserted = needsQuotes
    ? directory
      ? `@"${file}`
      : `@"${file}"${spaced ? "" : " "}`
    : directory || spaced
      ? `@${file}`
      : `@${file} `;
  return {
    text: text.slice(0, reference.start) + inserted + after,
    caret: reference.start + inserted.length + (spaced ? 1 : 0),
  };
}

/** 文件树的"插入到输入框"：`@路径`；路径带空白时加引号（omp 的 `@"…"` 写法，同文件附件发送时的写法）。 */
export function fileMention(path: string): string {
  return /\s/.test(path) ? `@"${path}"` : `@${path}`;
}
