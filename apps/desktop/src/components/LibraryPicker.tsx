import { useEffect, useMemo, useRef, useState } from "react";
import { BookOpen, Check, ChevronDown, Paperclip, Search, X } from "lucide-react";
import { noteTextLimit, selectedText, type LibraryItem } from "../lib/note-library";
import "../styles/library-picker.css";
import "../styles/library-groups.css";

function taskIdOf(item: LibraryItem) {
  const parts = item.id.split(":");
  return parts.length > 2 ? parts.slice(0, -2).join(":") : item.taskTitle.trim() || item.id;
}

type LibraryGroup = { id: string; title: string; items: LibraryItem[] };

interface Props {
  items: LibraryItem[];
  selected: string[];
  onApply: (ids: string[]) => void;
  onClose: () => void;
  onAttach: () => void;
}
export function LibraryPicker({ items, selected, onApply, onClose, onAttach }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [chosen, setChosen] = useState(() => new Set(selected.filter(id => items.some(item => item.id === id))));
  const [query, setQuery] = useState("");
  const [detail, setDetail] = useState("");
  const [selectedOnly, setSelectedOnly] = useState(false);
  const size = useMemo(() => {
    const text = selectedText(items.filter(item => chosen.has(item.id)));
    return new TextEncoder().encode(text).length;
  }, [items, chosen]);
  const tooLarge = size > noteTextLimit;
  const term = query.trim().toLocaleLowerCase();
  const shown = items.filter(item => (!selectedOnly || chosen.has(item.id)) &&
    (!term || [item.name, item.taskTitle, item.text].some(field => field.toLocaleLowerCase().includes(term))));
  const groups = useMemo(() => {
    const grouped = new Map<string, LibraryGroup>();
    for (const item of items) {
      const id = taskIdOf(item);
      const group: LibraryGroup = grouped.get(id) ?? { id, title: item.taskTitle.trim() || id, items: [] };
      group.items.push(item);
      grouped.set(id, group);
    }
    return [...grouped.values()];
  }, [items]);
  const matchingIds = new Set(shown.map(item => item.id));
  const all = shown.length > 0 && shown.every(item => chosen.has(item.id));
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    search.current?.focus();
    return () => element.close();
  }, []);
  function toggle(list: LibraryItem[], add: boolean) {
    const next = new Set(chosen);
    for (const item of list) { if (add) next.add(item.id); else next.delete(item.id); }
    setChosen(next);
    if (next.size === 0) setSelectedOnly(false);
  }
  return <dialog ref={dialog} className="note-library" aria-labelledby="note-library-heading"
    onCancel={event => { event.preventDefault(); onClose(); }} onClick={event => {
      if (event.target === event.currentTarget) onClose();
    }}>
    <div className="note-library-box">
      <header><h2 id="note-library-heading">从资料库选择</h2>
        <button type="button" aria-label="关闭资料库" onClick={onClose}><X size={19}/></button>
      </header>
      {items.length > 0 && <>
        <div className="note-library-search"><Search size={17}/><input ref={search} value={query} onChange={event => setQuery(event.target.value)}
          aria-label="搜索资料" placeholder="搜索资料、任务或正文"/>
          {query && <button type="button" aria-label="清空搜索" onClick={() => { setQuery(""); search.current?.focus(); }}><X size={15}/></button>}
        </div>
        <div className="note-library-count">
          <span role="status">{term ? "找到" : "当前项目"} {shown.length} 份</span>
          <button type="button" disabled={!chosen.size} aria-pressed={selectedOnly}
            onClick={() => setSelectedOnly(!selectedOnly)}>只看已选</button>
          <button type="button" disabled={!shown.length} onClick={() => toggle(shown, !all)}>{all ? term ? "取消全选搜索结果" : "取消全选" : term ? "全选搜索结果" : "选择整个资料库"}</button>
        </div>
      </>}
      <div className="note-library-scroll">
        {groups.map(group => {
          const visible = group.items.filter(item => matchingIds.has(item.id));
          if (!visible.length) return null;
          const selectedCount = group.items.filter(item => chosen.has(item.id)).length;
          const allVisible = visible.every(item => chosen.has(item.id));
          return <div className="note-library-group" key={group.id}>
            <div className="note-library-group-head">
              <h3 className="note-library-group-title" title={group.title}>{group.title}</h3>
              <span className="note-library-group-count">已选 {selectedCount}/{group.items.length}</span>
              <button type="button" className="note-library-group-toggle" onClick={() => toggle(visible, !allVisible)}>
                {allVisible ? "取消本组" : "选本组"}
              </button>
            </div>
            {visible.map(item => <div className="note-library-entry" data-chosen={chosen.has(item.id)} key={item.id}>
              <div className="note-library-row">
                <button type="button" role="checkbox" aria-checked={chosen.has(item.id)} aria-label={item.name} onClick={() => toggle([item], !chosen.has(item.id))}>
                  <span className="note-library-tick">{chosen.has(item.id) && <Check size={14}/>}</span>
                  <span className="note-library-title"><strong>{item.name}</strong><small>{item.kind.toUpperCase()}</small></span>
                </button>
                <button type="button" aria-label={"预览 " + item.name} aria-expanded={detail === item.id}
                  onClick={() => setDetail(detail === item.id ? "" : item.id)}><ChevronDown size={17}/></button>
              </div>
              {detail === item.id && <p>{item.text}</p>}
            </div>)}
          </div>;
        })}
        {!shown.length && <div className="note-library-empty"><BookOpen size={28}/>
          <strong>{items.length ? "没有匹配的资料" : "资料库还是空的"}</strong>
          <span>{items.length ? "试试其他关键词" : "用本地文件生成笔记后，就可以在这里复用资料。"}</span>
          {!items.length && <button type="button" onClick={onAttach}><Paperclip size={15}/>添加本地文件</button>}
        </div>}
      </div>
      {tooLarge && <p className="note-library-limit" role="alert">已选正文超过 128 KiB，请减少本次选择。</p>}
      <footer><span aria-live="polite">已选 {chosen.size} 份{chosen.size > 0 && <small>{(size / 1024).toFixed(1)} / 128 KiB</small>}</span>
        <button type="button" onClick={onClose}>取消</button>
        <button type="button" disabled={tooLarge || (chosen.size === 0 && selected.length === 0)} onClick={() => onApply(items.filter(item => chosen.has(item.id)).map(item => item.id))}>{chosen.size ? "添加资料" : "清空选择"}</button>
      </footer>
    </div>
  </dialog>;
}
