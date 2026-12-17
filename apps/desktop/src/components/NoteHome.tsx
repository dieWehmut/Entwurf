import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, BookOpen, BookOpenText, ClipboardList, FileText, Image, ImagePlus, Leaf, Library, LoaderCircle, MoonStar, Network, Paperclip, RotateCw, Square, Waves, X } from "lucide-react";
import type { Run } from "../App";
import { errorMessage, type WorkspaceClient, type WorkspaceSnapshot } from "../lib/workspace";
import { chooseFiles, sourceAccept } from "../lib/web-files";
import { pairAutomation } from "../lib/automation";
import { readStyleReference, type StyleReference } from "../lib/style-reference";
import { filename } from "../lib/note-generation";
import type { StudyFormat } from "../lib/study-edition";
import { clearNoteDraft, readNoteDraft, saveNoteDraft, type NoteDraftTarget } from "../lib/note-draft";
import { noteLibrary } from "../lib/note-library";
import { noteStyles } from "../lib/note-styles";
import { BookBinding } from "./BookBinding";
import { LibraryPicker } from "./LibraryPicker";
import { StudyReview, studyLabels } from "./StudyReview";
import { useStudyEdition } from "./useStudyEdition";
import { NoteStyleMenu } from "./NoteStyleMenu";
import "../styles/note-home.css";
import "../styles/lesson-ready.css";

const styleKey = "entwurf.note-style.v1";
const formats = [
  { id: "note", icon: Image }, { id: "mind-map", icon: Network },
  { id: "handout", icon: BookOpenText }, { id: "review", icon: ClipboardList },
] as const;
const examples = [
  { icon: MoonStar, label: "月相变化", prompt: "画一张月相变化图，按顺序标出新月、上弦月、满月和下弦月，解释亮面为什么变化。" },
  { icon: Leaf, label: "光合作用", prompt: "从一片叶子的视角，画出光合作用需要的光、水和二氧化碳，以及生成的糖和氧气。" },
  { icon: Waves, label: "水的循环", prompt: "画一张从海洋到山间的水循环图，用箭头串起蒸发、凝结、降水和径流。" },
];
function initialStyle() {
  const id = localStorage.getItem(styleKey);
  return noteStyles.find(item => item.id === id)?.id ?? noteStyles[0].id;
}
interface Props {
  startBlank?: boolean;
  client: WorkspaceClient;
  snapshot: WorkspaceSnapshot | null;
  onSnapshot: (snapshot: WorkspaceSnapshot) => void;
  run: Run;
  locked: boolean;
  onTask: () => void;
}
export function NoteHome({ startBlank, client, snapshot, onSnapshot, run, locked, onTask }: Props) {
  const draftTarget = useMemo<NoteDraftTarget | null>(() =>
    snapshot?.project.id && snapshot.selected_task_id ? { project: snapshot.project.id, task: snapshot.selected_task_id } : null,
    [snapshot?.project.id, snapshot?.selected_task_id]);
  const draftSlot = draftTarget ? JSON.stringify([draftTarget.project, draftTarget.task]) : "";
  const [initialDraft] = useState(() => startBlank ? null : readNoteDraft(draftTarget));
  const [instruction, setInstruction] = useState(initialDraft?.instruction ?? "");
  const [sample, setSample] = useState<StyleReference | null>(null);
  const referencePicker = useRef<HTMLInputElement>(null);
  const [paths, setPaths] = useState<string[]>([]);
  const [files, setFiles] = useState<File[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [styleId, setStyleId] = useState(initialStyle);
  const [custom, setCustom] = useState(initialDraft?.custom ?? "");
  const [menu, setMenu] = useState(false);
  const [binding, setBinding] = useState(false);
  const [picker, setPicker] = useState(false);
  const [format, setFormat] = useState<StudyFormat>(initialDraft?.format ?? "note");
  const [customCount, setCustomCount] = useState<number | null>(initialDraft?.customCount ?? null);
  const [loadedSlot, setLoadedSlot] = useState(draftSlot);
  const draft = useRef(0);
  const targetRef = useRef(draftTarget);
  targetRef.current = draftTarget;
  const loadedTarget = useRef(draftTarget);
  const migratedFrom = useRef<NoteDraftTarget | null>(null);
  const submitOrigin = useRef<NoteDraftTarget | null>(null);
  const clearDraft = useCallback(() => {
    draft.current++;
    setSample(null); setPaths([]); setFiles([]); setSelected([]); setInstruction("");
    setCustomCount(null); setCustom(""); setPicker(false); setBinding(false); setMenu(false);
  }, []);
  const leaveDraft = useCallback(() => {
    draft.current++;
    const next = targetRef.current;
    const previous = loadedTarget.current;
    // A revision change clears the draft; navigating to another task restores
    // that task's own saved draft when one exists.
    const sameTarget = !!previous && !!next && previous.project === next.project && previous.task === next.task;
    const saved = next && !sameTarget ? readNoteDraft(next) : null;
    setSample(null); setPaths([]); setFiles([]); setSelected([]);
    setInstruction(saved?.instruction ?? ""); setCustomCount(saved?.customCount ?? null); setCustom(saved?.custom ?? "");
    if (saved) setFormat(saved.format);
    setPicker(false); setBinding(false); setMenu(false);
    loadedTarget.current = next;
    migratedFrom.current = null;
    setLoadedSlot(next ? JSON.stringify([next.project, next.task]) : "");
  }, []);
  const discardDraft = useCallback(() => {
    clearDraft(); setFormat("note");
    const current = targetRef.current;
    if (current) clearNoteDraft(current);
    if (migratedFrom.current) { clearNoteDraft(migratedFrom.current); migratedFrom.current = null; }
    loadedTarget.current = current;
    setLoadedSlot(current ? JSON.stringify([current.project, current.task]) : "");
  }, [clearDraft]);
  const submittedDraft = useCallback(() => {
    const origin = submitOrigin.current;
    if (origin) clearNoteDraft(origin);
    if (migratedFrom.current) { clearNoteDraft(migratedFrom.current); migratedFrom.current = null; }
    submitOrigin.current = null;
    // Keep the chosen reference and attachments available for review and
    // continuation, but forget the submitted composer text right away.
    draft.current++;
    setInstruction(""); setCustomCount(null); setCustom(""); setFormat("note");
    setMenu(false); setPicker(false); setBinding(false);
    const current = targetRef.current;
    if (current) clearNoteDraft(current);
    loadedTarget.current = current;
    setLoadedSlot(current ? JSON.stringify([current.project, current.task]) : "");
  }, []);
  const { edition, parked, active, progress, issue, setup, execute, importPage, reset, resume, setIssue, setSetup } =
    useStudyEdition({ startBlank, client, snapshot, onSnapshot, onLeave: leaveDraft, onSubmitted: submittedDraft, run, locked });
  useLayoutEffect(() => {
    if (loadedSlot === draftSlot) return;
    // A submit checkpoint switches to the new task without onLeave. Keep the
    // in-progress input and move its draft to the new task.
    const previous = loadedTarget.current;
    if (previous && draftTarget && (previous.project !== draftTarget.project || previous.task !== draftTarget.task)) {
      migratedFrom.current = previous;
    }
    loadedTarget.current = draftTarget;
    setLoadedSlot(draftSlot);
  }, [draftSlot, draftTarget, loadedSlot]);
  const draftReady = loadedSlot === draftSlot;
  const edited = useRef(!startBlank);
  const touch = useCallback(() => { edited.current = true; }, []);
  useEffect(() => {
    if (!draftReady || !draftTarget) return;
    // A fresh note starts blank without adopting the stored draft; leave that
    // stored draft untouched until the owner edits this composer.
    if (!edited.current) return;
    if (saveNoteDraft(draftTarget, { instruction, format, custom, customCount }) && migratedFrom.current) {
      clearNoteDraft(migratedFrom.current);
      migratedFrom.current = null;
    }
  }, [draftReady, draftTarget, draftSlot, instruction, format, custom, customCount]);
  const text = useRef<HTMLTextAreaElement>(null);
  const more = useRef<HTMLDivElement>(null);
  const library = useMemo(() => noteLibrary(snapshot), [snapshot]);
  const sources = library.filter(item => selected.includes(item.id));
  const disabled = locked || !!progress || !!active;
  const ready = !!(instruction.trim() || sources.length || paths.length || files.length);
  const attachments = sources.length + paths.length + files.length;
  const book = format === "handout" || format === "review";
  const count = !book ? 1 : customCount ?? Math.min(16, Math.max(attachments, format === "review" ? 4 : 3));
  const action = sample ? "核对出图内容" : format === "note" ? "生成图片" : format === "mind-map" ? "生成导图" : format === "handout" ? "生成讲义" : "生成复习资料";

  useEffect(() => {
    const field = text.current;
    if (!field) return;
    field.style.height = "auto";
    field.style.height = field.scrollHeight + "px";
  }, [instruction]);
  useEffect(() => {
    if (!menu) return;
    const click = (e: PointerEvent) => { if (!more.current?.contains(e.target as Node)) setMenu(false); };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") { setMenu(false); more.current?.querySelector("button")?.focus(); }
    };
    window.addEventListener("pointerdown", click);
    window.addEventListener("keydown", key);
    return () => { window.removeEventListener("pointerdown", click); window.removeEventListener("keydown", key); };
  }, [menu]);

  function attach() {
    setMenu(false); setIssue("");
    const version = draft.current;
    void run("选择资料", async () => {
      if (client.runtime === "browser" || client.runtime === "local-http") {
        const chosen = await chooseFiles(sourceAccept, true);
        if (version !== draft.current) return;
        if (chosen.some(file => file.size > 32 * 1024 * 1024)) throw new Error("每个资料文件不得超过 32 MiB。");
        setFiles(previous => [...previous, ...chosen.filter(file => !previous.some(other => file.name === other.name && file.size === other.size && file.lastModified === other.lastModified))]);
        return;
      }
      const chosen = await client.call("choose_sources", undefined);
      if (version === draft.current && chosen.length) setPaths(previous => [...new Set([...previous, ...chosen])]);
    });
  }
  function chooseReference() {
    setMenu(false);
    referencePicker.current?.click();
  }
  function loadReference(file?: File) {
    if (!file || disabled) return;
    const version = draft.current;
    const required = edition?.referenceHash;
    if (!required) setSample(null);
    void run("查看风格参考图", async () => {
      setIssue("");
      try {
        const reference = await readStyleReference(file);
        if (version !== draft.current) return;
        if (required && reference.sha256 !== required) throw new Error("这张图和本册的参考图不同，请选择原文件。");
        setSample(reference);
      } catch (error) { if (version === draft.current) setIssue(errorMessage(error)); }
    });
  }
  const matchingSample = sample && sample.sha256 === edition?.referenceHash ? sample : undefined;

  function submit(manual = false) {
    if (locked || progress || (!active && !ready)) return;
    if (!active && selected.length !== sources.length) {
      setIssue("资料库已更新，请重新选择本次资料。"); setPicker(true); return;
    }
    setMenu(false);
    if (!active) submitOrigin.current = draftTarget;
    void execute(active ? undefined : { instruction, sources, paths, files, styleId, custom, format, count }, manual,
      active ? undefined : sample ?? undefined);
  }
  function newNote() {
    reset(); discardDraft();
    requestAnimationFrame(() => text.current?.focus());
  }
  function stop() {
    void progress?.stop?.().catch(e => setIssue(errorMessage(e)));
  }
  async function connect() {
    try {
      if (client.runtime === "browser") await pairAutomation();
      else if (client.runtime === "local-http") window.open("/pair.html", "_blank", "noopener,noreferrer");
      else await client.call("open_automation_setup", undefined);
      setIssue(""); setSetup(false);
    } catch (e) { setIssue(errorMessage(e)); }
  }
  function openBinding() { setMenu(false); setBinding(true); }
  function addLibrary() { setMenu(false); setPicker(true); }
  function closeLibrary() {
    setPicker(false);
    requestAnimationFrame(() => text.current?.focus());
  }
  return <section className={`note-home${edition ? " has-result" : ""}`} aria-labelledby="home-heading">
    <input type="file" hidden aria-label="选择风格参考图" accept="image/png,image/jpeg,image/webp" disabled={disabled}
      ref={referencePicker} onChange={event => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = "";
        loadReference(file);
      }}/>
    {edition && snapshot ? <StudyReview client={client} snapshot={snapshot} edition={edition} progress={progress} locked={locked}
      recovering={!!active} failed={!!issue} onNew={newNote} onImport={importPage} onBook={openBinding}
      reference={matchingSample} chooseReference={chooseReference}
      onContinue={onePage => { void execute(undefined, false, matchingSample, onePage); }} onStop={stop}/>
      : <>
    <header className="note-intro">
      <svg viewBox="0 0 96 68" width="96" height="68" fill="none" aria-hidden="true">
        <g transform="rotate(-10 42 37)" strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round">
          <rect x="18" y="16" width="51" height="40" rx="7" fill="var(--note-paper)" stroke="currentColor"/>
          <path d="M18 43l13-12a3 3 0 0 1 4 0l12 11 7-6a3 3 0 0 1 4 0l11 10v3a7 7 0 0 1-7 7H25a7 7 0 0 1-7-7Z" fill="#bfb6fc" stroke="currentColor"/>
          <circle cx="48" cy="28" r="5" fill="#ffc784" stroke="currentColor"/>
          <path d="M27 48h19m-19 4h12" stroke="currentColor"/>
        </g>
        <g transform="rotate(36 67 40)" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round">
          <path d="M62 24a5 5 0 0 1 10 0v28l-5 10-5-10Z" fill="#ffa9bc"/>
          <path d="M62 52h10l-5 10Z" fill="var(--note-paper)"/>
          <path d="M62 29h10m-7 29h4"/>
        </g>
        <path d="M78 3q0 9 9 9-9 0-9 9 0-9-9-9 9 0 9-9Z" stroke="currentColor" strokeWidth="1.6" fill="#ffd488"/>
        <path d="M9 14v8m-4-4h8" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/>
      </svg>
      <h1 id="home-heading">今天想画什么笔记？</h1>
    </header>
    <div className="study-formats" role="group" aria-label="选择笔记形式">
      {formats.map(({ id, icon: Icon }) => <button key={id} type="button" aria-pressed={format === id}
        disabled={disabled} onClick={() => { touch(); setFormat(id); setCustomCount(null); text.current?.focus(); }}>
        <Icon size={16}/>{studyLabels[id]}
      </button>)}
    </div>
    <form className="note-composer" onSubmit={e => { e.preventDefault(); submit(); }}>
      {sample && <div className="lesson-sample">
        <img src={"data:" + sample.mime_type + ";base64," + sample.base64} alt="风格参考图预览"/>
        <div><strong>风格参考图</strong><small>借鉴配色、笔触和排版</small></div>
        <button type="button" disabled={disabled} onClick={chooseReference}>更换</button>
        <button type="button" disabled={disabled} aria-label="移除风格参考图" onClick={() => setSample(null)}><X size={15}/></button>
      </div>}
      {(paths.length > 0 || sources.length > 0 || files.length > 0) && <div className="note-attachments" aria-label="本次资料">
        {files.map((file,index) => <span key={file.name+index} className="note-file"><FileText size={18}/><span>{file.name}</span>
          <button type="button" aria-label={"移除 " + file.name} disabled={disabled} onClick={() => setFiles(previous => previous.filter(item => item !== file))}><X size={14}/></button></span>)}
        {paths.map(path => <span key={path} className="note-file"><FileText size={18}/><span>{filename(path)}</span>
          <button type="button" aria-label={"移除 " + filename(path)} disabled={disabled} onClick={() => setPaths(current => current.filter(item => item !== path))}><X size={14}/></button></span>)}
        {sources.map(source => <span key={source.id} className="note-file"><BookOpen size={18}/>
          <button type="button" title={source.taskTitle} disabled={disabled} onClick={addLibrary}>{source.name}</button>
          <button type="button" aria-label={"移除 " + source.name} disabled={disabled} onClick={() => setSelected(ids => ids.filter(id => id !== source.id))}><X size={14}/></button></span>)}
      </div>}
      <textarea id="note-text" ref={text} rows={1} aria-label="笔记内容" autoComplete="off" placeholder={attachments ? "补充本次要讲清楚的重点，或直接生成…" :
          book ? "输入课题，或添加多份 PDF，按页整理学习内容…" : format === "mind-map" ? "输入中心主题，或添加资料梳理知识脉络…" : "输入主题、粘贴内容，或从资料库挑选…"} value={instruction}
        disabled={disabled} onChange={e => { touch(); setInstruction(e.target.value); }}
        onKeyDown={e => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) { e.preventDefault(); submit(); } }}/>
      {custom.trim() && <div className="note-custom-preview">
        <span title={custom}>{custom.trim()}</span>
        <button type="button" aria-label="清除自定义风格" disabled={disabled} onClick={() => { touch(); setCustom(""); }}><X size={14}/></button>
      </div>}
      <div className="note-actions">
        <div className="note-more" ref={more} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node)) setMenu(false); }}>
          <button type="button" className="note-plus" disabled={disabled} aria-label="添加资料" aria-expanded={menu} title="添加资料，支持多选 PDF" onClick={() => setMenu(value => !value)}><Paperclip size={18}/></button>
          {menu && <div className="note-add-list">
            <button type="button" onClick={attach}><Paperclip size={17}/>添加本地文件</button>
            <small>可多选 PDF、文档和图片</small>
            <button type="button" onClick={chooseReference}><ImagePlus size={17}/>{sample ? "更换风格参考图" : "添加风格参考图"}</button>
            <small>PNG、JPEG 或 WebP，最大 4 MiB</small>
            <button type="button" onClick={addLibrary}><Library size={17}/>从资料库选择</button>
            {!!snapshot?.project.generated_images?.length &&
              <button type="button" onClick={openBinding}><BookOpenText size={17}/>合并成册</button>}
          </div>}
        </div>
        <button type="button" className="note-library-shortcut" onClick={addLibrary} disabled={disabled} aria-label="打开资料库" aria-haspopup="dialog"
          title={library.length ? `从当前项目的 ${library.length} 份资料中选择` : "打开资料库"}>
          <Library size={17}/><span>资料库</span>
          {library.length > 0 && <small>{library.length}</small>}
        </button>
        <NoteStyleMenu styleId={styleId} custom={custom} disabled={disabled} onChange={(id, extra) => { touch(); setStyleId(id); setCustom(extra); localStorage.setItem(styleKey, id); }}/>
        {book && <label className="study-count" title="生成页数">
          <select aria-label="生成页数" value={count} disabled={disabled} onChange={event => { touch(); setCustomCount(Number(event.target.value)); }}>
            {Array.from({ length: 15 }, (_, index) => <option key={index} value={index + 2}>{index + 2} 页</option>)}
          </select>
        </label>}
        <span className="note-spacer"/>
        {progress ? <button className="note-send" title="停止生成" aria-label="停止生成" type="button" disabled={!progress.stop}
          onClick={stop}><Square size={14} fill="currentColor"/></button>
          : <button className="note-send" title={active ? "继续查看进度" : action + " (Ctrl + Enter)"} aria-label={active ? "继续查看进度" : action} type="submit"
            aria-keyshortcuts="Control+Enter Meta+Enter" disabled={locked || (!active && !ready)}>
            {active ? <RotateCw size={19}/> : <><span>{action}</span><ArrowUp size={19} strokeWidth={2.1}/></>}
          </button>}
      </div>
    </form>
    {!progress && !active && <div className="note-starters">
      {ready ? <><p>{attachments > 0 && `已选 ${attachments} 份资料 · `}{book ? `逐页生成 ${count} 张原图，合并为 PDF` : "生成一张原图"}
            <br/>发送至 ChatGPT 网页图像的内容包括主题、风格{attachments > 0 && "、所选资料名和提取的文字"}{sample && "。确认后每页会附上参考图原件"}</p>
          <button type="button" className="web-start" disabled={disabled} onClick={() => submit(true)}
            title="复制本页要求到常用浏览器，生成后再导入下载的原图">从网页逐页导入</button></>
        : examples.map(({ icon: Icon, label, prompt }) =>
          <button type="button" key={label} title={prompt} disabled={disabled} onClick={() => {
            touch(); setInstruction(prompt); text.current?.focus();
          }}><Icon size={15}/>{label}</button>)}
    </div>}
    {parked && !progress && !ready && <div className="note-recovery">
      <span title={parked.title}>{parked.title}</span>
      <button type="button" disabled={locked} onClick={() => { clearDraft(); resume(); }}>
        {parked.ticket ? "返回待确认的任务" : `继续第 ${parked.page} 页`}
      </button>
    </div>}
    {progress && <div className="note-progress" role="status"><LoaderCircle size={16}/>{progress.message}…</div>}
    {active && !progress && <div className="note-recovery"><ImagePlus size={16}/>上次生成尚未确认
      <button type="button" disabled={locked} onClick={() => submit()}>继续查看</button>
      <button type="button" disabled={locked} onClick={onTask}>查看任务</button>
      <button type="button" disabled={locked} onClick={newNote}>暂存并新建</button></div>}
      </>}
    {issue && <div className="note-error" role="alert"><span>{issue}</span>
      {setup && <button type="button" disabled={locked} onClick={() => { void connect(); }}>连接浏览器扩展</button>}
      {!setup && snapshot?.selected_task_id && <button type="button" disabled={locked} onClick={onTask}>查看任务</button>}</div>}
    {binding && snapshot && <BookBinding key={snapshot.project.id} client={client} snapshot={snapshot} onClose={() => setBinding(false)}/>}
    {picker && <LibraryPicker items={library} selected={selected} onClose={closeLibrary} onAttach={() => { setPicker(false); attach(); }}
      onApply={ids => { setSelected(ids); closeLibrary(); setIssue(""); }} />}
  </section>;
}
