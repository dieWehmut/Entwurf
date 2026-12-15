import { useEffect, useRef, useState } from "react";
import { Check, Copy, ExternalLink, ImagePlus, X } from "lucide-react";
import { errorMessage, type WorkspaceClient } from "../lib/workspace";
import { checkOriginal } from "../lib/web-original";
import type { StudyPage } from "./useStudyEdition";
import "../styles/web-original.css";

interface Props {
  page: StudyPage;
  client: WorkspaceClient;
  locked: boolean;
  onImport: (page: StudyPage, file: File) => Promise<void>;
}

export function WebOriginalStep({ page, client, locked, onImport }: Props) {
  const [selected, setSelected] = useState<{ file: File; url: string } | null>(null);
  const [dimensions, setDimensions] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const picker = useRef<HTMLInputElement>(null);
  const preview = useRef<HTMLDetailsElement>(null);
  const prompt = useRef<HTMLTextAreaElement>(null);
  const attempt = useRef(0);
  useEffect(() => () => { attempt.current++; }, []);
  useEffect(() => () => { if (selected) URL.revokeObjectURL(selected.url); }, [selected]);

  async function select(file?: File) {
    const ticket = ++attempt.current;
    setSelected(null); setDimensions(""); setError(""); setMessage("");
    if (!file) return;
    try {
      const type = await checkOriginal(file);
      if (attempt.current === ticket) {
        setSelected({ file, url: URL.createObjectURL(file.slice(0, file.size, type)) });
      }
    } catch (cause) { if (attempt.current === ticket) setError(errorMessage(cause)); }
  }

  async function copy() {
    setError("");
    try {
      await navigator.clipboard.writeText(page.prompt);
      setMessage("已复制，请粘贴到 ChatGPT 的图像输入框。");
    } catch {
      if (preview.current) preview.current.open = true;
      prompt.current?.focus(); prompt.current?.select();
      setMessage("请手动复制已选中的要求，再粘贴到 ChatGPT。");
    }
  }
  async function open() {
    setError("");
    try { await client.call("open_chatgpt_images", undefined); }
    catch (cause) { setError(errorMessage(cause)); }
  }

  if (!page.prompt.trim()) {
    return <p role="alert" className="web-step">存储空间不足，未能恢复本页要求。请下载已有原图，再用剩余资料新建笔记。</p>;
  }
  return <section className="web-step" aria-label="从网页逐页导入">
    <details ref={preview}>
      <summary>查看本页出图要求</summary>
      <textarea ref={prompt} rows={5} aria-label="本页出图要求" readOnly value={page.prompt}/>
    </details>
    <div className="web-step-actions">
      <button type="button" disabled={locked} onClick={() => { void copy(); }}><Copy size={15}/>复制要求</button>
      <button type="button" disabled={locked} onClick={() => { void open(); }}>打开 ChatGPT 图像<ExternalLink size={14}/></button>
      <button type="button" disabled={locked} onClick={() => picker.current?.click()}>
        <ImagePlus size={16}/>{selected ? "重新选择" : "选择下载的原图"}
      </button>
      <input ref={picker} hidden type="file" accept="image/png,image/jpeg,image/webp" aria-label="选择本页原图"
        disabled={locked} onChange={e => {
          const file = e.currentTarget.files?.[0];
          e.currentTarget.value = "";
          if (file) void select(file);
        }}/>
    </div>
    {message && <p role="status">{message}</p>}
    {selected && <div className="web-step-preview">
      <img key={selected.url} src={selected.url} alt="待核对的本页原图"
        onLoad={e => {
          const { naturalWidth: width, naturalHeight: height } = e.currentTarget;
          if (!width || !height || width * height > 24_000_000) {
            setError("图片尺寸无效或超过 2400 万像素，请换一张原图。"); setDimensions("");
          } else setDimensions(width + " × " + height);
        }} onError={() => { setDimensions(""); setError("无法显示这张图片，请重新选择网页下载的原图。"); }}/>
      <div>
        <strong title={selected.file.name}>{selected.file.name}</strong>
        <small>{dimensions}</small>
        <p>请核对这是本页从 ChatGPT 图像下载的原图。Entwurf 校验文件，来源由你确认。</p>
      </div>
      <button type="button" className="web-remove" disabled={locked} aria-label="移除待保存的原图" onClick={() => { void select(); }}><X size={15}/></button>
      <button type="button" className="web-retain" disabled={locked || !dimensions}
        onClick={() => { void onImport(page, selected.file); }}><Check size={16}/>确认并保存本页</button>
    </div>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
