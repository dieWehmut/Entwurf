import { useState } from "react";
import { Check, ChevronLeft, ChevronRight, LoaderCircle, Plus, RotateCw, Square } from "lucide-react";
import type { WorkspaceClient, WorkspaceSnapshot } from "../lib/workspace";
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
  onContinue: () => void;
  onNew: () => void;
  onBook: () => void;
  onImport: (page: StudyPage, file: File) => Promise<void>;
  onStop: () => void;
}

export function StudyReview({ client, snapshot, edition, progress, locked, recovering, failed, onNew, onBook, onImport, onContinue, onStop }: Props) {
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
  const label = total === 1 ? "重新生成" : next === total - 1
    ? `${failed ? "重试" : "继续生成"}第 ${next + 1} 页` : `继续生成第 ${next + 1} 至 ${total} 页`;

  return <div className="note-result">
    <header className="note-result-head">
      <div className="study-title">
        <small>{studyLabels[format]} · {complete ? `共 ${total} 页` : `已保存 ${pages.length} / ${total} 页`}</small>
        <h1 id="home-heading" title={title}>{title}</h1>
      </div>
      <button type="button" disabled={locked || !!progress || recovering} onClick={onNew}><Plus size={16}/>新笔记</button>
    </header>
    {current && <div className="study-current">
      <div role="status" aria-live="polite">
        <strong>{total > 1 && `第 ${next + 1} 页 · `}{current.title}</strong>
          <span>{progress && <LoaderCircle size={15}/>}{progress?.message ?? (edition.manual
            ? "在 ChatGPT 网页生成并下载原图。这里只整理文字，不会自动发送。"
            : recovering ? "本页结果尚未确认，继续查看不会重复发送。" : "已暂停，可从这一页继续。")}</span>
      </div>
      {edition.manual
        ? <WebOriginalStep key={JSON.stringify([target.project, target.task, target.version, current.id])}
            client={client} page={current} locked={locked || !!progress} onImport={onImport}/>
        : progress
        ? <button type="button" disabled={!progress.stop} onClick={onStop}><Square size={12} fill="currentColor"/>停止生成</button>
        : <button type="button" disabled={locked} onClick={onContinue}><RotateCw size={15}/>{recovering ? "继续查看进度" : label}</button>}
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
        {!progress && <StudyPdfButton client={client} title={title} pages={pages}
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
