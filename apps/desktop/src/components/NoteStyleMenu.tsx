import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, GalleryHorizontal, Map, Network, NotebookPen, Presentation, Shapes, ChartNoAxesCombined } from "lucide-react";
import { noteStyles } from "../lib/note-styles";
import "../styles/note-style-menu.css";

const icons: Record<string, typeof Shapes> = {
  "concept-diagram": Shapes, "handwritten-notes": NotebookPen, "classroom-board": Presentation,
  "mind-map": Network, "infographic-notes": ChartNoAxesCombined, "comic-storyboard": GalleryHorizontal,
};
interface Props {
  styleId: string;
  custom: string;
  disabled: boolean;
  onChange: (id: string, custom: string) => void;
}
export function NoteStyleMenu({ styleId, custom, disabled, onChange }: Props) {
  const [visible, setVisible] = useState(false);
  const [height, setHeight] = useState(360);
  const [down, setDown] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const active = noteStyles.find(item => item.id === styleId) ?? noteStyles[0];
  const Icon = icons[active.id] ?? Map;
  function close() { setVisible(false); trigger.current?.focus(); }
  useEffect(() => {
    if (!visible || disabled) { setVisible(false); return; }
    const place = () => {
      const box = trigger.current!.getBoundingClientRect();
      const above = box.top - 52;
      const below = innerHeight - box.bottom - 18;
      const openDown = above < 352 && below > above;
      setDown(openDown); setHeight(Math.max(148, openDown ? below : above));
    };
    const click = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setVisible(false); };
    place();
    root.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus({ preventScroll: true });
    window.addEventListener("pointerdown", click);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("pointerdown", click);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [visible, disabled]);
  return <div className="note-style" ref={root} onBlur={e => {
    if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) setVisible(false);
  }} onKeyDown={event => {
    if (event.key === "Escape") { event.preventDefault(); close(); return; }
    if (event.target instanceof HTMLInputElement || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    if (!visible) { setVisible(true); return; }
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    buttons[(index + (event.key === "ArrowUp" ? -1 : 1) + buttons.length) % buttons.length]?.focus();
  }}>
    <button ref={trigger} type="button" className="note-style-button" aria-expanded={visible} disabled={disabled}
      aria-label={"笔记风格，" + active.label} title="笔记风格" onClick={() => setVisible(!visible)}>
      <Icon size={17}/>{active.label}{custom.trim() && <span className="note-custom-dot"/>}<ChevronDown size={14}/>
    </button>
    {visible && <div className={"note-style-pop" + (down ? " below" : "")} style={{ maxHeight: height }}>
      <div className="note-style-label">笔记风格</div>
      <div role="radiogroup" aria-label="笔记风格">
        {noteStyles.map(item => {
          const Glyph = icons[item.id] ?? Map;
          return <button key={item.id} type="button" role="radio" aria-checked={item.id === active.id}
            title={item.description} onClick={() => { onChange(item.id, custom); close(); }}>
            <Glyph size={17}/>{item.label}{item.id === active.id && <Check className="note-style-check" size={16}/>}
          </button>;
        })}
      </div>
      <label className="note-extra"><span>补充风格要求</span>
        <input value={custom} placeholder="例如，蓝黑钢笔、横版" maxLength={400}
          onChange={e => onChange(active.id, e.target.value)} onKeyDown={e => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); close(); }
          }}/>
      </label>
    </div>}
  </div>;
}
