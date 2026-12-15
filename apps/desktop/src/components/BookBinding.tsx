import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowUp, BookOpen, Check, Eye, X } from "lucide-react";
import type { WorkspaceClient, WorkspaceSnapshot } from "../lib/workspace";
import { bookNotice, bookPages, shiftPage, toggleBookPages, type BookPage } from "../lib/book-binding";
import { manualImagePrefix } from "../lib/web-original";
import { NoteImage } from "./NoteImage";
import { StudyPdfButton } from "./StudyPdfButton";
import "../styles/book-binding.css";

interface Props {
  client: WorkspaceClient;
  snapshot: WorkspaceSnapshot;
  onClose: () => void;
}

function savedDate(value: string) {
  const time = new Date(value);
  return Number.isFinite(time.getTime()) ? time.toLocaleString("zh-CN", {
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }) : "";
}

export function BookBinding({ client, snapshot, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const catalog = useMemo(() => bookPages(snapshot.project), [snapshot.project]);
  const [selected, setSelected] = useState(() => catalog.filter(p => p.current &&
    p.image.task_id === snapshot.selected_task_id).map(p => p.image.id));
  const [names, setNames] = useState(() => new Map<string, string>());
  const [title, setTitle] = useState(snapshot.project.name);
  const [sort, setSort] = useState(false);
  const [query, setQuery] = useState("");
  const [numberPages, setNumberPages] = useState(true);
  const [previous, setPrevious] = useState(false);
  const [peek, setPeek] = useState("");
  const [busy, setBusy] = useState(false);
  const byId = useMemo(() => new Map(catalog.map(p => [p.image.id, p])), [catalog]);
  const entries = selected.flatMap(id => {
    const page = byId.get(id);
    return page ? [{ ...page, title: names.get(id)?.trim() || page.title }] : [];
  });
  const size = entries.reduce((sum, page) => sum + page.image.byte_len, 0);
  const missing = entries.length !== selected.length;
  const notice = missing ? "项目内容已变动，请重新打开组册窗口。" : bookNotice(entries);
  const shown = catalog.filter(p => (p.current || previous) && p.groupTitle.toLowerCase().includes(query.trim().toLowerCase()));
  const groups = new Map<string, BookPage[]>();
  for (const page of shown) {
    if (!groups.has(page.group)) groups.set(page.group, []);
    groups.get(page.group)!.push(page);
  }
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  useEffect(() => { if (list.current) list.current.scrollTop = 0; setPeek(""); }, [sort, query, previous]);
  function choose(group: BookPage[]) {
    setSelected(current => toggleBookPages(current, group));
  }
  function showPrevious(value: boolean) {
    if (!value) setSelected(items => items.filter(id => byId.get(id)?.current));
    setPrevious(value);
  }
  function preview(page: BookPage) {
    const { image, title } = page;
    return <button type="button" className="binding-icon" aria-expanded={peek === image.id}
      aria-label={"预览 " + title} title="查看原图" onClick={() => setPeek(peek === image.id ? "" : image.id)}><Eye size={16}/></button>;
  }
  function original(page: BookPage) {
    return peek === page.image.id && <div className="binding-image">
      <NoteImage key={page.image.id} client={client} image={page.image}/>
    </div>;
  }
  const hasHistory = catalog.some(p => !p.current);
  const historic = entries.filter(p => !p.current).length;
  return <dialog className="binding" aria-labelledby="binding-title" ref={dialog}
    onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
    <div className="binding-shell">
      <header>
        <h2 id="binding-title"><BookOpen size={20}/>合并成册</h2>
        <button type="button" className="binding-icon" disabled={busy} aria-label="关闭组册窗口" onClick={onClose}><X size={19}/></button>
      </header>
      <div className="binding-meta">
        <div role="group" aria-label="编辑步骤">
          <button type="button" disabled={busy} aria-pressed={!sort} onClick={() => setSort(false)}>选择原图</button>
          <button type="button" disabled={busy || !entries.length || missing} aria-pressed={sort}
            onClick={() => setSort(true)}>排序与书签</button>
        </div>
        {sort ? <input aria-label="PDF 名称" value={title} placeholder="PDF 名称" disabled={busy}
          maxLength={128} onChange={e => setTitle(e.target.value)}/> :
          <input type="search" aria-label="搜索出图任务" placeholder="搜索任务" value={query}
            onChange={e => setQuery(e.target.value)}/>}
      </div>
      <div className="binding-options">
        {sort ? <><span>书签只用于本次 PDF。</span>
          <label><input type="checkbox" disabled={busy} checked={numberPages}
            onChange={e => setNumberPages(e.currentTarget.checked)}/>连续页码</label></> :
          <><button type="button" disabled={!shown.length} onClick={() => choose(shown)}>
            {shown.length > 0 && shown.every(p => selected.includes(p.image.id)) ? "取消全选" : shown.some(p => !p.current) ? "全选（含旧版）" : "全选当前列表"}</button>
            {hasHistory && <label><input type="checkbox" checked={previous}
              onChange={e => showPrevious(e.target.checked)}/>显示旧版本</label>}</>}
      </div>
      <div ref={list} className="binding-list">
        {sort ? entries.map((page, i) => {
          const id = page.image.id;
          return <div key={id}>
            <div className="binding-row binding-sort">
              <span>{i + 1}</span>
              <label><input maxLength={100} aria-label={"第 " + (i + 1) + " 页书签"} placeholder={page.title}
                value={names.get(id) ?? page.title} disabled={busy} onChange={e => setNames(new Map(names).set(id, e.target.value))}/>
                <small>{page.groupTitle} · {savedDate(page.savedAt)}{!page.current && " · 旧版本"}</small>
              </label>
              <div className="binding-tools">
                {preview(page)}
                <button type="button" className="binding-icon" disabled={busy || !i} aria-label={"上移第 " + (i + 1) + " 页"}
                  onClick={() => setSelected(shiftPage(selected, i, -1))}><ArrowUp size={16}/></button>
                <button type="button" className="binding-icon" disabled={busy || i === entries.length - 1}
                  aria-label={"下移第 " + (i + 1) + " 页"} onClick={() => setSelected(shiftPage(selected, i, 1))}><ArrowDown size={16}/></button>
                <button type="button" className="binding-icon" disabled={busy} aria-label={"移除第 " + (i + 1) + " 页"}
                  onClick={() => { choose([page]); if (entries.length === 1) setSort(false); }}><X size={15}/></button>
              </div>
            </div>
            {original(page)}
          </div>;
        }) : <>
          {!shown.length && <p>没有匹配的原图</p>}
          {[...groups.values()].map(group => {
            const first = group[0];
            const count = group.filter(p => selected.includes(p.image.id)).length;
            return <section key={first.group} aria-label={first.groupTitle}>
              {group.length > 1 && <button className="binding-group" type="button" aria-pressed={count === group.length ? true : count ? "mixed" : false}
                onClick={() => choose(group)}>
                <strong>{first.groupTitle}{!first.current && " · 旧版本 " + savedDate(first.savedAt)}</strong>
                <span>{count === group.length ? "取消整组" : "选择整组"} {count}/{group.length}</span>
              </button>}
              {group.map(page => {
                const { image, title } = page;
                const checked = selected.includes(image.id);
                return <div key={image.id}>
                  <div className="binding-row">
                    <button type="button" className="binding-select" role="checkbox" aria-checked={checked}
                      aria-label={page.current ? title : title + " · 旧版本"} onClick={() => choose([page])}>
                      <i>{checked && <Check size={15}/>}</i>
                      <span>{title}<small>{!page.current && "旧版本 · "}{savedDate(page.savedAt)} · {image.width} × {image.height}
                        {image.run_id.startsWith(manualImagePrefix) && " · 手动导入"}</small></span>
                    </button>
                    {preview(page)}
                  </div>
                  {original(page)}
                </div>;
              })}
            </section>;
          })}
        </>}
      </div>
      {notice && <p role="alert">{notice}</p>}
      <footer>
        <span role="status">已选 {entries.length} 页{historic > 0 && "（含 " + historic + " 页旧版）"} · {(size / 1024 / 1024).toFixed(1)} MiB</span>
        {sort ? <StudyPdfButton key={JSON.stringify([title, numberPages, entries.map(p => [p.image.id, p.title])])} client={client} title={title.trim() || snapshot.project.name} pages={entries}
          disabled={!!notice} numberPages={numberPages} onBusy={setBusy} label="导出 PDF"/> :
          <button className="binding-next" type="button" disabled={!entries.length || !!notice} onClick={() => setSort(true)}>下一步</button>}
      </footer>
    </div>
  </dialog>;
}
