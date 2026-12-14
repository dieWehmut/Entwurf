import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, BookOpen, FileText, ImagePlus, Library, LoaderCircle, Paperclip, Plus, RotateCw, Square, X } from "lucide-react";
import type { Run } from "../App";
import { errorMessage, type WorkspaceClient, type WorkspaceSnapshot } from "../lib/workspace";
import { chooseFiles, sourceAccept } from "../lib/web-files";
import { pairAutomation } from "../lib/automation";
import { filename, generateNote, recoverNote, type Progress, type Ticket } from "../lib/note-generation";
import { noteLibrary } from "../lib/note-library";
import { noteStyles } from "../lib/note-styles";
import { LibraryPicker } from "./LibraryPicker";
import { NoteImage } from "./NoteImage";
import { NoteStyleMenu } from "./NoteStyleMenu";
import "../styles/note-home.css";

const styleKey = "entwurf.note-style.v1";
const pendingKey = "entwurf.note-pending.v1";
function savedTicket(): Ticket | null {
  try {
    const ticket = JSON.parse(sessionStorage.getItem(pendingKey) ?? "null");
    if (ticket && ["run", "project", "version", "task"].every(key => typeof ticket[key] === "string" && ticket[key])) return ticket;
  } catch { /* No stored request. */ }
  return null;
}
function initialStyle() {
  const id = localStorage.getItem(styleKey);
  return noteStyles.find(item => item.id === id)?.id ?? noteStyles[0].id;
}
interface Props {
  client: WorkspaceClient;
  snapshot: WorkspaceSnapshot | null;
  onSnapshot: (snapshot: WorkspaceSnapshot) => void;
  run: Run;
  locked: boolean;
  onTask: () => void;
}
export function NoteHome({ client, snapshot, onSnapshot, run, locked, onTask }: Props) {
  const [instruction, setInstruction] = useState("");
  const [paths, setPaths] = useState<string[]>([]);
  const [files, setFiles] = useState<File[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [styleId, setStyleId] = useState(initialStyle);
  const [custom, setCustom] = useState("");
  const [menu, setMenu] = useState(false);
  const [picker, setPicker] = useState(false);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [ticket, setTicket] = useState<Ticket | null>(savedTicket);
  const [lastRun, setLastRun] = useState<string | null>(null);
  const [issue, setIssue] = useState("");
  const [setup, setSetup] = useState(false);
  const text = useRef<HTMLTextAreaElement>(null);
  const more = useRef<HTMLDivElement>(null);
  const priorProject = useRef(snapshot?.project.id);
  const library = useMemo(() => noteLibrary(snapshot), [snapshot]);
  const sources = library.filter(item => selected.includes(item.id));
  const image = snapshot?.project.generated_images?.find(item => item.run_id === lastRun);
  const active = ticket?.project === snapshot?.project.id ? ticket : null;
  const disabled = locked || !!progress || !!active;
  const ready = !!(instruction.trim() || sources.length || paths.length || files.length);

  useEffect(() => {
    const field = text.current;
    if (!field) return;
    field.style.height = "auto";
    field.style.height = field.scrollHeight + "px";
  }, [instruction]);
  useEffect(() => {
    if (priorProject.current && priorProject.current !== snapshot?.project.id) {
      setSelected([]); setIssue(""); setInstruction(""); setPaths([]); setFiles([]); setLastRun(null);
    }
    priorProject.current = snapshot?.project.id;
  }, [snapshot?.project.id]);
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
    void run("选择资料", async () => {
      if (client.runtime === "browser" || client.runtime === "local-http") {
        const chosen = await chooseFiles(sourceAccept, true);
        if (chosen.some(file => file.size > 32 * 1024 * 1024)) throw new Error("每个资料文件不得超过 32 MiB。");
        setFiles(previous => [...previous, ...chosen.filter(file => !previous.some(other => file.name === other.name && file.size === other.size && file.lastModified === other.lastModified))]);
        return;
      }
      const chosen = await client.call("choose_sources", undefined);
      if (chosen.length) setPaths(previous => [...new Set([...previous, ...chosen])]);
    });
  }
  function pending(value: Ticket | null) {
    setTicket(value);
    try {
      if (value) sessionStorage.setItem(pendingKey, JSON.stringify(value));
      else sessionStorage.removeItem(pendingKey);
    } catch { /* Keep the in-memory ticket while storage is unavailable. */ }
  }
  function submit() {
    if (locked || progress || (!active && !ready)) return;
    if (!active && selected.length !== sources.length) {
      setIssue("资料库已更新，请重新选择本次资料。"); setPicker(true); return;
    }
    setMenu(false);
    void run("生成图片", async () => {
      setIssue(""); setSetup(false);
      let connecting = false;
      const hooks = {
        progress: (value: Progress) => { setProgress(value); connecting = !!value.connecting; },
        pending, checkpoint: onSnapshot,
      };
      try {
        const result = active ? await recoverNote(client, active, hooks) :
          await generateNote(client, snapshot, { instruction, sources, paths, files, styleId, custom }, hooks);
        onSnapshot(result.snapshot);
        setLastRun(result.run); setPaths([]); setFiles([]); setSelected([]); setInstruction("");
      } catch (e) {
        setIssue(errorMessage(e));
        if (connecting && !active) setSetup(true);
      } finally { setProgress(null); }
    });
  }
  async function connect() {
    try {
      if (client.runtime === "browser") await pairAutomation();
      else if (client.runtime === "local-http") window.open("/pair.html", "_blank", "noopener,noreferrer");
      else await client.call("open_automation_setup", undefined);
      setIssue(""); setSetup(false);
    } catch (e) { setIssue(errorMessage(e)); }
  }
  function addLibrary() { setMenu(false); setPicker(true); }
  return <section className={`note-home${image ? " has-result" : ""}`} aria-labelledby="home-heading">
    {image ? <div className="note-result">
      <div className="note-result-head"><h1 id="home-heading">{snapshot?.project.tasks.find(task => task.id === image.task_id)?.title}</h1>
        <button type="button" disabled={locked} onClick={() => { setLastRun(null); text.current?.focus(); }}><Plus size={16}/>新笔记</button></div>
      <NoteImage client={client} image={image} />
    </div> : <h1 id="home-heading">今天想画什么笔记？</h1>}
    <form className="note-composer" onSubmit={e => { e.preventDefault(); submit(); }}>
      {(paths.length > 0 || sources.length > 0 || files.length > 0) && <div className="note-attachments" aria-label="本次资料">
        {files.map((file,index) => <span key={file.name+index} className="note-file"><FileText size={18}/><span>{file.name}</span>
          <button type="button" aria-label={"移除 " + file.name} disabled={disabled} onClick={() => setFiles(previous => previous.filter(item => item !== file))}><X size={14}/></button></span>)}
        {paths.map(path => <span key={path} className="note-file"><FileText size={18}/><span>{filename(path)}</span>
          <button type="button" aria-label={"移除 " + filename(path)} disabled={disabled} onClick={() => setPaths(current => current.filter(item => item !== path))}><X size={14}/></button></span>)}
        {sources.map(source => <span key={source.id} className="note-file"><BookOpen size={18}/>
          <button type="button" title={source.taskTitle} disabled={disabled} onClick={addLibrary}>{source.name}</button>
          <button type="button" aria-label={"移除 " + source.name} disabled={disabled} onClick={() => setSelected(ids => ids.filter(id => id !== source.id))}><X size={14}/></button></span>)}
      </div>}
      <textarea id="note-text" ref={text} rows={1} aria-label="笔记内容" autoComplete="off" placeholder={ready ? "补充重点或排版要求（可选）" : "输入主题、粘贴内容，或添加资料…"} value={instruction}
        disabled={disabled} onChange={e => setInstruction(e.target.value)}
        onKeyDown={e => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) { e.preventDefault(); submit(); } }}/>
      <div className="note-actions">
        <div className="note-more" ref={more} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node)) setMenu(false); }}>
          <button type="button" className="note-plus" disabled={disabled} aria-label="添加资料" aria-expanded={menu} title="添加资料" onClick={() => setMenu(value => !value)}><Plus size={21}/></button>
          {menu && <div className="note-add-list">
            <button type="button" onClick={attach}><Paperclip size={17}/>添加本地文件</button>
            <button type="button" onClick={addLibrary}><Library size={17}/>从资料库选择</button>
          </div>}
        </div>
        <NoteStyleMenu styleId={styleId} custom={custom} disabled={disabled} onChange={(id, extra) => { setStyleId(id); setCustom(extra); localStorage.setItem(styleKey, id); }}/>
        <span className="note-spacer"/>
        {progress ? <button className="note-send" title="停止生成" aria-label="停止生成" type="button" disabled={!progress.stop}
          onClick={() => { void progress.stop?.().catch(e => setIssue(errorMessage(e))); }}><Square size={14} fill="currentColor"/></button>
          : <button className="note-send" title={active ? "继续查看进度" : "用 ChatGPT 图像生成 (Ctrl + Enter)"} aria-label={active ? "继续查看进度" : "生成图片"} type="submit"
            disabled={locked || (!active && !ready)}>{active ? <RotateCw size={19}/> : <ArrowUp size={23} strokeWidth={2.1}/>}</button>}
      </div>
    </form>
    {progress && <div className="note-progress" role="status"><LoaderCircle size={16}/>{progress.message}…</div>}
    {issue && <div className="note-error" role="alert"><span>{issue}</span>
      {setup && <button type="button" disabled={locked} onClick={() => { void connect(); }}>连接生图服务</button>}
      {!setup && snapshot?.selected_task_id && <button type="button" disabled={locked} onClick={onTask}>查看任务</button>}</div>}
    {active && !progress && <div className="note-recovery"><ImagePlus size={16}/>上次生成尚未确认
      <button type="button" disabled={locked} onClick={submit}>继续查看</button>
      <button type="button" disabled={locked} onClick={() => { pending(null); setIssue(""); }}>稍后在任务中查看</button></div>}
    {picker && <LibraryPicker items={library} selected={selected} onClose={() => setPicker(false)}
      onApply={ids => { setSelected(ids); setPicker(false); setIssue(""); }} />}
  </section>;
}
