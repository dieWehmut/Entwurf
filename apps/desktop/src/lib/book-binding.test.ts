import { expect, it } from "vitest";
import { fixture } from "../../tests/protocol-fixture";
import type { GeneratedImage } from "./types";
import { bookNotice, bookPages, shiftPage, toggleBookPages } from "./book-binding";

function originals() {
  const snapshot = fixture();
  const project = snapshot.project;
  const task = project.tasks[0];
  const version = snapshot.current_version!;
  const other = { ...version, id: version.id + "-older" };
  const a = { ...task, title: "专题", current_version: version.id, versions: [version, other] };
  const b = { ...a, id: "different" };
  project.tasks = [a, b];
  const make = (id: string, item = a, v = version) => ({
    id, task_id: item.id, base_version_id: v.id, created_at: "2026-04-26T11:00:0" + id + "Z", byte_len: 1000,
  } as GeneratedImage);
  project.generated_images = [make("4", b), make("3"), make("2", a, other), make("1"),
    make("5", b, { ...version, id: "missing" }), make("6", { ...b, id: "missing" })];
  return bookPages(project);
}

it("keeps identical task titles separate, associates prior revisions and excludes orphaned records", () => {
  const pages = originals();
  expect(pages.map(p => p.image.id)).toEqual(["1", "3", "2", "4"]);
  expect(pages.map(p => p.current)).toEqual([true, true, false, true]);
  expect(new Set(pages.map(p => p.group)).size).toBe(3);
  expect(pages.map(p => p.title)).toEqual(["专题 · 1", "专题 · 2", "专题", "专题"]);
});
it("appends without duplicating IDs and keeps unrelated pages in the chosen order", () => {
  const pages = originals();
  const group = pages.slice(0, 2);
  const selection = toggleBookPages(["3", "4"], group);
  expect(selection).toEqual(["3", "4", "1"]);
  expect(toggleBookPages(selection, group)).toEqual(["4"]);
  expect(shiftPage(selection, 2, -1)).toEqual(["3", "1", "4"]);
  expect(shiftPage(selection, 0, -1)).toBe(selection);
  expect(shiftPage(selection, 2, 1)).toBe(selection);
});
it("reports large exports before any original is read", () => {
  const page = originals()[0];
  expect(bookNotice(Array(44).fill(page))).toBe("");
  expect(bookNotice(Array(129).fill(page))).toContain("128");
  expect(bookNotice([{ ...page, image: { ...page.image, byte_len: 160 * 1024 * 1024 + 1 } }])).toContain("160 MiB");
});
