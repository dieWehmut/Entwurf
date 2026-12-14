import type { WorkspaceSnapshot } from "./workspace";

// Only a freshly created, single-task import is eligible. Do not include
// paths, diagnostics, conversation history or other project versions.
export function noteMaterial(snapshot: WorkspaceSnapshot): string {
  const ir = snapshot.current_version?.ir;
  if (!ir || !ir.sources.length || ir.task_id !== snapshot.selected_task_id || ir.project_id !== snapshot.project.id) {
    throw new Error("没有可读的资料，请重新选择文件。");
  }
  const included = new Set(ir.sources.map(source => source.id));
  const populated = new Set<string>();
  const blocks = new Set<string>();
  for (const node of ir.nodes) {
    if (node.origin !== "source" || !node.anchors.length || node.anchors.some(anchor => !included.has(anchor.source_id))) continue;
    const body = node.body.trim();
    const formula = node.latex?.trim() ?? "";
    if (!body && !formula) continue;
    for (const anchor of node.anchors) populated.add(anchor.source_id);
    const title = node.title.trim();
    const block = [title && !body.includes(title) ? title : "", body, formula && !body.includes(formula) ? formula : ""].filter(Boolean);
    blocks.add([...new Set(block)].join("\n"));
  }
  for (const source of ir.sources) {
    const failed = source.notes.some(note => {
      const prefix = "ingestion_diagnostic:";
      if (!note.startsWith(prefix)) return false;
      try { return String(JSON.parse(note.slice(prefix.length)).level).toLowerCase() === "error"; }
      catch { return true; }
    });
    if (failed || !populated.has(source.id)) {
      throw new Error("未能读取完整资料「" + source.original_name + "」。请检查原文或 OCR 设置后重试。");
    }
  }
  return [...blocks].join("\n\n");
}
