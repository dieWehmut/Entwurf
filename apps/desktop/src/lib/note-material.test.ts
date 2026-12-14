import { expect, it } from "vitest";
import { fixture } from "../../tests/protocol-fixture";
import { noteMaterial } from "./note-material";

function sample() {
  const snapshot = fixture();
  const ir = snapshot.current_version!.ir;
  ir.project_id = snapshot.project.id;
  ir.task_id = snapshot.selected_task_id!;
  ir.nodes = [ir.nodes[0]];
  ir.nodes[0].origin = "source";
  ir.sources = [{ id: ir.nodes[0].anchors[0].source_id, notes: [], kind: "markdown", content_hash: "a".repeat(64), byte_len: 56, imported_at: "", stored_path: "private/path", original_name: "资料.md" }];
  return { snapshot, ir };
}
it("extracts anchored contents and formulas without exposing storage metadata", () => {
  const { snapshot, ir } = sample();
  ir.nodes.push({ ...ir.nodes[0], body: "无关内容", anchors: [] });
  const result = noteMaterial(snapshot);
  expect(result).toContain(ir.nodes[0].body);
  expect(result).toContain(ir.nodes[0].latex);
  expect(result).not.toMatch(/private|无关内容|资料\.md/);
});
it("never silently submits a selection with unreadable or partially imported files", () => {
  const { snapshot, ir } = sample();
  ir.sources.push({ ...ir.sources[0], id: "missing" });
  expect(() => noteMaterial(snapshot)).toThrow(/资料.md/);
  ir.sources.pop();
  ir.sources[0].notes.push('ingestion_diagnostic:{"level":"error"}');
  expect(() => noteMaterial(snapshot)).toThrow(/资料.md/);
});
