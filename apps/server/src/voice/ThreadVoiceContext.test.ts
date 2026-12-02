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
import { threadVoiceContext, threadVoiceOpening } from "./ThreadVoiceContext.ts";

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

it("seeds the lesson without giving the voice the agent's exercise", () => {
  const summary = threadVoiceContext({
    thread,
    opening: [row(1, "user", "Learn aircraft weight and balance. Pose 1,500 minus 200.")],
    recent: [
      row(5, "user", "Was the earlier answer 1,300 pounds?"),
      row(
        6,
        "agent",
        "In Lesson Five we identified the starting weight: 2,200 pounds. What weight remains after removing 900 pounds?",
      ),
    ],
  });
  expect(summary).toContain("Title: Weight and balance");
  expect(summary).toContain("Goal: Learn aircraft weight and balance.");
  expect(summary).toContain("In Lesson Five we identified the starting weight");
  expect(summary).toContain("The agent has an open question");
  expect(summary).toMatch(/User sent a message\.[\s\S]*Agent asked a question\./u);
  expect(summary).not.toMatch(/\d|What weight remains|Was the earlier answer/u);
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
  expect(summary).toContain("User sent a message.");
  expect(summary).not.toMatch(
    /different thread|confidential plan|Internal tool plan|chain of thought|fixture-secret/,
  );
});

it("bounds the topic excerpts in UTF-8 without repeating the agent's answer", () => {
  const long = "重量 ".repeat(750);
  const summary = threadVoiceContext({
    thread,
    opening: [row(1, "user", long)],
    recent: [
      row(2, "agent", "Use 2,200 pounds."),
      ...[3, 4, 5].map((position) => row(position, "user", long)),
    ],
  });
  expect(summary).not.toContain("2,200 pounds");
  expect(summary).toContain("重量");
  expect(summary).not.toContain("\uFFFD");
  expect(Buffer.byteLength(summary)).toBeLessThanOrEqual(1_200);
});

it("opens with the latest question verbatim, without the previous answer or voice lines", () => {
  const voice = row(4, "agent", "Where would you like to go next?");
  if (voice.item.type !== "assistant_message") throw new Error("Expected assistant fixture");
  const question = "At 1,320 pounds, what's the forward limit?";
  const recent = [
    row(2, "agent", "The answer to the last one is 95.97 inches. Use the next chart."),
    row(3, "agent", `Use the next chart. **${question}**`),
    { ...voice, item: { ...voice.item, messageId: MessageId.make("voice:call:line-1") } },
  ];
  expect(threadVoiceOpening({ thread, recent })).toEqual({ speech: `Hi. ${question}`, question });
  expect(
    threadVoiceOpening({ thread, recent: [...recent, row(5, "user", "I'm done for today.")] }),
  ).toEqual({
    speech: "Hi. Shall we pick up Weight and balance?",
    question: null,
  });
});
