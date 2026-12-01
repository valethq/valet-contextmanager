import { afterAll, describe, expect, test } from "bun:test";
import type { ModelMessage } from "@valethq/sdk";
import { AGENTS_RULE_NOTE, boot, cleanup, entry, model, project, session, text, workspace } from "./helpers";

afterAll(cleanup);

async function bootBuild(
  messages: ReturnType<typeof entry>[],
  window = 1_000_000,
  runTriggers?: Record<string, string>,
) {
  const dir = await workspace({ "AGENTS.md": "ag" });
  const p = project("p1", dir);
  const s = session("s1", "p1");
  const { impl } = boot({
    sessions: [s],
    projects: [p],
    messages: { s1: messages },
    runTriggers,
  });
  return { impl, model: model(window) };
}

describe("build", () => {
  test("queued turns end with their own input and replay a prior run's late tool exchange once", async () => {
    const first = entry("s1", "user", [text("implement")]);
    const second = entry("s1", "system", [text("verifier handoff")]);
    const third = entry("s1", "user", [text("operator rework")]);
    const call = {
      type: "tool-call" as const,
      callId: "c",
      name: "verify",
      input: {},
      status: "done" as const,
      output: "verified",
    };
    const output = entry("s1", "assistant", [call, text("first answer")], { runId: "first" });
    const draft = entry("s1", "assistant", [text("handoff answer")], { runId: "second" });
    const { impl, model: m } = await bootBuild([first, second, third, output, draft], 100_000, {
      first: first.message.id,
      second: second.message.id,
      third: third.message.id,
    });
    const build = async (runId: string) =>
      (await impl.build({ sessionId: "s1", runId, model: m, role: "owner" })).messages;
    const prior: ModelMessage[] = [
      { role: "user", content: [text("implement")] },
      { role: "assistant", content: [{ type: "tool-call", callId: "c", name: "verify", input: {} }] },
      { role: "tool", callId: "c", content: [text("verified")] },
      { role: "assistant", content: [text("first answer")] },
      { role: "user", content: [text("verifier handoff")] },
    ];
    expect(await build("first")).toEqual(prior.slice(0, 1));
    expect(await build("second")).toEqual(prior);
    expect(await build("third")).toEqual([
      ...prior,
      { role: "assistant", content: [text("handoff answer")] },
      { role: "user", content: [text("operator rework")] },
    ]);
  });

  test("a later compaction cannot absorb the current trigger or its uncovered prior reply", async () => {
    const old = entry("s1", "user", [text("earlier request")]);
    const summary = (coversThroughSeq: number, summary: string) =>
      entry("s1", "system", [
        { type: "compaction", by: "valet", status: "completed", coversThroughSeq, summary },
      ]);
    const previous = summary(old.message.seq, "earlier summary");
    const current = entry("s1", "user", [text("queued request")]);
    const answer = entry("s1", "assistant", [text("late reply")], { runId: "old" });
    const later = summary(answer.message.seq, "includes queued request");
    const { impl, model: m } = await bootBuild([old, previous, current, answer, later], 100_000, {
      old: old.message.id,
      current: current.message.id,
    });
    const built = await impl.build({ sessionId: "s1", runId: "current", model: m, role: "owner" });
    expect(built.messages).toEqual([
      {
        role: "user",
        content: [
          text("[valet: summary of the earlier part of this chat, compacted by valet]\nearlier summary"),
        ],
      },
      { role: "assistant", content: [text("late reply")] },
      { role: "user", content: [text("queued request")] },
    ]);
  });

  test("maps history to ModelMessage with text parts only", async () => {
    const { impl, model: m } = await bootBuild([
      entry("s1", "user", [text("hello")]),
      entry("s1", "assistant", [text("hi there"), { type: "reasoning", text: "hmm" }], {
        runId: "r1",
      }),
      entry("s1", "user", [{ type: "reasoning", text: "no text" }]),
      entry("s1", "assistant", [text("draft")], { runId: "r2" }),
      entry("s1", "tool", [text("tool out")], { meta: { callId: "c1" } }),
      entry("s1", "system", [text("note")]),
    ]);
    const built = await impl.build({ sessionId: "s1", runId: "r2", model: m, role: "owner" });
    expect(built.system).toBe(
      `# Persona\n\n## AGENTS.md\n\n${AGENTS_RULE_NOTE}\n\nag\n\nContext window: 1000000 tokens (model test-model).`,
    );
    expect(built.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "hello" }] },
      { role: "assistant", content: [{ type: "text", text: "hi there" }] },
      { role: "tool", callId: "c1", content: [{ type: "text", text: "tool out" }] },
      { role: "user", content: [{ type: "text", text: "note" }] },
    ]);
    expect(built.files.map((f) => f.path)).toEqual(["AGENTS.md"]);
    expect(built.estimatedTokens).toBe(
      Math.ceil((built.system.length + "hello".length + "hi there".length + 8 + 4) / 4),
    );
  });

  test("a custom part reaches the model as its text, never its title or data", async () => {
    const custom = {
      type: "custom" as const,
      kind: "valet-exec/job-end@1",
      title: "Process finished",
      text: "job 1 exited 0",
      data: { jobId: 1 },
    };
    const { impl, model: m } = await bootBuild([entry("s1", "system", [custom])]);
    const built = await impl.build({ sessionId: "s1", runId: "r9", model: m, role: "owner" });
    expect(built.messages).toEqual([{ role: "user", content: [{ type: "text", text: "job 1 exited 0" }] }]);
  });

  test("file parts ride as text notes: attached on user messages, presented on assistant messages", async () => {
    const file = (name: string, mime: string) => ({ type: "file" as const, blobId: "blb_1", name, mime });
    const { impl, model: m } = await bootBuild([
      entry("s1", "user", [text("look"), file("a.png", "image/png")]),
      entry("s1", "assistant", [file("out/b.txt", "text/plain"), text("done")], { runId: "r1" }),
      entry("s1", "assistant", [file("only.zip", "application/zip")], { runId: "r1" }),
    ]);
    const built = await impl.build({ sessionId: "s1", runId: "r2", model: m, role: "owner" });
    expect(built.messages).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "look" },
          { type: "text", text: "[attached: a.png (image/png)]" },
        ],
      },
      {
        role: "assistant",
        content: [
          { type: "text", text: "[presented to the user: out/b.txt (text/plain)]" },
          { type: "text", text: "done" },
        ],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "[presented to the user: only.zip (application/zip)]" }],
      },
    ]);
  });

  test("keeps history that fits after the output reserve is clamped", async () => {
    const long = "x".repeat(100);
    const window = 1000;
    const { impl, model: m } = await bootBuild(
      [
        entry("s1", "user", [text(long)]),
        entry("s1", "assistant", [text(long)]),
        entry("s1", "user", [text(long)]),
        entry("s1", "assistant", [text(long)]),
      ],
      window,
    );
    const built = await impl.build({ sessionId: "s1", runId: "r9", model: m, role: "owner" });
    // maxOutputTokens is 4096, above this window. Reserve clamps to floor(window/4), so all four fit.
    expect(m.maxOutputTokens).toBeGreaterThan(window);
    expect(built.messages).toEqual([
      { role: "user", content: [{ type: "text", text: long }] },
      { role: "assistant", content: [{ type: "text", text: long }] },
      { role: "user", content: [{ type: "text", text: long }] },
      { role: "assistant", content: [{ type: "text", text: long }] },
    ]);
    expect(built.estimatedTokens).toBeLessThanOrEqual(window - Math.floor(window / 4));
  });

  test("omits the context-window line when the window is unknown", async () => {
    const { impl } = await bootBuild([]);
    const built = await impl.build({ sessionId: "s1", runId: "r1", model: model(0), role: "owner" });
    expect(built.system).toBe(`# Persona\n\n## AGENTS.md\n\n${AGENTS_RULE_NOTE}\n\nag`);
  });

  test("empty history yields no messages", async () => {
    const { impl, model: m } = await bootBuild([]);
    const built = await impl.build({ sessionId: "s1", runId: "r1", model: m, role: "owner" });
    expect(built.messages).toEqual([]);
  });
});

describe("shouldCompact", () => {
  test("true above 80% of the window, false at/below", async () => {
    const { impl } = boot();
    const m = model(1000);
    expect(await impl.shouldCompact({ sessionId: "s1", model: m, lastUsage: { contextTokens: 801 } })).toBe(
      true,
    );
    expect(await impl.shouldCompact({ sessionId: "s1", model: m, lastUsage: { contextTokens: 800 } })).toBe(
      false,
    );
    expect(await impl.shouldCompact({ sessionId: "s1", model: m, lastUsage: { inputTokens: 900 } })).toBe(
      true,
    );
    expect(await impl.shouldCompact({ sessionId: "s1", model: m, lastUsage: {} })).toBe(false);
  });

  test("false when the window is unknown", async () => {
    const { impl } = boot();
    expect(
      await impl.shouldCompact({ sessionId: "s1", model: model(0), lastUsage: { contextTokens: 9e9 } }),
    ).toBe(false);
  });
});

describe("compact", () => {
  async function setup(messages: ReturnType<typeof entry>[]) {
    const dir = await workspace({ "AGENTS.md": "ag" });
    const store = { s1: messages };
    const { impl } = boot({
      sessions: [session("s1", "p1")],
      projects: [project("p1", dir)],
      messages: store,
    });
    return { impl, store, model: model(1_000_000) };
  }
  const prompt = (sessionId: string) => ({ sessionId, runId: "r9", role: "owner" as const });
  const lastData = (store: { s1: ReturnType<typeof entry>[] }) => store.s1.at(-1)?.parts[0]?.data;

  test("valet summarizes the chat in place, and history starts from the completed summary", async () => {
    const {
      impl,
      store,
      model: m,
    } = await setup([
      entry("s1", "user", [text("old question")]),
      entry("s1", "assistant", [text("old answer")], { runId: "r1" }),
    ]);
    const seen: string[] = [];
    await impl.compact({
      sessionId: "s1",
      reason: "manual",
      summarize: async (t) => {
        seen.push(t);
        return "SUMMARY";
      },
    });
    expect(seen).toEqual(["user: old question\n\nassistant: old answer"]);
    const last = store.s1[1]?.message.seq ?? -1;
    expect(lastData(store)).toEqual({
      type: "compaction",
      by: "valet",
      status: "completed",
      coversThroughSeq: last,
      summary: "SUMMARY",
    });
    store.s1.push(entry("s1", "user", [text("new question")]));
    const built = await impl.build({ ...prompt("s1"), model: m });
    expect(built.messages).toEqual([
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "[valet: summary of the earlier part of this chat, compacted by valet]\nSUMMARY",
          },
        ],
      },
      { role: "user", content: [{ type: "text", text: "new question" }] },
    ]);
  });

  test("a second valet compaction folds the earlier summary into the new one", async () => {
    const { impl, store } = await setup([entry("s1", "user", [text("first")])]);
    await impl.compact({ sessionId: "s1", reason: "manual", summarize: async () => "ONE" });
    store.s1.push(entry("s1", "assistant", [text("second")], { runId: "r2" }));
    const seen: string[] = [];
    await impl.compact({
      sessionId: "s1",
      reason: "auto",
      summarize: async (t) => {
        seen.push(t);
        return "TWO";
      },
    });
    expect(seen).toEqual(["Earlier summary:\nONE\n\nassistant: second"]);
  });

  test("start opens an in-progress part and end closes it without touching history unless completed", async () => {
    const { impl, store, model: m } = await setup([entry("s1", "user", [text("hello")])]);
    const covers = store.s1[0]?.message.seq ?? -1;
    const { compactionId } = await impl.compactionStart({ sessionId: "s1", by: "Claude Code" });
    expect(lastData(store)).toMatchObject({
      by: "Claude Code",
      status: "in_progress",
      coversThroughSeq: covers,
    });
    await impl.compactionEnd({ sessionId: "s1", compactionId, status: "completed" });
    expect(lastData(store)).toEqual({
      type: "compaction",
      by: "Claude Code",
      status: "completed",
      coversThroughSeq: covers,
    });
    const built = await impl.build({ ...prompt("s1"), model: m });
    expect(built.messages).toEqual([{ role: "user", content: [{ type: "text", text: "hello" }] }]);
  });

  test("a failed valet summary records the error and leaves history alone", async () => {
    const { impl, store, model: m } = await setup([entry("s1", "user", [text("hello")])]);
    await expect(
      impl.compact({
        sessionId: "s1",
        reason: "auto",
        summarize: async () => {
          throw new Error("provider down");
        },
      }),
    ).rejects.toThrow("provider down");
    expect(lastData(store)).toMatchObject({ status: "failed", error: "provider down" });
    const built = await impl.build({ ...prompt("s1"), model: m });
    expect(built.messages).toEqual([{ role: "user", content: [{ type: "text", text: "hello" }] }]);
  });

  test("valet refuses an empty chat", async () => {
    const { impl } = await setup([]);
    await expect(
      impl.compact({ sessionId: "s1", reason: "manual", summarize: async () => "x" }),
    ).rejects.toThrow("nothing to compact yet");
  });
});
