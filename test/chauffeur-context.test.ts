import { afterAll, expect, test } from "bun:test";
import type { PartData, ToolCall } from "@valethq/sdk";
import { latestValetSummary, transcript } from "../src/history";
import { boot, caller, cleanup, entry, model, project, session, text, workspace } from "./helpers";

afterAll(cleanup);

const custom = (kind: string, value: string): PartData => ({
  type: "custom",
  kind,
  text: value,
  data: {},
  title: kind,
});

const snapshots = (value: string) =>
  ["role", "notebook", "working-context"].map((name) => custom(`valet-chauffeur/${name}@1`, value));

const notebookCall = (name: string, id: string, title?: string): PartData => ({
  type: "tool-call",
  name,
  title,
  callId: id,
  status: "done",
  input: { path: "scratch/retired-note.md", content: "retired note" },
  output: "retired note",
  result: { content: [text("retired note")] },
});

test("the main Chauffeur builds each queued turn with just its accepted snapshot and preserves ordinary history", async () => {
  const first = entry("g", "user", [text("retain this request"), ...snapshots("old snapshot")]);
  const current = entry("g", "user", [
    text("new request"),
    ...snapshots("(empty)"),
    custom("other/evidence@1", "keep custom evidence"),
  ]);
  const queued = entry("g", "user", [text("later request"), ...snapshots("future snapshot")]);
  const reply = entry(
    "g",
    "assistant",
    [
      notebookCall("garage_notebook", "n1"),
      notebookCall("mcp__valet__garage_notebook", "n2"),
      notebookCall("other", "n3", "garage_notebook"),
      { type: "tool-call", name: "verify", callId: "v", input: {}, output: "check passed", status: "done" },
      text("prior reply"),
    ],
    { runId: "r1" },
  );
  const messages = [first, current, queued, reply];
  const { impl } = boot({
    sessions: [session("g", "p")],
    projects: [project("p", await workspace({}))],
    messages: { g: messages },
    runTriggers: { r1: first.message.id, r2: current.message.id, r3: queued.message.id },
  });
  const build = async (runId: string) =>
    JSON.stringify(
      (await impl.build({ sessionId: "g", runId, role: "owner", model: model(200_000) })).messages,
    );
  expect(await build("r1")).toContain("old snapshot");
  const second = await build("r2");
  for (const hidden of ["old snapshot", "future snapshot", "retired note", "retired-note.md"])
    expect(second).not.toContain(hidden);
  for (const kept of [
    "retain this request",
    "new request",
    "(empty)",
    "keep custom evidence",
    "prior reply",
    "check passed",
    "n1",
    "n2",
    "n3",
  ])
    expect(second).toContain(kept);
  expect(await build("r3")).not.toContain("(empty)");
  // The snapshot stays available to storage-backed operator inspection.
  expect(JSON.stringify(messages)).toContain("retired note");

  let input = "";
  await impl.compact({
    sessionId: "g",
    reason: "manual",
    summarize: async (value) => {
      input = value;
      return "keep task history";
    },
  });
  for (const hidden of ["old snapshot", "(empty)", "future snapshot", "retired note", "retired-note.md"])
    expect(input).not.toContain(hidden);
  for (const kept of [
    "retain this request",
    "new request",
    "later request",
    "check passed",
    "keep custom evidence",
  ])
    expect(input).toContain(kept);
});

test("legacy summaries covering snapshots are rebuilt from raw history, while filtered summaries and earlier cuts survive", () => {
  const first = entry("g", "user", [text("plain history")]);
  const next = entry("g", "user", [text("later task"), ...snapshots("revoked")]);
  const marker = (seq: number, value: string, filtered = false) =>
    entry(
      "g",
      "system",
      [{ type: "compaction", by: "valet", status: "completed", summary: value, coversThroughSeq: seq }],
      { origin: { platform: "system", conversationId: "g" }, meta: { chauffeurContextFiltered: filtered } },
    );
  const earlier = marker(first.message.seq, "clean old summary");
  const legacy = marker(next.message.seq, "legacy summary leaked revoked");
  const entries = [first, earlier, next, legacy];
  const cut = latestValetSummary(entries);
  expect(cut?.summary).toBe("clean old summary");
  const input = transcript(entries, cut);
  expect(input).toContain("later task");
  expect(input).not.toContain("revoked");
  expect(
    latestValetSummary([...entries, marker(next.message.seq, "new filtered summary", true)])?.summary,
  ).toBe("new filtered summary");
});

test("generic owner recall from another session omits private snapshots, write inputs and pre-upgrade summaries", async () => {
  const g = { ...session("g", "p"), settings: { chauffeurGarage: "garage" } };
  const { tools } = boot({
    sessions: [g, session("other", "p")],
    projects: [project("p", await workspace({}))],
    messages: {
      g: [
        entry("g", "user", [text("observable request"), ...snapshots("hiddenpineapple")]),
        entry("g", "assistant", [notebookCall("garage_notebook", "n1")]),
        entry("g", "system", [
          {
            type: "compaction",
            by: "valet",
            status: "completed",
            coversThroughSeq: 1,
            summary: "hiddencranberry",
          },
        ]),
      ],
    },
  });
  const invoke = async (name: string, input: Record<string, unknown>) => {
    const result = await tools
      .find((tool) => tool.name === name)!
      .invoke(input, {
        role: "owner",
        sessionId: "other",
        cwd: "/",
        caller: caller(),
      } as ToolCall);
    expect(result.isError).toBeUndefined();
    return result.content.map((c) => (c.type === "text" ? c.text : "")).join("");
  };
  const view = await invoke("session_view", { sessionId: "g" });
  expect(view).toContain("observable request");
  for (const secret of ["hiddenpineapple", "hiddencranberry", "retired-note.md"])
    expect(view).not.toContain(secret);
  for (const word of ["hiddenpineapple", "hiddencranberry"]) {
    expect(await invoke("session_search", { query: word })).toStartWith("No sessions match");
  }
  expect(await invoke("session_search", { query: "observable" })).toContain("1 match");
});
