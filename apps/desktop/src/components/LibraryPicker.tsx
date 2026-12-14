import { useEffect, useRef, useState } from "react";
import { BookOpen, Check, ChevronDown, Search, X } from "lucide-react";
import type { LibraryItem } from "../lib/note-library";
import "../styles/library-picker.css";

interface Props {
  items: LibraryItem[];
  selected: string[];
  onApply: (ids: string[]) => void;
  onClose: () => void;
}
export function LibraryPicker({ items, selected, onApply, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [chosen, setChosen] = useState(() => new Set(selected.filter(id => items.some(item => item.id === id))));
  const [query, setQuery] = useState("");
  const [detail, setDetail] = useState("");
  const term = query.trim().toLocaleLowerCase();
  const shown = term ? items.filter(item => [item.name, item.taskTitle, item.text].some(field => field.toLocaleLowerCase().includes(term))) : items;
  const all = shown.length > 0 && shown.every(item => chosen.has(item.id));
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    element.querySelector("input")?.focus();
    return () => element.close();
  }, []);
  function toggle(list: LibraryItem[], add: boolean) {
    const next = new Set(chosen);
    for (const item of list) { if (add) next.add(item.id); else next.delete(item.id); }
    setChosen(next);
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
        <div className="note-library-search"><Search size={17}/><input value={query} onChange={event => setQuery(event.target.value)}
          aria-label="搜索资料" placeholder="搜索资料、任务或正文"/></div>
        <div className="note-library-count"><span>当前项目 · {shown.length} 份资料</span>
          <button type="button" disabled={!shown.length} onClick={() => toggle(shown, !all)}>{all ? "取消全选" : term ? "全选搜索结果" : "选择整个资料库"}</button>
        </div>
      </>}
      <div className="note-library-scroll">
        {shown.map(item => <div className="note-library-entry" key={item.id}>
          <div className="note-library-row">
            <button type="button" role="checkbox" aria-checked={chosen.has(item.id)} aria-label={item.name} onClick={() => toggle([item], !chosen.has(item.id))}>
              <span className="note-library-tick">{chosen.has(item.id) && <Check size={14}/>}</span>
              <span className="note-library-title"><strong>{item.name}</strong><small>{item.taskTitle}</small></span>
            </button>
            <button type="button" aria-label={"预览 " + item.name} aria-expanded={detail === item.id}
              onClick={() => setDetail(detail === item.id ? "" : item.id)}><ChevronDown size={17}/></button>
          </div>
          {detail === item.id && <p>{item.text}</p>}
        </div>)}
        {!shown.length && <div className="note-library-empty"><BookOpen size={28}/>
          <strong>{items.length ? "没有匹配的资料" : "资料库还是空的"}</strong>
          <span>{items.length ? "试试其他关键词" : "用「＋」添加本地文件，生成笔记后就可以在这里复用。"}</span>
        </div>}
      </div>
      <footer><span>已选 {chosen.size} 份</span>
        <button type="button" onClick={onClose}>取消</button>
        <button type="button" disabled={chosen.size === 0 && selected.length === 0} onClick={() => onApply([...chosen])}>{chosen.size ? "添加资料" : "清空选择"}</button>
      </footer>
    </div>
  </dialog>;
}
