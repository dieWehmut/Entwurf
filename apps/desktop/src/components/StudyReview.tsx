import { useState } from "react";
import { Check, ChevronLeft, ChevronRight, LoaderCircle, Plus, RotateCw, Square } from "lucide-react";
import type { WorkspaceClient, WorkspaceSnapshot } from "../lib/workspace";
import type { StyleReference } from "../lib/style-reference";
import type { Progress } from "../lib/note-generation";
import type { StudyFormat } from "../lib/study-edition";
import { WebOriginalStep } from "./WebOriginalStep";
import type { Edition, StudyPage } from "./useStudyEdition";
import { NoteImage } from "./NoteImage";
import { StudyPdfButton } from "./StudyPdfButton";
import "../styles/study-review.css";

export const studyLabels: Record<StudyFormat, string> = {
  note: "图解笔记", "mind-map": "思维导图", handout: "课堂讲义", review: "复习资料",
};
interface Props {
  client: WorkspaceClient;
  snapshot: WorkspaceSnapshot;
  edition: Edition;
  progress: Progress | null;
  locked: boolean;
  recovering: boolean;
  failed: boolean;
  reference?: StyleReference;
  chooseReference: () => void;
  onContinue: (onePage?: boolean) => void;
  onNew: () => void;
  onBook: () => void;
  onImport: (page: StudyPage, file: File) => Promise<void>;
  onStop: () => void;
}

export function StudyReview({ client, snapshot, edition, progress, locked, recovering, failed, reference, chooseReference, onNew, onBook, onImport, onContinue, onStop }: Props) {
  const [chosen, setChosen] = useState<number | null>(null);
  const { target, sheets, title, format } = edition;
  const pages = sheets.flatMap((page, index) => {
    const image = page.run && snapshot.project.generated_images?.find(item =>
      item.run_id === page.run && item.task_id === target.task && item.base_version_id === target.version);
    return image ? [{ image, title: page.title, index }] : [];
  });
  const total = sheets.length;
  const next = sheets.findIndex(page => !page.run);
  const position = chosen !== null && pages[chosen] ? chosen : pages.length - 1;
  const selected = pages[position];
  const complete = pages.length === total;
  const current = sheets[next];
  const planned = Boolean(edition.referenceHash || edition.notices?.length);
  const needsSample = !!edition.referenceHash && !reference;
  const awaiting = planned && !recovering && !failed && !progress && !edition.manual && !pages.length;
  const remaining = total - next;
  const label = awaiting ? (total === 1 ? "确认生成" : "确认生成 " + total + " 页") : total === 1 ? "重新生成" : next === total - 1
    ? `${failed ? "重试" : "继续生成"}第 ${next + 1} 页` : `继续生成第 ${next + 1} 至 ${total} 页`;

  return <div className="note-result">
    <header className="note-result-head">
      <div className="study-title">
        <small>{studyLabels[format]} · {complete ? `共 ${total} 页` : `已保存 ${pages.length} / ${total} 页`}</small>
        <h1 id="home-heading" title={title}>{title}</h1>
      </div>
      <button type="button" disabled={locked || !!progress} onClick={onNew}><Plus size={16}/>{recovering ? "暂存并新建" : "新笔记"}</button>
    </header>
    {current && planned && <section className="lesson-ready" aria-label="核对出图内容">
      {edition.referenceHash && <div className="lesson-sample">
        {reference && <img alt="本册风格参考图" src={"data:" + reference.mime_type + ";base64," + reference.base64}/>}
        <div><strong>风格参考图</strong><small>{edition.manual ? "请在 ChatGPT 图像页附上同一张参考图，再粘贴要求。" :
          recovering ? "正在核对已有任务，不会再次发送。" : needsSample ? "请重新选择本册的原图，核对后才能继续。" :
          "生成时会将参考图原件和本页要求一起发送至 ChatGPT 图像。"}</small></div>
        {needsSample && !recovering && <button type="button" disabled={locked || !!progress}
          onClick={chooseReference}>重新选择参考图</button>}
      </div>}
      {!!edition.notices?.length && <div className="lesson-notices">
        <strong>以下页面没有提取到文字</strong>
        <ul>{edition.notices.map((notice, i) => <li key={i}>{notice}</li>)}</ul>
        <small>如需使用图中信息，可新建笔记并补充描述。继续只使用已提取的内容。</small>
      </div>}
      {!edition.manual && !progress && !recovering && <details>
        <summary>查看待发送的 {remaining} 页要求</summary>
        <div>{sheets.slice(next).map((sheet, i) => <section key={sheet.id}>
          <strong>第 {next + i + 1} 页 · {sheet.title}</strong><p>{sheet.prompt}</p>
        </section>)}</div>
      </details>}
    </section>}
    {current && <div className="study-current">
      <div role="status" aria-live="polite">
        <strong>{total > 1 && `第 ${next + 1} 页 · `}{current.title}</strong>
          <span>{progress && <LoaderCircle size={15}/>}{progress?.message ?? (edition.manual
            ? "在 ChatGPT 网页生成并下载原图。这里只整理文字，不会自动发送。"
            : recovering ? "本页结果尚未确认，继续查看不会重复发送。" : awaiting ? "请核对后再生成，当前还没有发送。" : "已暂停，可从这一页继续。")}</span>
      </div>
      {edition.manual
        ? <WebOriginalStep key={JSON.stringify([target.project, target.task, target.version, current.id])}
            client={client} page={current} locked={locked || !!progress} onImport={onImport}/>
        : progress
        ? <button type="button" disabled={!progress.stop} onClick={onStop}><Square size={12} fill="currentColor"/>停止生成</button>
        : <div className="lesson-confirm">
            {planned && !recovering && remaining > 1 &&
              <button type="button" disabled={locked || needsSample} onClick={() => onContinue(true)}>只生成第 {next + 1} 页</button>}
            <button type="button" disabled={locked || (!recovering && needsSample)} onClick={() => onContinue()}>
              {!awaiting && <RotateCw size={15}/>}{recovering ? "继续查看进度" : label}
            </button>
          </div>}
      {total > 1 && <progress aria-label="已保存页数" value={pages.length} max={total}/>}
    </div>}
    {next < 0 && !complete && <p role="alert">有原图未能匹配到当前任务，请在任务中检查保存结果。</p>}
    {selected && <section className="study-preview" aria-label="按页预览">
      <div className="study-review-bar">
        {total > 1 ? <div className="study-turn">
          <button type="button" aria-label="上一页" disabled={position <= 0} onClick={() => setChosen(position - 1)}><ChevronLeft size={17}/></button>
          <span>{selected.index + 1} / {total}</span>
          <button type="button" aria-label="下一页" disabled={position >= pages.length - 1} onClick={() => setChosen(position + 1)}><ChevronRight size={17}/></button>
          <strong title={selected.title}>{selected.title}</strong>
        </div> : <span className="study-saved"><Check size={16}/>原图已保存</span>}
        {!progress && !recovering && <button type="button" className="study-bind" disabled={locked} onClick={onBook}>合并成册</button>}
        {!progress && <StudyPdfButton key={`${title}:${pages.map(page => page.image.id).join(",")}`} client={client} title={title} pages={pages}
          disabled={locked} label={complete ? "下载 PDF" : `下载已保存的 ${pages.length} 页`}/>}
      </div>
      <NoteImage key={selected.image.id} client={client} image={selected.image} />
      {pages.length > 1 && <nav className="study-page-list" aria-label="选择预览页">
        {pages.map((page, index) => <button key={page.image.id} type="button" aria-current={index === position ? "page" : undefined}
          aria-label={`第 ${page.index + 1} 页，${page.title}`} title={page.title} onClick={() => setChosen(index)}>{page.index + 1}</button>)}
      </nav>}
    </section>}
  </div>;
}
