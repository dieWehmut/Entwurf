import type { GeneratedImage, Project } from "./types";
import { maxBookBytes, maxBookPages } from "./study-edition";

export interface BookPage {
  image: GeneratedImage;
  group: string;
  groupTitle: string;
  title: string;
  savedAt: string;
  current: boolean;
}

// A project can retain several versions of one lesson. Never mix an
// earlier version into a book by default. Grouping uses IDs, not titles.
export function bookPages(project: Project): BookPage[] {
  const tasks = new Map(project.tasks.map(task => [task.id, task]));
  const groups = new Map<string, BookPage[]>();
  for (const image of project.generated_images ?? []) {
    const task = tasks.get(image.task_id);
    if (!task || !task.versions.some(v => v.id === image.base_version_id)) continue;
    const current = image.base_version_id === task.current_version;
    const group = JSON.stringify([image.task_id, image.base_version_id]);
    const pages = groups.get(group) ?? [];
    pages.push({ image, group, current, title: task.title, groupTitle: task.title, savedAt: image.created_at });
    groups.set(group, pages);
  }
  const byTime = (left: BookPage, right: BookPage) => left.savedAt.localeCompare(right.savedAt);
  const ordered = Array.from(groups.values(), g => g.sort(byTime)).sort((a, b) => byTime(a[0], b[0]));
  return ordered.flatMap(group => group.map((page, index) => ({
    ...page, title: page.title + (group.length > 1 ? " · " + (index + 1) : ""),
  })));
}

export function bookNotice(pages: BookPage[]) {
  if (pages.length > maxBookPages) return "单册最多 " + maxBookPages + " 页，请分册导出。";
  if (pages.reduce((sum, page) => sum + page.image.byte_len, 0) > maxBookBytes) {
    return "原图总量超过 160 MiB，请分册导出。";
  }
  return "";
}

export function toggleBookPages(selected: string[], group: BookPage[]) {
  const ids = new Set(group.map(page => page.image.id));
  return group.every(page => selected.includes(page.image.id))
    ? selected.filter(id => !ids.has(id))
    : [...new Set([...selected, ...ids])];
}

export function shiftPage(selected: string[], index: number, offset: -1 | 1) {
  const other = index + offset;
  if (!selected[index] || !selected[other]) return selected;
  const next = [...selected];
  [next[index], next[other]] = [next[other], next[index]];
  return next;
}
