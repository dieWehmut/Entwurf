import { expect, it } from "vitest";
import { fixture } from "../../tests/protocol-fixture";
import { noteLibrary } from "./note-library";

it("derives only current, single-source content and preserves formulas", () => {
  const snapshot = fixture();
  const task = snapshot.project.tasks[0];
  const version = snapshot.current_version!;
  const ir = version.ir;
  ir.task_id = task.id;
  ir.project_id = snapshot.project.id;
  task.versions = [version];
  task.current_version = version.id;
  const node = ir.nodes[0];
  const id = node.anchors[0].source_id;
  ir.sources = [{ id, content_hash: "abc", byte_len: 1, imported_at: "", original_name: "示例.md", kind: "markdown", notes: [], stored_path: "private/data/path" }];
  ir.nodes = [node, { ...node, title: "hidden", body: "SECRET", anchors: [...node.anchors, { source_id: "other", label: "hidden" }] }];
  const items = noteLibrary(snapshot);
  expect(items).toHaveLength(1);
  expect(items[0].name).toBe("示例.md");
  expect(items[0].text).toContain(node.body);
  expect(items[0].text).toContain(node.latex);
  expect(items[0].text).not.toMatch(/private|hidden|SECRET/);
  snapshot.project.tasks.push({ ...task, id: "copy", versions: [{ ...version, ir: { ...ir, task_id: "copy" } }] });
  expect(noteLibrary(snapshot)).toHaveLength(1);
  for (const item of snapshot.project.tasks) item.current_version = null;
  expect(noteLibrary(snapshot)).toEqual([]);
  expect(noteLibrary(null)).toEqual([]);
});
