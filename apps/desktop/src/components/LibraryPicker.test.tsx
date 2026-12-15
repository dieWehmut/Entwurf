import { fireEvent, render, screen } from "@testing-library/react";
import type { LibraryItem } from "../lib/note-library";
import { LibraryPicker } from "./LibraryPicker";

const chapter = (id: string, text: string): LibraryItem => ({
  id, name: id + ".md", text, kind: "markdown", taskTitle: "自然笔记",
});

function open(items: LibraryItem[]) {
  const apply = vi.fn();
  const attach = vi.fn();
  render(<LibraryPicker items={items} selected={[]} onClose={vi.fn()} onApply={apply} onAttach={attach} />);
  return { apply, attach };
}

const button = (name: string) => screen.getByRole("button", { name });
beforeAll(() => {
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false; } },
  });
});

it("preserves selections outside search results and lets users review them before applying", () => {
  const { apply } = open([chapter("月亮", "月相变化"), chapter("太阳", "日出"), chapter("海洋", "潮汐")]);
  const search = screen.getByLabelText("搜索资料");
  fireEvent.click(screen.getByRole("checkbox", { name: "太阳.md" }));
  fireEvent.change(search, { target: { value: "月相" } });
  fireEvent.click(button("全选搜索结果"));
  expect(screen.getByText("已选 2 份")).toBeVisible();
  fireEvent.click(button("取消全选搜索结果"));
  fireEvent.click(button("清空搜索"));
  expect(search).toHaveFocus();
  fireEvent.click(button("只看已选"));
  expect(screen.getAllByRole("checkbox")).toHaveLength(1);
  expect(screen.getByRole("checkbox", { name: "太阳.md" })).toHaveAttribute("aria-checked", "true");
  fireEvent.click(button("添加资料"));
  expect(apply).toHaveBeenCalledWith(["太阳"]);
});

it("uses the same UTF-8 limit and blank-line separator as note generation", () => {
  open([chapter("长文", "月".repeat(43690)), chapter("补充", "A")]);
  fireEvent.click(button("选择整个资料库"));
  expect(screen.getByRole("alert")).toHaveTextContent("128 KiB");
  expect(button("添加资料")).toBeDisabled();
  fireEvent.click(screen.getByRole("checkbox", { name: "补充.md" }));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(button("添加资料")).toBeEnabled();
});

it("offers a direct file chooser when no material has been imported", () => {
  const { attach, apply } = open([]);
  fireEvent.click(button("添加本地文件"));
  expect(attach).toHaveBeenCalledOnce();
  expect(apply).not.toHaveBeenCalled();
});
