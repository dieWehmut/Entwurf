import { useState } from "react";
import { FolderPlus, Search, SquarePen } from "lucide-react";
import { Icons } from "./Icons";
import type { WorkspaceSnapshot } from "../lib/workspace";

export function TaskSidebar({ snapshot, locked, onSelect, onCreate, onNote, onOpenProject, onNewProject, onClose }: {
  snapshot: WorkspaceSnapshot | null; locked: boolean; onSelect: (id: string) => void;
  onNote: () => void; onCreate: () => void; onOpenProject: () => void; onNewProject: () => void; onClose: () => void;
}) {
  const [filter, setFilter] = useState("");
  const [expand, setExpand] = useState(false);
  const groups = new Map<string, NonNullable<WorkspaceSnapshot['project']>['tasks']>();
  const recent = [...(snapshot?.project.tasks ?? [])].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  const term = filter.trim().toLocaleLowerCase();
  const shown = term ? recent.filter(item => (item.title + " " + (item.chapter ?? "")).toLocaleLowerCase().includes(term)) : expand ? recent : recent.slice(0, 8);
  for (const task of shown) {
    const chapter = task.chapter || "最近";
    if (!groups.has(chapter)) groups.set(chapter, []);
    groups.get(chapter)!.push(task);
  }
  return <aside className="task-sidebar" aria-label="任务侧栏">
    <div className="task-sidebar-heading"><strong title={snapshot?.project.name}>{snapshot?.project.name ?? "工作区"}</strong><button className="icon-button task-sidebar-close" onClick={onClose} aria-label="关闭任务侧栏"><Icons.x size={16} /></button></div>
    <button className="task-sidebar-action" disabled={locked} onClick={onNote}><SquarePen size={17}/>新笔记</button>
    {snapshot && <button className="task-sidebar-action" disabled={locked} onClick={onCreate}><Icons.plus size={17} />新建任务</button>}
    {!snapshot && <button className="task-sidebar-action" disabled={locked} onClick={onNewProject}><FolderPlus size={17} />创建项目</button>}
    <button className="task-sidebar-action muted" disabled={locked} onClick={onOpenProject}><Icons.folder size={17} />切换项目</button>
    {recent.length > 8 && <label className="note-history-search"><Search size={15}/><input type="search" placeholder="搜索笔记" aria-label="搜索笔记" value={filter} onChange={e => setFilter(e.target.value)}/></label>}
    <div className="task-sidebar-list">{[...groups].map(([chapter, tasks]) => <section key={chapter} aria-label={chapter}><h2>{chapter}</h2>{tasks.map(task => <button key={task.id} disabled={locked} className={`task-sidebar-item ${snapshot?.selected_task_id === task.id ? "is-active" : ""}`} aria-label={`切换到任务 ${task.title}`} aria-current={snapshot?.selected_task_id === task.id ? "true" : undefined} title={task.title} onClick={() => onSelect(task.id)}><Icons.file size={16} /><span>{task.title}</span></button>)}</section>)}</div>
    {!term && recent.length > 8 && <button className="task-sidebar-action muted" onClick={() => setExpand(!expand)}>{expand ? "收起" : "查看全部 " + recent.length + " 条"}</button>}
    {term && !shown.length && <p className="task-sidebar-empty">没有匹配的笔记</p>}
    {snapshot && !snapshot.project.tasks.length && <p className="task-sidebar-empty">此项目还没有任务。</p>}
  </aside>;
}
