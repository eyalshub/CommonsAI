import { test, expect } from "vitest";
import { emptyReply, reduceReply } from "../ui/lib/chat/reducer.js";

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
