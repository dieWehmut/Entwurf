import { useEffect, useRef, useState } from "react";
import { Download, LoaderCircle } from "lucide-react";
import { assembleBook, maxBookBytes, saveStudyPdf } from "../lib/study-edition";
import type { GeneratedImage } from "../lib/types";
import { errorMessage, type WorkspaceClient } from "../lib/workspace";

interface Asset { title: string; image: GeneratedImage }
interface Props {
  client: WorkspaceClient;
  title: string;
  pages: Asset[];
  label?: string;
  disabled?: boolean;
  numberPages?: boolean;
  onBusy?: (busy: boolean) => void;
}

async function readPage(client: WorkspaceClient, { title, image }: Asset) {
  const bytes = new Uint8Array(await client.call("generated_image_bytes", { taskId: image.task_id, imageId: image.id }));
  if (!bytes.length || bytes.length !== image.byte_len) throw new Error("原图大小发生变化，请重新读取。");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  if (Array.from(digest, value => value.toString(16).padStart(2, "0")).join("") !== image.sha256) {
    throw new Error("原图内容校验失败，请在任务页检查图片。");
  }
  return { title, bytes, mimeType: image.mime_type, width: image.width, height: image.height };
}

export function StudyPdfButton({ title, client, pages, label = "下载 PDF", disabled, onBusy, numberPages }: Props) {
  const [saving, setSaving] = useState("");
  const [issue, setIssue] = useState("");
  const [saved, setSaved] = useState("");
  const inFlight = useRef<AbortController | null>(null);
  const [canStop, setCanStop] = useState(false);
  useEffect(() => () => { inFlight.current?.abort(); }, []);
  async function save() {
    if (inFlight.current || disabled || !pages.length) return;
    const controller = new AbortController();
    inFlight.current = controller;
    setCanStop(true);
    onBusy?.(true);
    setIssue(""); setSaved("");
    try {
      if (pages.reduce((sum, page) => sum + page.image.byte_len, 0) > maxBookBytes) {
        throw new Error("图片总量超过 160 MiB，请分册导出。");
      }
      const pdf = await assembleBook(title, pages.length, async i => {
        setSaving(`合并第 ${i + 1} / ${pages.length} 页`);
        try { return await readPage(client, pages[i]); }
        catch (cause) { throw new Error(`第 ${i + 1} 页 · ${errorMessage(cause)}`); }
      }, { numberPages, signal: controller.signal });
      controller.signal.throwIfAborted();
      setCanStop(false);
      if (!pdf.size) throw new Error("PDF 内容为空，请重新导出。");
      setSaving(client.runtime === "native" ? "选择保存位置" : "准备下载");
      const output = await saveStudyPdf(title, pdf);
      if (output) setSaved(client.runtime === "native" ? "PDF 已保存" : "已开始下载");
    } catch (cause) {
      if (controller.signal.aborted) setSaved("已取消导出");
      else setIssue(errorMessage(cause));
    } finally { inFlight.current = null; setSaving(""); setCanStop(false); onBusy?.(false); }
  }
  return <div className="study-pdf">
    <button type="button" className="study-download" disabled={disabled || !!saving || !pages.length} onClick={() => { void save(); }}>
      {saving ? <LoaderCircle size={16}/> : <Download size={16}/>}
      {saving || (issue ? "重新导出 PDF" : label)}
    </button>
    {canStop && <button type="button" className="study-cancel" onClick={() => {
      inFlight.current?.abort(); setCanStop(false); setSaving("正在取消");
    }}>取消导出</button>}
    {saved && <span role="status">{saved}</span>}
    {issue && <span role="alert">{issue}</span>}
  </div>;
}
