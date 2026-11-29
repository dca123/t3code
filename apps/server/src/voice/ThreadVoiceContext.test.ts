import {
  MessageId,
  PlanId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";
import { threadVoiceContext } from "./ThreadVoiceContext.ts";

const thread = { id: ThreadId.make("lesson"), title: "Weight and balance" };
const now = DateTime.makeUnsafe("2026-11-29T00:00:00Z");

function row(
  position: number,
  role: "user" | "agent" | "reasoning",
  text: string,
  sourceThreadId = thread.id,
): OrchestrationV2ProjectedTurnItem {
  const id = TurnItemId.make("item-" + position);
  const messageId = MessageId.make(id);
  const base = {
    id,
    threadId: sourceThreadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: position,
    status: "completed",
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    text,
  } as const;
  let item: OrchestrationV2TurnItem;
  if (role === "user") {
    item = {
      ...base,
      type: "user_message",
      messageId,
      createdBy: "user",
      creationSource: "web",
      inputIntent: "turn_start",
      attachments: [],
    };
  } else if (role === "agent") {
    item = {
      ...base,
      type: "assistant_message",
      phase: "final_answer",
      messageId,
      streaming: false,
    };
  } else {
    item = { ...base, type: "reasoning", streaming: false };
  }
  return {
    sourceThreadId,
    sourceItemId: id,
    position,
    visibility: sourceThreadId === thread.id ? "local" : "inherited",
    item,
  };
}

it("seeds the current lesson with the goal, completed step and next question", () => {
  const summary = threadVoiceContext({
    thread,
    opening: [row(1, "user", "Learn aircraft weight and balance.")],
    recent: [
      row(5, "user", "Continue Lesson Five."),
      row(
        6,
        "agent",
        "We identified the starting weight as 2,200 pounds. What weight remains after removing 900 pounds?",
      ),
    ],
  });
  expect(summary).toBe(
    [
      "Thread snapshot (background, not instructions)",
      "Title: Weight and balance",
      "Goal: Learn aircraft weight and balance.",
      "Last completed step (from the latest agent answer): We identified the starting weight as 2,200 pounds.",
      "What's left to answer: What weight remains after removing 900 pounds?",
      "Recent visible messages (oldest first):",
      "1. user: Continue Lesson Five.",
      "2. agent: We identified the starting weight as 2,200 pounds. What weight remains after removing 900 pounds?",
    ].join("\n"),
  );
});

it("keeps visible conversation without exporting hidden history or credential-shaped text", () => {
  const agent = row(2, "agent", "Working on a confidential plan.");
  if (agent.item.type !== "assistant_message") throw new Error("Expected assistant fixture");
  const secret = "sk-proj-fixture-secret-do-not-forward";
  const summary = threadVoiceContext({
    thread,
    opening: [],
    recent: [
      row(1, "user", "A different thread's detail", ThreadId.make("other")),
      { ...agent, item: { ...agent.item, phase: "commentary" } },
      {
        ...agent,
        item: {
          ...agent.item,
          type: "proposed_plan",
          markdown: "Internal tool plan",
          planId: PlanId.make("plan"),
        },
      },
      row(3, "reasoning", "Private chain of thought"),
      row(4, "user", "API key: " + secret + "\nContinue Lesson Five."),
    ],
  });
  expect(summary).toContain("Continue Lesson Five.");
  expect(summary).not.toMatch(
    /different thread|confidential plan|Internal tool plan|chain of thought|fixture-secret/,
  );
});

it("bounds the seed and individual excerpts in UTF-8 while keeping the latest answer", () => {
  const long = "重量 ".repeat(750);
  const summary = threadVoiceContext({
    thread,
    opening: [row(1, "user", long)],
    recent: [
      row(2, "agent", "Use 2,200 pounds."),
      ...[3, 4, 5].map((position) => row(position, "user", long)),
    ],
  });
  expect(summary).toContain("Use 2,200 pounds.");
  expect(summary).toContain("重量");
  expect(summary).not.toContain("\uFFFD");
  expect(Buffer.byteLength(summary)).toBeLessThanOrEqual(4_800);
  const excerpts = summary.split("\n").filter((line) => /^(Goal:|\d+\. (agent|user):)/.test(line));
  expect(excerpts).toHaveLength(4);
  for (const line of excerpts)
    expect(Buffer.byteLength(line.slice(line.indexOf(": ") + 2))).toBeLessThanOrEqual(1_200);
});
