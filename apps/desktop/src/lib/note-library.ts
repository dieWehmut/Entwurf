import type { WorkspaceSnapshot } from "./workspace";

// A diagnostic stays with its source in the local review. Do not put
// filenames or page notices from other tasks into a generation prompt.
export function emptyPageNotice(notes: readonly string[] = []) {
  const prefix = "ingestion_diagnostic:";
  for (const item of notes) {
    if (!item.startsWith(prefix)) continue;
    try {
      const report = JSON.parse(item.slice(prefix.length));
      if (report?.code === "pdf_page_text_empty" && typeof report.message === "string") return report.message;
    } catch { /* Other diagnostics remain available in the source view. */ }
  }
}

export interface LibraryItem {
  id: string;
  name: string;
  taskTitle: string;
  notice?: string;
  kind: string;
  text: string;
}

export const noteTextLimit = 128 * 1024;

export function selectedText(items: readonly LibraryItem[]): string {
  return items.map(item => item.text.trim()).join("\n\n");
}

export function noteLibrary(snapshot: WorkspaceSnapshot | null): LibraryItem[] {
  if (!snapshot) return [];
  const items = new Map<string, LibraryItem>();
  const tasks = [...snapshot.project.tasks].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  for (const task of tasks) {
    const version = task.versions.find(value => value.id === task.current_version);
    if (!version || version.ir.task_id !== task.id || version.ir.project_id !== snapshot.project.id) continue;
    const paragraphs = new Map<string, Set<string>>();
    for (const node of version.ir.nodes) {
      // A multi-source summary could disclose a file the user did not select.
      const sourceId = node.anchors[0]?.source_id;
      if (!sourceId || node.anchors.some(anchor => anchor.source_id !== sourceId)) continue;
      if (node.origin !== "source" && node.origin !== "user_edit" && !node.verified) continue;
      const lines = [node.title, node.body, node.latex].map(part => part?.trim()).filter(Boolean);
      if (!lines.length) continue;
      const blocks = paragraphs.get(sourceId) ?? new Set<string>();
      blocks.add([...new Set(lines)].join("\n"));
      paragraphs.set(sourceId, blocks);
    }
    for (const file of version.ir.sources) {
      const blocks = paragraphs.get(file.id);
      if (!blocks?.size) continue;
      const hash = file.content_hash || file.id;
      if (items.has(hash)) continue;
      const name = file.original_name === "笔记内容.md" ? task.title : file.original_name.split(/[\\/]/).pop() || task.title;
      items.set(hash, {
        id: task.id + ":" + version.id + ":" + file.id,
        name, taskTitle: task.title, kind: file.kind, notice: emptyPageNotice(file.notes),
        text: [...blocks].join("\n\n"),
      });
    }
  }
  return [...items.values()];
}
