import type { StudyFormat } from "./study-edition";

export interface NoteDraftTarget {
  project: string;
  task: string;
}

export interface NoteDraft {
  instruction: string;
  format: StudyFormat;
  custom: string;
  customCount: number | null;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const noteDraftPrefix = "entwurf.note-draft.v1";
export const noteDraftTextLimit = 128 * 1024;
export const noteDraftCustomLimit = 400;
export const noteDraftSizeLimit = 160 * 1024;

const formats: readonly StudyFormat[] = ["note", "mind-map", "handout", "review"];

export function isNoteFormat(value: unknown): value is StudyFormat {
  return typeof value === "string" && (formats as readonly string[]).includes(value);
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function validTarget(target: NoteDraftTarget | null | undefined): target is NoteDraftTarget {
  return !!target && typeof target.project === "string" && !!target.project &&
    typeof target.task === "string" && !!target.task;
}

export function noteDraftKey(target: NoteDraftTarget, format: StudyFormat) {
  return `${noteDraftPrefix}:${JSON.stringify([target.project, target.task, format])}`;
}

interface StoredDraft extends NoteDraft {
  project: string;
  task: string;
  savedAt: number;
}

function parseDraft(raw: string | null, target: NoteDraftTarget, format: StudyFormat): StoredDraft | null {
  if (!raw || raw.length > noteDraftSizeLimit) return null;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return null; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const item = value as Record<string, unknown>;
  if (item.project !== target.project || item.task !== target.task || item.format !== format) return null;
  if (typeof item.instruction !== "string" || item.instruction.length > noteDraftTextLimit) return null;
  if (typeof item.custom !== "string" || item.custom.length > noteDraftCustomLimit) return null;
  const count = item.customCount;
  if (count !== null && (typeof count !== "number" || !Number.isInteger(count) || count < 2 || count > 16)) return null;
  if (typeof item.savedAt !== "number" || !Number.isFinite(item.savedAt)) return null;
  return {
    project: target.project, task: target.task, format,
    instruction: item.instruction, custom: item.custom, customCount: count, savedAt: item.savedAt,
  };
}

function nextStamp(target: NoteDraftTarget, storage: StorageLike) {
  let latest = 0;
  for (const format of formats) {
    try {
      const raw = storage.getItem(noteDraftKey(target, format));
      if (!raw) continue;
      const value: unknown = JSON.parse(raw);
      const savedAt = value && typeof value === "object" ? (value as Record<string, unknown>).savedAt : undefined;
      if (typeof savedAt === "number" && Number.isFinite(savedAt)) latest = Math.max(latest, savedAt);
    } catch { /* Ignore malformed slots when ordering the next save. */ }
  }
  return Math.max(Date.now(), latest + 1);
}

export function readNoteDraft(target: NoteDraftTarget | null | undefined, storage: StorageLike | null = defaultStorage()): NoteDraft | null {
  if (!validTarget(target) || !storage) return null;
  let best: StoredDraft | null = null;
  for (const format of formats) {
    try {
      const parsed = parseDraft(storage.getItem(noteDraftKey(target, format)), target, format);
      if (parsed && (!best || parsed.savedAt > best.savedAt)) best = parsed;
    } catch { /* Unreadable storage is treated as no saved draft. */ }
  }
  return best && { instruction: best.instruction, format: best.format, custom: best.custom, customCount: best.customCount };
}

export function clearNoteDraft(target: NoteDraftTarget | null | undefined, storage: StorageLike | null = defaultStorage()) {
  if (!validTarget(target) || !storage) return;
  for (const format of formats) {
    try { storage.removeItem(noteDraftKey(target, format)); } catch { /* Storage may be unavailable. */ }
  }
}

export function saveNoteDraft(target: NoteDraftTarget | null | undefined, draft: NoteDraft, storage: StorageLike | null = defaultStorage()): boolean {
  if (!validTarget(target) || !storage || !isNoteFormat(draft.format)) return false;
  const instruction = draft.instruction.slice(0, noteDraftTextLimit);
  const custom = draft.custom.slice(0, noteDraftCustomLimit);
  const customCount = typeof draft.customCount === "number" && Number.isInteger(draft.customCount) &&
    draft.customCount >= 2 && draft.customCount <= 16 ? draft.customCount : null;
  if (!instruction && !custom && customCount === null && draft.format === "note") {
    clearNoteDraft(target, storage);
    return true;
  }
  const base = {
    project: target.project, task: target.task, format: draft.format,
    custom, customCount, savedAt: nextStamp(target, storage),
  };
  const encode = (text: string) => JSON.stringify({ ...base, instruction: text });
  let payload = encode(instruction);
  if (payload.length > noteDraftSizeLimit) {
    let low = 0, high = instruction.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (encode(instruction.slice(0, mid)).length <= noteDraftSizeLimit) low = mid; else high = mid - 1;
    }
    payload = encode(instruction.slice(0, low));
    if (payload.length > noteDraftSizeLimit) return false;
  }
  try {
    storage.setItem(noteDraftKey(target, draft.format), payload);
  } catch {
    return false;
  }
  for (const format of formats) {
    if (format === draft.format) continue;
    try { storage.removeItem(noteDraftKey(target, format)); } catch { /* Keep the newest slot even if old slots remain. */ }
  }
  return true;
}
