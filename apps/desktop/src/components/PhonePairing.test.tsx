import { act, fireEvent, render, screen } from "@testing-library/react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { PhonePairing, pairingOrigin, pairingUrl } from "./PhonePairing";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), isTauri: vi.fn(() => false) }));

function pairingFrame() {
  return screen.getByTitle("Entwurf 手机配对") as HTMLIFrameElement;
}
function post(options: { data?: unknown; origin?: string; source?: MessageEventSource | null } = {}) {
  const frame = pairingFrame();
  act(() => {
    window.dispatchEvent(new MessageEvent("message", {
      data: options.data === undefined ? { type: "orchester-pairing-ready" } : options.data,
      origin: options.origin ?? pairingOrigin,
      source: options.source === undefined ? frame.contentWindow : options.source,
    }));
  });
}
function advance(ms: number) {
  act(() => { vi.advanceTimersByTime(ms); });
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it("embeds the fixed local pairing URL with an accessible title and scrollable frame", () => {
  render(<PhonePairing />);
  const frame = pairingFrame();
  expect(frame).toHaveAttribute("src", pairingUrl);
  expect(frame).toHaveAttribute("aria-hidden", "true");
  expect(frame).toHaveAttribute("tabindex", "-1");
  expect(pairingUrl).toBe("http://127.0.0.1:48124/pairing?embed=1");
  expect(frame).not.toHaveAttribute("scrolling", "no");
  expect(screen.getByRole("heading", { name: "Entwurf 手机配对" })).toBeVisible();
  expect(screen.getByText("正在连接本机配对服务")).toBeVisible();
  expect(screen.queryByText(/Open\.cmd/)).not.toBeInTheDocument();
  expect(screen.queryByText("服务已就绪")).not.toBeInTheDocument();
});

it("shows the Open.cmd hint and a reload button after 3 seconds without a ready signal", () => {
  render(<PhonePairing />);
  advance(2999);
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  advance(1);
  const alert = screen.getByRole("alert");
  expect(alert).toHaveTextContent("Open.cmd");
  expect(alert).toHaveTextContent("Windows");
  expect(screen.getByRole("button", { name: "重新加载配对页面" })).toBeVisible();
  expect(screen.getByText("页面未加载")).toBeVisible();
});

it("only opens the fixed loopback page on a click after an embed timeout", () => {
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  render(<PhonePairing />);
  advance(3000);
  expect(open).not.toHaveBeenCalled();
  expect(pairingFrame()).toHaveAttribute("aria-hidden", "true");
  fireEvent.click(screen.getByRole("button", { name: "在浏览器中打开" }));
  expect(open).toHaveBeenCalledWith("http://127.0.0.1:48124/pairing", "_blank", "noopener,noreferrer");
});

it("uses the desktop command without a caller-supplied URL and handles launch failure", async () => {
  vi.mocked(isTauri).mockReturnValueOnce(true);
  vi.mocked(invoke).mockRejectedValueOnce(new Error("no browser"));
  render(<PhonePairing />);
  advance(3000);
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "在浏览器中打开" }));
  });
  expect(invoke).toHaveBeenCalledWith("open_phone_pairing");
  expect(screen.getByRole("alert")).toHaveTextContent("http://127.0.0.1:48124/pairing");
});

it("accepts the ready signal only from the exact origin, iframe window and message type", () => {
  render(<PhonePairing />);
  post({ origin: "http://localhost:48124" });
  post({ origin: "http://127.0.0.1:48124.evil.example" });
  post({ source: window });
  post({ source: null });
  post({ data: { type: "orchester-pairing-connected" } });
  post({ data: "orchester-pairing-ready" });
  post({ data: null });
  expect(screen.getByText("正在连接本机配对服务")).toBeVisible();
  post();
  expect(screen.getByText("服务已就绪")).toBeVisible();
  expect(pairingFrame()).toHaveAttribute("aria-hidden", "false");
  expect(pairingFrame()).toHaveAttribute("tabindex", "0");
  expect(screen.queryByText("正在连接本机配对服务")).not.toBeInTheDocument();
  advance(5000);
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(screen.getByText("服务已就绪")).toBeVisible();
});

it("clears the stalled hint when a late ready signal arrives", () => {
  render(<PhonePairing />);
  advance(3000);
  expect(screen.getByRole("alert")).toBeVisible();
  post();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(screen.getByText("服务已就绪")).toBeVisible();
});

it("reload remounts the iframe and restarts the 3 second window", () => {
  render(<PhonePairing />);
  advance(3000);
  const first = pairingFrame();
  fireEvent.click(screen.getByRole("button", { name: "重新加载配对页面" }));
  expect(screen.getByText("正在连接本机配对服务")).toBeVisible();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  const second = pairingFrame();
  expect(second).not.toBe(first);
  expect(second).toHaveAttribute("src", pairingUrl);
  advance(2999);
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  advance(1);
  expect(screen.getByRole("alert")).toBeVisible();
  post();
  expect(screen.getByText("服务已就绪")).toBeVisible();
});

it("removes the message listener and pending timer on unmount", () => {
  const removeSpy = vi.spyOn(window, "removeEventListener");
  const { unmount } = render(<PhonePairing />);
  unmount();
  expect(removeSpy).toHaveBeenCalledWith("message", expect.any(Function));
  expect(vi.getTimerCount()).toBe(0);
  removeSpy.mockRestore();
});
