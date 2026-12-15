import { useRef, useState } from "react";
import type { Run } from "../App";
import { prepareNote, recoverNote, submitNoteSheet, type NoteHooks, type NoteRequest, type NoteTarget, type Progress, type Ticket } from "../lib/note-generation";
import { planStudyEdition, runStudyQueue, type StudyFormat, type StudySheet } from "../lib/study-edition";
import { errorMessage, type WorkspaceClient, type WorkspaceSnapshot } from "../lib/workspace";

export type StudyPage = StudySheet & { run?: string };
export interface Edition {
  target: NoteTarget;
  title: string;
  format: StudyFormat;
  sheets: StudyPage[];
}
interface Session { edition: Edition | null; ticket: Ticket | null }
interface Options {
  client: WorkspaceClient;
  snapshot: WorkspaceSnapshot | null;
  onSnapshot: (value: WorkspaceSnapshot) => void;
  run: Run;
  locked: boolean;
}
export interface StudyRequest extends NoteRequest { format: StudyFormat; count: number }
const key = "entwurf.study-session.v1";
const oldKey = "entwurf.note-pending.v1";
const empty: Session = { edition: null, ticket: null };
function isTarget(value: NoteTarget) {
  return value && [value.project, value.task, value.version].every(id => typeof id === "string" && !!id);
}
function readSession(): Session {
  try {
    const stored = JSON.parse(sessionStorage.getItem(key) ?? "null") as Session | null;
    const ticket = stored?.ticket ?? JSON.parse(sessionStorage.getItem(oldKey) ?? "null") as Ticket | null;
    if (ticket && (!isTarget(ticket) || !ticket.run || typeof ticket.run !== "string")) return empty;
    const edition = stored?.edition ?? null;
    if (edition) {
      const { target, sheets, title, format } = edition;
      if (!isTarget(target) || !Array.isArray(sheets) || !sheets.length || sheets.length > 16 ||
          typeof title !== "string" || !["note", "mind-map", "handout", "review"].includes(format) ||
          sheets.some(page => !page || typeof page.title !== "string" || typeof page.prompt !== "string" ||
            typeof page.id !== "string" || (page.run && typeof page.run !== "string"))) return empty;
      if (ticket && (ticket.project !== target.project || ticket.task !== target.task || ticket.version !== target.version)) return empty;
    }
    return { edition, ticket };
  } catch { return empty; }
}
function persist(session: Session) {
  // Only an unfinished edition needs its unsubmitted page prompts. Keep them
  // in this tab for explicit continuation, discard each immediately on import.
  try {
    if (session.ticket || session.edition?.sheets.some(page => !page.run)) {
      sessionStorage.setItem(key, JSON.stringify(session));
    } else sessionStorage.removeItem(key);
    sessionStorage.removeItem(oldKey);
  } catch {
    // A long handout can exceed the tab quota. Keep at least the original ID
    // so reconnecting after a lost reply never requires another submission.
    try {
      sessionStorage.removeItem(key);
      if (session.ticket) sessionStorage.setItem(oldKey, JSON.stringify(session.ticket));
      else sessionStorage.removeItem(oldKey);
    } catch { /* In-memory recovery remains available. */ }
  }
}

export function useStudyEdition({ client, snapshot, onSnapshot, run, locked }: Options) {
  const [session, setSession] = useState(readSession);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [issue, setIssue] = useState("");
  const [setup, setSetup] = useState(false);
  const inFlight = useRef(false);
  const project = snapshot?.project.id;
  const active = session.ticket?.project === project ? session.ticket : null;
  const edition = session.edition?.target.project === project ? session.edition : null;
  function save(value: Session) { persist(value); setSession(value); }
  function reset() {
    if (inFlight.current) return;
    save(empty); setIssue(""); setSetup(false);
  }

  async function execute(request?: StudyRequest) {
    if (locked || inFlight.current || (active && request)) return;
    inFlight.current = true;
    try {
      await run("生成图片", async () => {
        setIssue(""); setSetup(false);
        const controller = new AbortController();
        let connecting = false;
        let current = edition;
        let ticket = active;
        let workspace = snapshot;
        const hooks: NoteHooks = {
          signal: controller.signal,
          checkpoint: value => { workspace = value; onSnapshot(value); },
          pending: value => {
            ticket = value;
            // Clear the stored ticket atomically with its new page result.
            if (ticket) save({ edition: current, ticket });
          },
          progress: value => {
            connecting = !!value.connecting;
            if (controller.signal.aborted) return;
            setProgress({ ...value, stop: async () => {
              if (controller.signal.aborted) return;
              controller.abort();
              setProgress({ message: "正在停止后续生成" });
              await value.stop?.();
            } });
          },
        };
        function complete(result: { snapshot: WorkspaceSnapshot; run: string }, sheet?: StudySheet) {
          hooks.checkpoint(result.snapshot);
          if (current && sheet) {
            current = { ...current, sheets: current.sheets.map(page =>
              page.id === sheet.id ? { ...page, prompt: "", run: result.run } : page) };
          } else if (active) {
            const title = result.snapshot.project.tasks.find(task => task.id === active.task)?.title ?? "图解笔记";
            current = { target: { project: active.project, task: active.task, version: active.version }, title, format: "note",
              sheets: [{ id: active.run, prompt: "", title, run: result.run }] };
          }
          ticket = null;
          save({ edition: current, ticket });
        }
        try {
          if (active) {
            // Reconnection observes exactly one existing run. A second explicit
            // action is required to start any remaining pages after recovery.
            hooks.progress({ message: "正在确认上次生成的进度" });
            const result = await recoverNote(client, active, hooks);
            complete(result, current?.sheets.find(page => !page.run));
            return;
          }
          if (request) {
            const prepared = await prepareNote(client, snapshot, request, hooks);
            const { instruction, custom, styleId, count, format } = request;
            const sheets = planStudyEdition({ format, instruction, styleId, custom, count, material: prepared.material });
            if (sheets.length !== count || new Set(sheets.map(page => page.id)).size !== sheets.length) {
              throw new Error("页数与生成计划不一致，请重新选择。");
            }
            current = { title: prepared.title, format, target: prepared.target, sheets };
            workspace = prepared.snapshot;
            save({ edition: current, ticket: null });
          }
          if (!current) return;
          const target = current.target;
          await runStudyQueue(current.sheets.filter(page => !page.run), async sheet => {
            if (controller.signal.aborted) throw new Error("已停止后续生成。");
            if (workspace?.project.id !== target.project || workspace.selected_task_id !== target.task ||
                workspace.current_version?.id !== target.version) {
              throw new Error("资料版本发生变化，已停止发送。请在原任务中核对资料。");
            }
            hooks.progress({ message: "正在确认本页连接", connecting: true });
            const result = await submitNoteSheet(client, target, sheet.prompt, hooks);
            complete(result, sheet);
            return result.run;
          });
        } catch (cause) {
          save({ edition: current, ticket });
          setIssue(controller.signal.aborted ? "已停止后续生成。已发送的请求可能仍在网页中处理。" : errorMessage(cause));
          setSetup(connecting && !controller.signal.aborted);
        } finally { setProgress(null); }
      });
    } finally { inFlight.current = false; }
  }
  return { edition, active, progress, issue, setup, execute, reset, setIssue, setSetup };
}
