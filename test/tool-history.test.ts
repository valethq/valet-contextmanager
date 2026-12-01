import { afterAll, expect, test } from "bun:test";
import { modelHistory } from "../src/history";
import { boot, cleanup, entry, model, project, session, workspace } from "./helpers";

afterAll(cleanup);

test("older Chauffeur tools share a recent-first budget and keep errors, pairs and reopenable references", () => {
  const output = "prefix" + "X".repeat(4990) + "tail";
  const turns = Array.from({ length: 10 }, (_, i) =>
    entry(
      "root",
      "assistant",
      [
        {
          type: "tool-call",
          callId: String(i),
          name: "run_tests",
          input: { i },
          status: "error",
          output: "legacy",
          result: { content: [{ type: "text", text: output }] },
        },
      ],
      { runId: "old" },
    ),
  );
  const options = { runId: "now", images: true };
  const full = modelHistory(turns, options);
  const small = modelHistory(turns, { ...options, boundTools: true });
  expect(full.messages[1]?.content).toEqual([{ type: "text", text: output }]);
  expect(small.messages).toHaveLength(20);
  expect(small.messages[0]).toEqual(full.messages[0]!);
  expect(small.messages[1]).toMatchObject({ role: "tool", callId: "0", isError: true });
  expect(small.messages[1]?.content[0]).toEqual({
    type: "text",
    text: `[5000 chars omitted. garage_notebook read_tool_output: messageSeq=${turns[0]!.message.seq}, callId="0"]`,
  });
  const recent = small.messages.at(-1)!.content[0]!;
  expect(recent.type === "text" && recent.text).toContain("2952 chars omitted.");
  expect(recent.type === "text" && recent.text.startsWith("prefix") && recent.text.endsWith("tail")).toBe(
    true,
  );
  expect(small.chars.reduce((a, b) => a + b, 0)).toBeLessThan(18000);
  expect(modelHistory(turns, { ...options, runId: "old", boundTools: true }).messages).toEqual([]);
  expect(modelHistory(turns, options)).toEqual(full);
});

test("the model builder selects bounded history for the accepted owner's Garage trigger only", async () => {
  const root = session("root", "project");
  root.settings.chauffeurGarage = "garage";
  const previous = entry(root.id, "user", [{ type: "text", text: "previous" }]);
  const text = "ab".repeat(3000);
  const results = entry(
    root.id,
    "assistant",
    [{ type: "tool-call", callId: "failed", name: "run_test", status: "error", input: {}, output: text }],
    { runId: "old" },
  );
  const privateTurn = entry(root.id, "user", [
    { type: "custom", kind: "valet-chauffeur/notebook@1", title: "Notebook", text: "current", data: {} },
  ]);
  const ordinaryTurn = entry(root.id, "user", [{ type: "text", text: "ordinary" }]);
  const { impl } = boot({
    sessions: [root],
    projects: [project(root.projectId, await workspace({}))],
    messages: { root: [previous, results, privateTurn, ordinaryTurn] },
    runTriggers: {
      old: previous.message.id,
      owner: privateTurn.message.id,
      ordinary: ordinaryTurn.message.id,
    },
  });
  async function visible(runId: string, role: "owner" | "trusted") {
    const built = await impl.build({ sessionId: root.id, runId, role, model: model(100_000) });
    return built.messages.find((m) => m.role === "tool")?.content;
  }
  expect(JSON.stringify(await visible("owner", "owner"))).toContain("3952 chars omitted");
  expect(await visible("owner", "trusted")).toEqual([{ type: "text", text }]);
  expect(await visible("ordinary", "owner")).toEqual([{ type: "text", text }]);
});
