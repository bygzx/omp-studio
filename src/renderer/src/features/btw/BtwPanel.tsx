// 旁路提问面板（/btw）：路线 B 下只保留磁盘 btw-history 的历史话题列表与发起新话题入口；
// 回答与追问直接在过程区的 omp 原生 aside 卡（omp.btw.aside）上显示和操作（点 Follow up 切到 omp.editor.btw）。
// 记录在 store/btw-store.ts（主进程读磁盘后的快照/事件），界面状态在 btw-ui-store.ts。
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import type { BtwHistoryTurn } from "../../../../shared/btw.ts";
import type { TaskId } from "../../../../shared/ipc.ts";
import { useT } from "../../i18n/use-t.ts";
import { ArrowUp, Close } from "../../icons.tsx";
import { Markdown } from "../../markdown/index.ts";
import { useBtwRecords } from "../../store/index.ts";
import { IconButton, Tabs } from "../../ui/controls.tsx";
import { reportError } from "../../ui/errors.ts";
import { Reveal } from "../../ui/Reveal.tsx";
import { askBtwQuestion } from "./btw-actions.ts";
import { closeBtw, selectBtwTopic, useBtwUi } from "./btw-ui-store.ts";
import { activeTopic, canAsk, topicLabel } from "./btw-view.ts";
import "./btw.css";

const STICK_SLACK_PX = 24;

function TurnView({ turn }: { turn: BtwHistoryTurn }) {
  const t = useT();
  const running = turn.status === "running";
  const note = turn.status === "complete" || running ? null : t(`btw.status.${turn.status}`);
  return (
    <div className="btw-turn" data-testid="btw-turn" data-status={turn.status}>
      <p className="btw-q">{turn.question}</p>
      {turn.answer !== "" && <Markdown source={turn.answer} streaming={running} />}
      {note !== null && (
        <p className="btw-note" data-status={turn.status} title={turn.error}>
          {note}
        </p>
      )}
    </div>
  );
}

function BtwPanelBody({ taskId, open }: { taskId: TaskId; open: boolean }) {
  const t = useT();
  const ui = useBtwUi(taskId);
  const records = useBtwRecords(taskId);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const stuck = useRef(true);

  const topic = activeTopic(records, ui.selection);
  const latest = topic === null ? null : (topic.followUps?.at(-1) ?? topic);
  const lastAnswer = latest?.answer.length ?? 0;
  const hasTopics = records.length > 1;
  const hasBody = topic !== null;

  // 打开时记下焦点原来在哪，关闭时还回去（输入框里按 Esc 之后继续打字不用再点一下）。
  // 按 open 而不是按卸载：收起动画期间焦点就该回去了。
  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement;
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, [open]);

  useEffect(() => {
    inputRef.current?.focus();
  }, [ui.focusNonce]);

  // 流式时粘底；用户往上翻了就不拽回来。
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (body && stuck.current) body.scrollTop = body.scrollHeight;
  }, [topic?.id, topic?.followUps?.length, lastAnswer]);

  // 主区放不下时面板跟着让高度，只许让问答区（它自己滚）：标题行、话题标签、输入行的高度写进折叠容器的 --btw-chrome，
  // btw.css 拿它当最小高度，面板不会被压到把这几行裁掉（#12）。高度只能量：标签行有没有、字号多大都会变。
  useLayoutEffect(() => {
    const panel = panelRef.current;
    const reveal = panel?.closest<HTMLElement>(".btw-reveal");
    if (!panel || !reveal) return;
    const measure = () => {
      const style = getComputedStyle(panel);
      // 边框 + 上下外边距（面板在折叠容器里，外边距算在容器高度里）。
      let chrome =
        panel.offsetHeight -
        panel.clientHeight +
        Number.parseFloat(style.marginTop) +
        Number.parseFloat(style.marginBottom);
      for (const child of panel.children) if (child !== bodyRef.current) chrome += (child as HTMLElement).offsetHeight;
      reveal.style.setProperty("--btw-chrome", `${chrome}px`);
    };
    measure();
    const observer = new ResizeObserver(measure);
    for (const child of panel.children) observer.observe(child);
    return () => observer.disconnect();
  }, [hasTopics, hasBody]);

  const ask = () => {
    const question = text.trim();
    if (!canAsk(records, question) || sending) return;
    setSending(true);
    askBtwQuestion(taskId, question).then(
      () => {
        setText("");
        setSending(false);
        stuck.current = true;
      },
      (error: unknown) => {
        setSending(false);
        reportError(t, error, t("btw.askFailed"));
      },
    );
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    closeBtw(taskId);
  };

  return (
    <section ref={panelRef} className="btw" aria-label={t("btw.title")} data-testid="btw-panel" onKeyDown={onKeyDown}>
      <header className="btw-head">
        <span className="btw-title" title={t("btw.slashDesc")}>
          {t("btw.title")}
        </span>
        {hasTopics && (
          <div className="btw-topics ui-scroll-fade-x">
            <Tabs
              label={t("btw.topics")}
              idBase={`btw-${taskId}`}
              testId="btw-topics"
              value={topic?.id ?? ""}
              tabs={records.map((record) => ({ id: record.id, label: topicLabel(record), title: record.question }))}
              onChange={(id) => selectBtwTopic(taskId, id)}
            />
          </div>
        )}
        <span className="btw-spacer" />
        <IconButton label={t("btw.close")} testId="btw-close" onClick={() => closeBtw(taskId)}>
          <Close size={14} />
        </IconButton>
      </header>
      {hasBody && (
        <div
          className="btw-body ui-scroll-fade"
          ref={bodyRef}
          data-testid="btw-body"
          onScroll={(event) => {
            const body = event.currentTarget;
            stuck.current = body.scrollHeight - body.scrollTop - body.clientHeight < STICK_SLACK_PX;
          }}
        >
          {[topic, ...(topic.followUps ?? [])].map((turn, index) => (
            <TurnView key={`${topic.id}:${index}`} turn={turn} />
          ))}
        </div>
      )}
      <form
        className="btw-ask"
        onSubmit={(event) => {
          event.preventDefault();
          ask();
        }}
      >
        <div className="btw-pill">
          <input
            ref={inputRef}
            type="text"
            className="btw-input"
            data-testid="btw-input"
            value={text}
            placeholder={t("btw.placeholder")}
            aria-label={t("btw.title")}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              // 输入法选词的回车不是提交；Esc 交给 section 的处理。
              if (event.key === "Enter" && event.nativeEvent.isComposing) event.preventDefault();
            }}
          />
          <button
            type="submit"
            className="btw-send"
            data-testid="btw-send"
            disabled={sending || !canAsk(records, text)}
            aria-label={t("btw.send")}
            title={t("btw.send")}
          >
            <ArrowUp size={15} />
          </button>
        </div>
      </form>
    </section>
  );
}

/** 面板开着才挂载内容：打开时抓住原焦点；关闭（open 变 false）时立刻还回去，收起动画照常放完再卸载。 */
export function BtwPanel({ taskId }: { taskId: TaskId }) {
  const ui = useBtwUi(taskId);
  return (
    <Reveal open={ui.open} className="btw-reveal">
      <BtwPanelBody key={taskId} taskId={taskId} open={ui.open} />
    </Reveal>
  );
}
