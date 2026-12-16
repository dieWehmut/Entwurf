import { beforeEach, describe, expect, it } from "vitest";
import {
  clearNoteDraft, noteDraftCustomLimit, noteDraftKey, noteDraftSizeLimit, noteDraftTextLimit,
  readNoteDraft, saveNoteDraft, type NoteDraft, type StorageLike,
} from "./note-draft";

const target = { project: "project-1", task: "task-1" };
const otherTask = { project: "project-1", task: "task-2" };
const otherProject = { project: "project-2", task: "task-1" };
const draft: NoteDraft = { instruction: "月相变化", format: "handout", custom: "蓝黑钢笔", customCount: 6 };

beforeEach(() => localStorage.clear());

describe("noteDraft", () => {
  it("saves and restores drafts per project, task and format", () => {
    expect(saveNoteDraft(target, draft)).toBe(true);
    expect(saveNoteDraft(otherTask, { instruction: "其他任务", format: "note", custom: "", customCount: null })).toBe(true);
    expect(saveNoteDraft(otherProject, { instruction: "其他项目", format: "review", custom: "", customCount: 4 })).toBe(true);

    expect(readNoteDraft(target)).toEqual(draft);
    expect(readNoteDraft(otherTask)).toEqual({ instruction: "其他任务", format: "note", custom: "", customCount: null });
    expect(readNoteDraft(otherProject)).toEqual({ instruction: "其他项目", format: "review", custom: "", customCount: 4 });
    expect(localStorage.getItem(noteDraftKey(target, "handout"))).toContain("月相变化");

    expect(saveNoteDraft(target, { instruction: "导图草稿", format: "mind-map", custom: "", customCount: null })).toBe(true);
    expect(readNoteDraft(target)).toEqual({ instruction: "导图草稿", format: "mind-map", custom: "", customCount: null });
    expect(localStorage.getItem(noteDraftKey(target, "handout"))).toBeNull();
    expect(readNoteDraft(null)).toBeNull();
  });

  it("clears only the requested target and treats an empty draft as cleared", () => {
    saveNoteDraft(target, draft);
    saveNoteDraft(otherTask, { instruction: "保留", format: "note", custom: "", customCount: null });

    clearNoteDraft(target);
    expect(readNoteDraft(target)).toBeNull();
    expect(readNoteDraft(otherTask)).toEqual({ instruction: "保留", format: "note", custom: "", customCount: null });
    expect(localStorage.length).toBe(1);

    saveNoteDraft(target, draft);
    expect(saveNoteDraft(target, { instruction: "", format: "note", custom: "", customCount: null })).toBe(true);
    expect(readNoteDraft(target)).toBeNull();
    expect(() => clearNoteDraft(null)).not.toThrow();
  });

  it("ignores malformed, mismatched and oversized stored drafts", () => {
    localStorage.setItem(noteDraftKey(target, "note"), "{broken json");
    localStorage.setItem(noteDraftKey(target, "mind-map"), JSON.stringify({
      project: "project-1", task: "task-1", format: "mind-map", instruction: 42, custom: "", customCount: null, savedAt: 2,
    }));
    localStorage.setItem(noteDraftKey(target, "handout"), JSON.stringify({
      ...draft, project: "project-1", task: "task-2", savedAt: 3,
    }));
    localStorage.setItem(noteDraftKey(target, "review"), JSON.stringify({
      project: "project-1", task: "task-1", format: "review", instruction: "x", custom: "", customCount: null,
      savedAt: "now",
    }));
    expect(readNoteDraft(target)).toBeNull();

    localStorage.setItem(noteDraftKey(target, "note"), "x".repeat(noteDraftSizeLimit + 1));
    expect(readNoteDraft(target)).toBeNull();

    localStorage.setItem(noteDraftKey(target, "review"), JSON.stringify({
      project: "project-1", task: "task-1", format: "review", instruction: "有效草稿", custom: "", customCount: 4, savedAt: 5,
    }));
    expect(readNoteDraft(target)).toEqual({ instruction: "有效草稿", format: "review", custom: "", customCount: 4 });
  });

  it("survives quota, parse and disabled storage errors", () => {
    const failing: StorageLike = {
      getItem() { throw new Error("blocked"); },
      setItem() { throw new Error("blocked"); },
      removeItem() { throw new Error("blocked"); },
    };
    expect(readNoteDraft(target, failing)).toBeNull();
    expect(saveNoteDraft(target, draft, failing)).toBe(false);
    expect(() => clearNoteDraft(target, failing)).not.toThrow();
    expect(saveNoteDraft(target, draft, null)).toBe(false);

    const store = new Map<string, string>();
    const quota: StorageLike = {
      getItem: key => store.get(key) ?? null,
      setItem() { throw new DOMException("The quota has been exceeded.", "QuotaExceededError"); },
      removeItem: key => { store.delete(key); },
    };
    expect(saveNoteDraft(target, draft, quota)).toBe(false);
    expect(readNoteDraft(target, quota)).toBeNull();
    expect(saveNoteDraft(target, { ...draft, format: "invalid" as NoteDraft["format"] })).toBe(false);
  });

  it("bounds long instructions and custom text", () => {
    const huge: NoteDraft = {
      instruction: "a".repeat(noteDraftTextLimit + 100), format: "note",
      custom: "b".repeat(noteDraftCustomLimit + 100), customCount: null,
    };
    expect(saveNoteDraft(target, huge)).toBe(true);
    const raw = localStorage.getItem(noteDraftKey(target, "note"))!;
    expect(raw.length).toBeLessThanOrEqual(noteDraftSizeLimit);
    const restored = readNoteDraft(target)!;
    expect(restored.instruction.length).toBe(noteDraftTextLimit);
    expect(restored.custom).toHaveLength(noteDraftCustomLimit);
  });
});
