import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { indexMessages } from "../../dist/services/messages/message-index.js";
import { readWorkspaceThread } from "../../dist/services/search/conversation-thread.js";
import { analyzeLexicalQuery } from "../../dist/services/search/lexical.js";
import { createWorkspaceSearch, searchWorkspace } from "../../dist/services/search/workspace-search.js";
import { MessageFiles } from "../../dist/storage/message-files.js";

function saveSession(root, host, session) {
  const files = new MessageFiles(join(root, ".pbot/messages"), host);
  const archive = indexMessages(session, undefined, host);
  files.save(archive);
  return archive;
}

test("lexical query analyzer preserves compound identifiers, joins split CJK pairs, and strips interrogative filler", () => {
  const q1 = analyzeLexicalQuery("两个命令行工具的说明应该放在哪里", false);
  const texts1 = q1.terms.map(item => item.text);
  assert.ok(texts1.includes("工具"));
  assert.ok(texts1.includes("说明"));
  assert.equal(texts1.includes("哪里"), false);

  const q2 = analyzeLexicalQuery("BABA 减持", false);
  assert.ok(q2.terms.some(item => item.text === "baba"));
  assert.ok(q2.terms.some(item => item.text === "减持"));

  const q3 = analyzeLexicalQuery("siri-bridge 怎么重启", false);
  assert.ok(q3.terms.some(item => item.text === "siri-bridge"));
  assert.ok(q3.terms.some(item => item.text === "重启"));

  const q4 = analyzeLexicalQuery("卖出看跌期权被行权以后怎么处理", false);
  for (const expected of ["卖出", "看跌", "期权", "行权", "处理"]) {
    assert.ok(q4.terms.some(item => item.text === expected), expected);
  }
});

test("same-session reversal without old keywords surfaces via chronological evidence and workspace_thread", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-search-reversal-")));
  t.after(() => rm(root, { recursive: true, force: true }));

  await mkdir(join(root, ".pbot"), { recursive: true });
  await writeFile(join(root, ".pbot/config.json"), JSON.stringify({ enabled: true, search: { engine: "lexical" } }));

  // Turn 1 proposes merging manuals; turns 2-4 pivot and reject without repeating "合并手册".
  const archive = saveSession(root, "pi", {
    sessionId: "manual-reversal",
    name: "",
    branches: [[
      {
        entryIds: ["e1"],
        inputs: ["把两个独立 CLI 的手册合并成一个文档"],
        assistant: "好的，已给出合并手册的目录草稿。",
        from: "2026-12-01T09:00:00.000Z",
        to: "2026-12-01T09:02:00.000Z",
        completed: true,
      },
      {
        entryIds: ["e2"],
        inputs: ["先试着写一版看看篇幅"],
        assistant: "初稿约 300 行。",
        from: "2026-12-01T09:05:00.000Z",
        to: "2026-12-01T09:07:00.000Z",
        completed: true,
      },
      {
        entryIds: ["e3"],
        inputs: ["还是太混杂了，算了，分开独立维护吧"],
        assistant: "明白，保持两个独立文件维护。",
        from: "2026-12-01T09:10:00.000Z",
        to: "2026-12-01T09:12:00.000Z",
        completed: true,
      },
    ]],
  });

  // Even exact search for "合并" hits turn 1 and immediately exposes turn 3 reversal in the timeline.
  const exactRes = await searchWorkspace(root, { query: "合并", scope: "messages", exact: true });
  assert.equal(exactRes.conversations.totalSessions, 1);
  const conv = exactRes.conversations.items[0];
  assert.equal(conv.id, archive.id);
  // Empty title falls back to first user input preview.
  assert.ok(conv.title.includes("合并"));
  assert.equal(conv.matchedTurns, 1);
  assert.equal(conv.timelines[0].turns[0].turn, 1);
  assert.equal(conv.timelines[0].branchTurns, 3);
  assert.equal(conv.timelines[0].turns[0].speaker, "both");
  assert.deepEqual(conv.timelines[0].turns.map(t => t.turn), [1, 2, 3]);
  assert.ok(conv.timelines[0].turns[2].snippet.includes("分开独立维护"));
  assert.deepEqual(conv.timelines[0].gaps, []);

  // Natural-language Chinese question also finds the discussion in pure lexical mode.
  const nlRes = await searchWorkspace(root, { query: "两个工具的手册应该怎么维护", scope: "messages" });
  assert.equal(nlRes.conversations.totalSessions, 1);

  // workspace_thread anchored at hit 1 expands forward to show the reversal turn cleanly.
  const thread = readWorkspaceThread(root, { id: conv.timelines[0].turns[0].id });
  assert.equal(thread.turns.length, 3);
  assert.equal(thread.turns[0].isAnchor, true);
  assert.ok(thread.turns[2].inputs[0].includes("分开独立维护"));

  // user_only view omits assistant bodies for concise scanning.
  const userOnly = readWorkspaceThread(root, { id: archive.id, view: "user_only" });
  assert.equal(userOnly.turns.length, 3);
  assert.equal(userOnly.turns.every(turn => turn.assistant === undefined), true);
});

test("cross-host superseding, follow-up question without override, historical cutoff, and speaker weighting", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-search-crosshost-")));
  t.after(() => rm(root, { recursive: true, force: true }));

  await mkdir(join(root, ".pbot"), { recursive: true });
  await mkdir(join(root, "tools"), { recursive: true });
  await writeFile(join(root, ".pbot/config.json"), JSON.stringify({ enabled: true, search: { engine: "lexical" } }));
  await writeFile(
    join(root, "tools/2026-01-01-manual-guide.md"),
    "# 独立手册规范\n\n两个工具的手册分别独立维护，不合并。\n",
  );

  // Day 1 (Pi): user proposes merging manuals.
  saveSession(root, "pi", {
    sessionId: "day1-propose",
    name: "合并提案",
    branches: [[{
      entryIds: ["p1"],
      inputs: ["把两个工具的手册合并到同一份文档里"],
      assistant: "可以先合并为一份总手册。",
      from: "2026-12-01T10:00:00.000Z",
      to: "2026-12-01T10:05:00.000Z",
      completed: true,
    }]],
  });

  // Day 3 (Antigravity): user explicitly overturns and confirms splitting manuals.
  saveSession(root, "antigravity", {
    sessionId: "day3-split",
    name: "拆分确认",
    branches: [[
      {
        entryIds: ["a1"],
        inputs: ["两个工具职责不同，确认拆开独立维护手册，不要合并"],
        assistant: "已确认拆分维护。",
        from: "2026-12-03T10:00:00.000Z",
        to: "2026-12-03T10:05:00.000Z",
        completed: true,
      },
      {
        entryIds: ["a2"],
        inputs: ["后续补充：文档已同步拆分"],
        assistant: "已核对。",
        from: "2026-12-06T10:00:00.000Z",
        to: "2026-12-06T10:05:00.000Z",
        completed: true,
      },
    ]],
  });

  // Day 5 (dsh): user merely asks whether to reconsider merging (question, not an override).
  saveSession(root, "dsh", {
    sessionId: "day5-question",
    name: "再次询问",
    branches: [[{
      entryIds: ["d1"],
      inputs: ["要不要重新考虑合并这两个工具的手册？"],
      assistant: "目前按 12 月 3 日决定仍独立维护。",
      from: "2026-12-05T10:00:00.000Z",
      to: "2026-12-05T10:02:00.000Z",
      completed: false,
    }]],
  });

  // Assistant-only suggestion session (lower priority than user utterances).
  saveSession(root, "claude", {
    sessionId: "day2-asst-only",
    name: "无关话题",
    branches: [[{
      entryIds: ["c1"],
      inputs: ["检查一下目录结构"],
      assistant: "顺带一提，也可以把两个工具的手册合并在一起方便查阅。",
      from: "2026-12-02T10:00:00.000Z",
      to: "2026-12-02T10:05:00.000Z",
      completed: true,
    }]],
  });

  const all = await searchWorkspace(root, { query: "工具 手册 合并" });
  // Docs group carries filesystem updatedAt (never parsed from filename "2026-01-01").
  assert.equal(all.docs.total, 1);
  assert.equal(all.docs.items[0].path, "tools/2026-01-01-manual-guide.md");
  assert.notEqual(all.docs.items[0].updatedAt.slice(0, 10), "2026-01-01");
  if (all.docs.items[0].createdAt) {
    assert.notEqual(all.docs.items[0].createdAt.slice(0, 10), "2026-01-01");
  }

  // Sort by the matching event, not unrelated activity later in the session.
  assert.equal(all.conversations.totalSessions, 4);
  const hostsInOrder = all.conversations.items.map(item => item.host);
  assert.deepEqual(hostsInOrder, ["dsh", "antigravity", "claude", "pi"]);

  // Assistant-only session is clearly tagged speaker="assistant" and scores lower than user utterances.
  const asstOnly = all.conversations.items.find(item => item.host === "claude");
  const userConfirmed = all.conversations.items.find(item => item.host === "antigravity");
  assert.ok(asstOnly && userConfirmed);
  assert.equal(asstOnly.timelines[0].turns[0].speaker, "assistant");
  assert.ok((userConfirmed.score ?? 0) > (asstOnly.score ?? 0));

  // Unfinished turn is flagged completed=false.
  const questionConv = all.conversations.items.find(item => item.host === "dsh");
  assert.equal(questionConv?.timelines[0].turns[0].completed, false);

  // Historical cutoff (`to`) restores state as of 2026-12-04 without leaking Dec 6 follow-up turn or metadata.
  const cutoff = await searchWorkspace(root, {
    query: "工具 手册",
    scope: "messages",
    to: "2026-12-04T00:00:00.000Z",
  });
  assert.ok(cutoff.conversations.timeSpan);
  assert.ok(cutoff.conversations.timeSpan.latest <= "2026-12-04T00:00:00.000Z");
  const agyAtCutoff = cutoff.conversations.items.find(item => item.host === "antigravity");
  assert.ok(agyAtCutoff);
  assert.equal(agyAtCutoff.timelines[0].turns.length, 1);
  assert.equal(agyAtCutoff.to, "2026-12-03T10:05:00.000Z");
  assert.equal(agyAtCutoff.timelines[0].branchTurns, 1);
  assert.equal(readWorkspaceThread(root, agyAtCutoff.timelines[0].read).turns.length, 1);
  assert.equal(cutoff.conversations.items.some(item => item.host === "dsh"), false);

  // Queryless list with historical cutoff (`to`) returns visible turn on Dec 3, never leaking Dec 6 turn;
  // a window falling in the gap between turns (Dec 4) excludes the session cleanly.
  const listAtCutoff = await searchWorkspace(root, {
    scope: "messages",
    host: "antigravity",
    to: "2026-12-04T00:00:00.000Z",
  });
  assert.equal(listAtCutoff.conversations.totalSessions, 1);
  assert.equal(listAtCutoff.conversations.items[0].timelines[0].turns.length, 1);
  assert.equal(listAtCutoff.conversations.items[0].to, "2026-12-03T10:05:00.000Z");
  assert.ok(!listAtCutoff.conversations.items[0].timelines[0].turns[0].snippet.includes("文档已同步拆分"));

  const gapWindow = await searchWorkspace(root, {
    scope: "messages",
    host: "antigravity",
    from: "2026-12-04T00:00:00.000Z",
    to: "2026-12-04T23:59:59.000Z",
  });
  assert.equal(gapWindow.conversations.totalSessions, 0);
});

test("multi-branch shared prefix never mixes sibling branches and omitted ranges are explicit", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-search-branches-")));
  t.after(() => rm(root, { recursive: true, force: true }));

  await mkdir(join(root, ".pbot"), { recursive: true });
  await writeFile(join(root, ".pbot/config.json"), JSON.stringify({ enabled: true, search: { engine: "lexical" } }));

  const shared1 = {
    entryIds: ["s1"],
    inputs: ["讨论 BRANCH_ANCHOR_TOKEN 的初始方案"],
    assistant: "初始分析完成。",
    from: "2026-12-10T01:00:00.000Z",
    to: "2026-12-10T01:05:00.000Z",
    completed: true,
  };
  const shared2 = {
    entryIds: ["s2"],
    inputs: ["先保留方案框架"],
    assistant: "好的。",
    from: "2026-12-10T01:10:00.000Z",
    to: "2026-12-10T01:12:00.000Z",
    completed: true,
  };
  const branchA3 = {
    entryIds: ["a3"],
    inputs: ["分支A决定：采用方案甲"],
    assistant: "已按方案甲实施。",
    from: "2026-12-10T02:00:00.000Z",
    to: "2026-12-10T02:05:00.000Z",
    completed: true,
  };
  const branchB = [];
  for (let i = 3; i <= 9; i++) {
    branchB.push({
      entryIds: [`b${i}`],
      inputs: [`分支B第${i}轮：${i === 9 ? "最终改用方案乙" : `继续调整步骤${i}`}`],
      assistant: `分支B回复${i}`,
      from: `2026-12-10T03:0${i}:00.000Z`,
      to: `2026-12-10T03:0${i}:30.000Z`,
      completed: true,
    });
  }

  const archive = saveSession(root, "antigravity", {
    sessionId: "forked-conv",
    name: "分叉讨论",
    branches: [
      [shared1, shared2, branchA3],
      [shared1, shared2, ...branchB],
    ],
  });

  const search = await searchWorkspace(root, { query: "BRANCH_ANCHOR_TOKEN", scope: "messages" });
  assert.equal(search.conversations.totalSessions, 1);
  const item = search.conversations.items[0];
  assert.equal(item.branches, 2);
  const timeline = item.timelines[0];
  assert.equal(timeline.branch, 2);
  assert.equal(timeline.branchTurns, 9);
  assert.equal(timeline.turns.length, 8);
  assert.ok(timeline.turns.at(-1).snippet.includes("最终改用方案乙"));
  assert.equal(timeline.turns.some(f => f.snippet.includes("方案甲")), false);
  assert.equal(timeline.gaps.length, 1);
  assert.equal(search.conversations.truncated, true);
  const first = readWorkspaceThread(root, timeline.read);
  assert.equal(first.turns.at(-1).turn, timeline.gaps[0].fromTurn - 1);
  const rest = readWorkspaceThread(root, first.next);
  assert.deepEqual([...first.turns, ...rest.turns].map(turn => turn.turn), [1, 2, 3, 4, 5, 6, 7, 8, 9]);

  // Reading branch 1 explicitly stays strictly on branch A and reports divergence point.
  const threadA = readWorkspaceThread(root, { id: item.timelines[0].turns[0].id, branch: 1 });
  assert.equal(threadA.branch, 1);
  assert.equal(threadA.totalBranches, 2);
  assert.equal(threadA.turns.length, 3);
  assert.ok(threadA.turns[2].inputs[0].includes("采用方案甲"));
  assert.equal(threadA.turns.some(turn => turn.inputs[0].includes("方案乙")), false);
  assert.ok(threadA.branchesSummary);
  assert.equal(threadA.branchesSummary[1].divergedAfterTurn, 2);
  assert.equal(threadA.branchesSummary[0].containsAnchor, true);
  assert.equal(threadA.branchesSummary[1].containsAnchor, true);

  // Reading default branch anchored at turn 1 selects branch B (latest) and respects after window.
  const threadB = readWorkspaceThread(root, { id: item.timelines[0].turns[0].id, after: 3 });
  assert.equal(threadB.branch, 2);
  assert.equal(threadB.turns.length, 4);
  assert.equal(threadB.hasMoreAfter, true);
  assert.equal(threadB.next.fromTurn, 5);
  assert.equal(threadB.turns.some(turn => turn.inputs[0].includes("方案甲")), false);

  // Requesting an exchange that does not belong to the chosen branch fails clearly.
  assert.throws(() => readWorkspaceThread(root, { id: `${archive.id}:0:a3`, branch: 2 }));

  // Orphan exchange in a multi-branch archive stays isolated (branch: 0) instead of stitching sibling branches or marking branch 1 current.
  const files = new MessageFiles(join(root, ".pbot/messages"), "antigravity");
  const current = files.read(archive.id);
  const orphanId = `${archive.id}:0:orphan1`;
  files.save({
    ...current,
    exchanges: [
      ...current.exchanges,
      {
        id: orphanId,
        entryIds: ["orphan1"],
        inputs: ["孤立观察记录"],
        assistant: "仅孤立节点",
        from: "2026-12-10T04:00:00.000Z",
        to: "2026-12-10T04:01:00.000Z",
        completed: true,
      },
    ],
  });
  const orphanThread = readWorkspaceThread(root, { id: orphanId });
  assert.equal(orphanThread.unbranched, true);
  assert.equal(orphanThread.branch, 0);
  assert.equal(orphanThread.branchTurns, 1);
  assert.equal(orphanThread.turns.length, 1);
  assert.equal(orphanThread.turns[0].id, orphanId);
  assert.equal(orphanThread.branchesSummary?.length, 2);
});

test("queryless docs listing ranks across more than 200 files by mtime rather than lexicographic prefix", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-search-manydocs-")));
  t.after(() => rm(root, { recursive: true, force: true }));

  await mkdir(join(root, ".pbot"), { recursive: true });
  await mkdir(join(root, "docs"), { recursive: true });
  await writeFile(join(root, ".pbot/config.json"), JSON.stringify({ enabled: true, search: { engine: "lexical" } }));

  const { utimes } = await import("node:fs/promises");
  const older = new Date("2026-10-01T00:00:00.000Z");
  for (let i = 0; i < 205; i++) {
    const file = join(root, "docs", `a-${String(i).padStart(3, "0")}.md`);
    await writeFile(file, `# Old ${i}\n`);
    await utimes(file, older, older);
  }
  const newest = join(root, "docs", "z-newest.md");
  await writeFile(newest, "# Newest Doc\n");

  const listed = await searchWorkspace(root, { scope: "docs", limit: 5 });
  assert.equal(listed.docs.items[0].path, "docs/z-newest.md");
});

test("createWorkspaceSearch supports pluggable custom sources and custom conversation backends", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-search-ext-")));
  t.after(() => rm(root, { recursive: true, force: true }));

  const customSearch = createWorkspaceSearch({
    docs: {
      key: "docs",
      async search() {
        return {
          group: { total: 1, truncated: false, items: [{ path: "custom.md", title: "Custom", snippet: "ok", updatedAt: "2026-12-18T00:00:00.000Z" }] },
          engine: "node",
          warnings: [],
        };
      },
    },
    conversations: {
      key: "conversations",
      async search() {
        return {
          group: { totalSessions: 0, totalExchanges: 0, truncated: false, items: [] },
          engine: "lexical",
          warnings: ["custom backend notice"],
        };
      },
    },
  });

  const result = await customSearch(root, { query: "test" });
  assert.equal(result.docs.total, 1);
  assert.equal(result.summary.engines.docs, "node");
  assert.equal(result.summary.engines.messages, "lexical");
  assert.deepEqual(result.summary.warnings, ["custom backend notice"]);
});

test("nearby terms outrank scattered mentions, and the preview locates the strongest line", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pbot-search-span-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, ".pbot"));
  await writeFile(join(root, ".pbot/config.json"), JSON.stringify({ enabled: true, search: { engine: "lexical" } }));
  const scattered = "Orion\nrelease\nchecklist";
  await writeFile(join(root, "a.md"), scattered);
  await writeFile(join(root, "b.md"), "Orion " + "x".repeat(320) + " release checklist");
  await writeFile(join(root, "c.md"), "# Runbook\n" + scattered + "\nOrion: release checklist [manual](https://example.org/manual)");
  for (const [sessionId, answer] of [["list", scattered], ["near", "Orion: release checklist"]]) {
    saveSession(root, "pi", { sessionId, name: "", branches: [[{
      entryIds: ["request"], inputs: ["Check the steps"], assistant: answer, completed: true,
      from: "2026-12-01T09:00:00Z", to: "2026-12-01T09:01:00Z",
    }]] });
  }
  const result = await searchWorkspace(root, { query: "Orion release checklist", limit: 1 });
  assert.equal(result.docs.total, 3);
  const [doc] = result.docs.items;
  assert.equal(doc.path, "c.md");
  assert.equal(doc.line, 5);
  assert.equal(doc.snippet, "Orion: release checklist manual");
  assert.equal(result.conversations.items[0].id, "pi-01-near");
  const label = await searchWorkspace(root, { query: "manual" });
  assert.equal(label.docs.items[0].snippet, "Orion: release checklist manual");
  const destination = await searchWorkspace(root, { query: "example.org" });
  assert.ok(destination.docs.items[0].snippet.includes("example.org"));
  const literal = await searchWorkspace(root, { query: "example.org/manual", exact: true });
  assert.ok(literal.docs.items[0].snippet.includes("example.org/manual"));
});
