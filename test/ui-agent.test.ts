import { test, expect } from "vitest";
import { emptyReply, reduceReply } from "../ui/lib/chat/reducer.js";
import { agentReplies, agentStatus } from "../ui/lib/chat/view.js";

const ev = (event: string, data: unknown) => ({ event, data: JSON.stringify(data) });
const fold = (events: { event: string; data: string }[]) => events.reduce(reduceReply, emptyReply());

test("agent events fold into the reply: steps and text as text, tools as tool calls, changed files listed, done ends it", () => {
  const r = fold([
    ev("commons.agent", { seq: 1, type: "started", branch: "agent/claude-code/c1" }),
    ev("commons.agent", { seq: 2, type: "step", text: "I will read README." }),
    ev("commons.agent", { seq: 3, type: "tool", id: "t1", name: "Read", status: "running", input: { file_path: "README.md" } }),
    ev("commons.agent", { seq: 4, type: "tool", id: "t1", name: "Read", status: "ok" }),
    ev("commons.agent", { seq: 5, type: "changed", files: [{ path: "README.md", added: 1, removed: 0 }] }),
    ev("commons.agent", { seq: 6, type: "done", outcome: "success", summary: "Added a line." }),
  ]);
  expect(r.status).toBe("done");
  expect(r.tools).toEqual([expect.objectContaining({ id: "t1", name: "Read", status: "ok" })]);
  const text = r.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("");
  expect(text).toContain("I will read README.");
  expect(text).toContain("README.md (+1 −0)");
  expect(text).toContain("Added a line.");
  expect(text).toContain("agent/claude-code/c1");
});

test("an approval question shows as an ask with allow / deny; a failed run is an error", () => {
  const asked = fold([ev("commons.agent.ask", { ask_id: "ask_1", tool: "Bash", input: { command: "git commit -m x" } })]);
  expect(asked.ask).toEqual({ id: "ask_1", question: 'Bash: {"command":"git commit -m x"}', options: ["allow", "deny"] });
  const failed = fold([ev("commons.agent", { seq: 1, type: "done", outcome: "timeout", summary: "Stopped after 30 minutes." })]);
  expect(failed.status).toBe("error");
  expect(failed.ask).toBeNull();
});

test("tracking: each tool call keeps its one-line label and duration; the reply knows its start, end and files", () => {
  const r = fold([
    ev("commons.agent", { seq: 1, at: 1_000, type: "started", branch: "b" }),
    ev("commons.agent", { seq: 2, at: 2_000, type: "tool", id: "t1", name: "Bash", status: "running", input: { command: "npm run lint\nnpm test" } }),
    ev("commons.agent", { seq: 3, at: 14_000, type: "tool", id: "t1", name: "Bash", status: "ok" }),
    ev("commons.agent", { seq: 4, at: 15_000, type: "tool", id: "t2", name: "Edit", status: "running", input: { file_path: "C:\\wt\\frontend\\src\\goku.ts" } }),
    ev("commons.agent", { seq: 5, at: 16_000, type: "tool", id: "t2", name: "Edit", status: "error" }),
    ev("commons.agent", { seq: 6, at: 17_000, type: "changed", files: [{ path: "a", added: 1, removed: 0 }, { path: "b", added: 2, removed: 1 }] }),
    ev("commons.agent", { seq: 7, at: 248_000, type: "done", outcome: "success", summary: "Done." }),
  ]);
  expect(r.tools[0]).toMatchObject({ label: "npm run lint", ms: 12_000, status: "ok", args: expect.stringContaining("npm run lint") });
  expect(r.tools[1]).toMatchObject({ label: "src/goku.ts", ms: 1_000, status: "error" });
  expect(r.agent).toEqual({ started: 1_000, at: 248_000, ended: 248_000, outcome: "success", files: 2 });
  expect(agentStatus(r, 999_999)).toEqual({ state: "done", text: "Done · 4:07 · 2 actions · 2 files" });
});

test("tracking: the state line says running, waiting for approval, stopped, failed or connection lost", () => {
  const started = [ev("commons.agent", { seq: 1, at: 0, type: "started", branch: "b" }), ev("commons.agent", { seq: 2, at: 1_000, type: "tool", id: "t1", name: "Read", status: "running", input: { file_path: "README.md" } })];
  const running = fold(started);
  expect(agentStatus(running, 65_000)).toEqual({ state: "running", text: "Running · 1:05 · 1 actions" });
  expect(agentStatus(reduceReply(running, ev("commons.agent.ask", { ask_id: "a", tool: "Bash", input: {} })), 5_000)!.state).toBe("waiting");
  expect(agentStatus(reduceReply(running, ev("commons.agent", { seq: 3, at: 9_000, type: "done", outcome: "stopped" })), 0)!.text).toBe("Stopped · 9s · 1 actions");
  expect(agentStatus(reduceReply(running, ev("commons.agent", { seq: 3, at: 9_000, type: "done", outcome: "timeout" })), 0)!.text).toBe("Failed (timeout) · 9s · 1 actions");
  const lost = { ...running, status: "error" as const }; // the page's stream broke: no done from the run
  expect(agentStatus(lost, 99_000)).toEqual({ state: "lost", text: "Connection lost: the run may still be going · 1s · 1 actions" });
  expect(agentStatus(emptyReply(), 0)).toBeNull(); // not an agent reply
});

test("a reopened chat: each finished run rebuilds the reply stored right after it, with its steps, tool rows and state line", () => {
  const msg = (id: string, role: "user" | "assistant", created_at: string, status: "done" | "error" = "done") => ({ id, parent_id: null, role, parts: [{ type: "text" as const, text: "summary" }], model: "sonnet", status, redact_count: 0, request_id: null, created_at });
  const stored = [
    msg("u1", "user", "2026-12-31T10:00:00.000Z"), msg("a1", "assistant", "2026-12-31T10:07:40.003Z"),
    msg("u2", "user", "2026-12-31T10:10:00.000Z"), msg("a2", "assistant", "2026-12-31T10:11:00.001Z", "error"),
  ];
  const runs = [
    { id: "ar_1", status: "done", started_at: "2026-12-31T10:00:00.000Z", finished_at: "2026-12-31T10:07:40.000Z", events: [ // from before `at`: no times
      { seq: 1, type: "started", branch: "b" }, { seq: 2, type: "step", text: "Reading." },
      { seq: 3, type: "tool", id: "t1", name: "Bash", status: "running", input: { command: "npm test" } }, { seq: 4, type: "tool", id: "t1", name: "Bash", status: "ok" },
      { seq: 5, type: "changed", files: [{ path: "a", added: 1, removed: 0 }] }, { seq: 6, type: "done", outcome: "success", summary: "Done." },
    ] },
    { id: "ar_2", status: "lost", started_at: "2026-12-31T10:10:00.000Z", finished_at: "2026-12-31T10:11:00.000Z", events: [ // cut off: no done event
      { seq: 1, at: Date.parse("2026-12-31T10:10:01.000Z"), type: "tool", id: "t2", name: "Read", status: "running", input: { file_path: "x/README.md" } },
    ] },
  ];
  const out = agentReplies(stored, runs);
  const a1 = out.get("a1")!;
  expect(a1.tools[0]).toMatchObject({ name: "Bash", label: "npm test", status: "ok" });
  expect(a1.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("")).toContain("Reading.");
  expect(agentStatus(a1, 0)).toEqual({ state: "done", text: "Done · 7:40 · 1 actions · 1 files" });
  const a2 = out.get("a2")!;
  expect(a2.status).toBe("error");
  expect(agentStatus(a2, 0)).toEqual({ state: "failed", text: "Failed (lost) · 1:00 · 1 actions" });
  expect(out.has("u1")).toBe(false);
});
