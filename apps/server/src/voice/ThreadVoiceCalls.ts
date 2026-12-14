import {
  CommandId,
  EventId,
  MessageId,
  ProviderRequestKind,
  ThreadVoiceError,
  TurnItemId,
  type RunId,
  type ThreadVoiceLogInput,
  type ThreadVoiceReportInput,
  type ThreadVoiceStartInput,
  type ThreadVoiceStartResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Config from "effect/Config";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as GptLiveCall from "./GptLiveCall.ts";
import { LessonCards, lessonCardAppend, requestLessonCard } from "./LessonCards.ts";
import { liveConversation, speakableAppends } from "./LiveConversation.ts";
import * as ThreadVoiceCallLog from "./ThreadVoiceCallLog.ts";
import { threadVoiceContext, openLessonQuestion } from "./ThreadVoiceContext.ts";
import { delegatedSubtraction } from "./VoiceCalculator.ts";
import { checkReply, numericCardKey, spokenNumber } from "./VoiceTutorCheck.ts";

type CallConnection = {
  readonly enabled: boolean;
  readonly start: (
    input: typeof ThreadVoiceStartInput.Type,
  ) => Effect.Effect<typeof ThreadVoiceStartResult.Type, ThreadVoiceError>;
  readonly end: (callId: string) => Effect.Effect<void>;
  readonly report: (input: typeof ThreadVoiceReportInput.Type) => Effect.Effect<void>;
  readonly readLog: (
    input: typeof ThreadVoiceLogInput.Type,
  ) => Effect.Effect<string | null, ThreadVoiceError>;
};

export class ThreadVoiceCalls extends Context.Service<
  ThreadVoiceCalls,
  {
    readonly connection: Effect.Effect<CallConnection, never, Scope.Scope>;
  }
>()("t3/voice/ThreadVoiceCalls") {}

export const disabledConnection: CallConnection = {
  enabled: false,
  start: () => Effect.fail(new ThreadVoiceError({ reason: "disabled" })),
  end: () => Effect.void,
  report: () => Effect.void,
  readLog: () => Effect.succeed(null),
};
export const layerDisabled = Layer.succeed(ThreadVoiceCalls, {
  connection: Effect.succeed(disabledConnection),
});

type LiveEvent = ReturnType<ReturnType<typeof liveConversation>["receive"]>;
type Answer = {
  readonly text: string;
  readonly card: { readonly id: TurnItemId; readonly text: string } | null;
};
type Completion = { readonly type: "completion"; readonly epoch: number; readonly answer: Answer };
type Exercise = { readonly type: "exercise"; readonly card: NonNullable<Answer["card"]> };
type Approval = { readonly type: "approval"; readonly id: string };
type Correction = { readonly type: "correction"; readonly turn: number; readonly text: string };
const isApproval = Schema.is(ProviderRequestKind);
const emptyAnswer: Answer = { text: "", card: null };

const make = Effect.gen(function* () {
  const logs = yield* ThreadVoiceCallLog.ThreadVoiceCallLog;
  const readLog: CallConnection["readLog"] = (input) =>
    logs.read(input).pipe(Effect.mapError(GptLiveCall.connectionFailure));
  const enabled = yield* Config.Boolean("T3CODE_EXPERIMENTAL_THREAD_VOICE").pipe(
    Config.withDefault(false),
    Effect.orElseSucceed(() => false),
  );
  if (!enabled)
    return ThreadVoiceCalls.of({ connection: Effect.succeed({ ...disabledConnection, readLog }) });
  const threads = yield* ThreadManagement.ThreadManagementService;
  const events = yield* EventSink.EventSinkV2;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const random = yield* SecureRandom.SecureRandom;
  const lessonCards = yield* LessonCards;
  // Experimental: a classifier key file turns on checking the voice's verdicts against the card.
  const tutorCheckKeyPath = yield* Config.String("T3CODE_VOICE_TUTOR_CHECK_KEY_PATH").pipe(
    Config.withDefault(""),
    Effect.orElseSucceed(() => ""),
  );
  const fileContext = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | SecureRandom.SecureRandom
  >();
  let reserved = false;

  const runCall = Effect.fn("ThreadVoiceCalls.run")(function* (
    input: typeof ThreadVoiceStartInput.Type,
    thread: NonNullable<Effect.Success<ReturnType<typeof threads.getThreadShell>>>,
    ready: Deferred.Deferred<typeof ThreadVoiceStartResult.Type, ThreadVoiceError>,
  ) {
    yield* Effect.annotateCurrentSpan({ callId: input.callId, threadId: input.threadId });
    const afterSequence = yield* orchestrator
      .getThreadEventSequence(input.threadId)
      .pipe(Effect.mapError(GptLiveCall.connectionFailure));
    const recent = yield* threads
      .getTimelinePage(input.threadId, {
        view: "messages",
        beforePosition: Number.POSITIVE_INFINITY,
        limit: 12,
      })
      .pipe(Effect.mapError(GptLiveCall.connectionFailure));
    const opening =
      recent.hasEarlier && thread.goal == null
        ? (yield* threads
            .getTimelinePage(input.threadId, { view: "messages", limit: 8 })
            .pipe(Effect.mapError(GptLiveCall.connectionFailure))).items
        : recent.items;

    const context = threadVoiceContext({ thread, opening, recent: recent.items });
    const openQuestion = openLessonQuestion({ thread, recent: recent.items });
    const log = yield* logs.open(input).pipe(Effect.mapError(GptLiveCall.connectionFailure));
    const conversation = liveConversation();
    const pending = yield* Queue.bounded<LiveEvent | Completion | Approval | Exercise | Correction>(
      128,
    );
    const tutorCheckKey =
      lessonCards === null || !tutorCheckKeyPath
        ? ""
        : yield* Context.get(fileContext, FileSystem.FileSystem)
            .readFileString(tutorCheckKeyPath)
            .pipe(
              Effect.map((key) => key.trim()),
              Effect.catch(() =>
                Effect.logWarning("Voice tutor check key is unreadable").pipe(Effect.as("")),
              ),
            );
    let lessonKey: ReturnType<typeof numericCardKey> = null;
    let learnerTurn = 0;
    let attempt: { turn: number; text: string; value: number } | null = null;
    const scope = yield* Scope.Scope;
    let active: { delegationId: string; generation: number; epoch: number } | null = null;
    const started = new Map<string, DateTime.Utc>();
    const announcedApprovals = new Set<string>();
    const appendedCards = new Set<TurnItemId>();

    let epoch = 0;
    const target = { projectId: thread.projectId, threadId: input.threadId };

    const record = Effect.fn("ThreadVoiceCalls.recordTranscript")(function* (event: {
      id: MessageId;
      role: "user" | "assistant";
      text: string;
      complete: boolean;
    }) {
      const now = yield* DateTime.now;
      const messageId = event.id;
      const createdAt = started.get(messageId) ?? now;
      if (event.complete) started.delete(messageId);
      else started.set(messageId, createdAt);
      const transcript = {
        threadId: input.threadId,
        runId: null,
        nodeId: null,
        text: event.text,
        attachments: [],
        updatedAt: now,
      } as const;
      const provenance = { createdBy: "system", creationSource: "server" } as const;
      yield* events
        .write({
          events: [
            {
              type: "message.updated",
              id: EventId.make(yield* random.uuidV4()),
              threadId: input.threadId,

              occurredAt: now,
              payload: {
                ...transcript,
                ...provenance,
                id: messageId,
                role: event.role,
                streaming: false,
                createdAt,
              },
            },
            {
              type: "turn-item.updated",
              id: EventId.make(yield* random.uuidV4()),
              threadId: input.threadId,
              occurredAt: now,
              payload: {
                ...transcript,
                id: TurnItemId.make(messageId),
                messageId,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 0,
                status: "completed",
                title: null,
                startedAt: createdAt,
                completedAt: now,
                ...(event.role === "user"
                  ? { type: "user_message", inputIntent: "turn_start", ...provenance }
                  : { type: "assistant_message", streaming: false }),
              },
            },
          ],
        })
        .pipe(Effect.mapError(GptLiveCall.connectionFailure));
    });

    yield* record({
      id: MessageId.make(`voice-call:${input.callId}`),
      role: "assistant",
      text: "Voice call",
      complete: true,
    });
    const offer = yield* GptLiveCall.open(input.sdp, context).pipe(
      Effect.provideContext(fileContext),
    );
    yield* Deferred.succeed(ready, { sdp: offer.sdp });
    yield* Effect.logDebug("Thread voice call created");
    const live = yield* offer.connect((frame) => log({ direction: "sent", frame }));
    yield* log({ direction: "local", event: "connected" });
    yield* Effect.logDebug("Thread voice call connected");

    const reply = Effect.fn("ThreadVoiceCalls.finalAnswer")(function* (runId: RunId) {
      const { run } = yield* threads.waitForThread({ ...target, runId, timeoutMs: 86_400_000 });
      if (run?.status !== "completed") return emptyAnswer;
      const records = yield* threads.getThreadRecords(input.threadId, ["messages", "turnItems"], {
        messageRunIds: [run.id],
        turnItemRunIds: [run.id],
        turnItemTypes: ["assistant_message"],
      });
      const last = records.turnItems
        .filter(
          (item) =>
            item.type === "assistant_message" &&
            item.status === "completed" &&
            item.delivery !== "async" &&
            (item.phase === undefined || item.phase === "final_answer"),
        )
        .toSorted((a, b) => b.ordinal - a.ordinal)[0];
      if (last?.type !== "assistant_message") return emptyAnswer;
      const message = records.messages.find((message) => message.id === last.messageId);
      const card = lessonCards?.get(input.threadId, last.id);
      return {
        text: message?.text ?? last.text,
        card: card == null ? null : { id: last.id, text: card },
      };
    });

    const appendExercise = Effect.fn("ThreadVoiceCalls.appendExercise")(function* (
      card: NonNullable<Answer["card"]>,
    ) {
      if (appendedCards.has(card.id)) return;

      yield* live
        .write(lessonCardAppend(card.text))
        .pipe(Effect.mapError(GptLiveCall.connectionFailure));
      yield* log({ direction: "local", event: "card-sent", cardId: card.id });
      appendedCards.add(card.id);
      lessonKey = numericCardKey(card.text);
      yield* Effect.logDebug("Thread voice sent a lesson card");
    });

    const speak = Effect.fn("ThreadVoiceCalls.speak")(function* (
      delegationId: string | null,
      generation: number,
      finalAnswer: string,
    ) {
      const appends = speakableAppends({
        delegationId,
        generation,
        currentGeneration: conversation.generation(),
        finalAnswer,
      });
      for (const append of appends) {
        if (generation !== conversation.generation()) break;
        yield* live.write(append).pipe(Effect.mapError(GptLiveCall.connectionFailure));
      }
      if (appends.length > 0)
        yield* Effect.logDebug("Thread voice appended speech", { chunks: appends.length });
    });

    // GPT-Live on the subscription route ignores speech appended before the learner speaks.
    const requestCard = Effect.fn("ThreadVoiceCalls.requestCard")(function* () {
      if (openQuestion === null || lessonCards === null) return;
      const id = `voice-card-request:${input.callId}`;
      yield* threads
        .sendToThread({
          ...target,
          commandId: CommandId.make(id),
          messageId: MessageId.make(id),
          text: requestLessonCard(openQuestion),
          attachments: [],
          mode: "queue",
          createdBy: "system",
          creationSource: "server",
        })
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("Thread voice lesson card request failed", { failure: error._tag }),
          ),
          Effect.forkIn(scope),
        );
    });

    const submit = Effect.fn("ThreadVoiceCalls.submit")(function* (
      handoff: Extract<LiveEvent, { type: "delegation" }>,
    ) {
      const id = `${input.callId}:${handoff.id}`;
      const sent = yield* threads
        .sendToThread({
          ...target,
          commandId: CommandId.make(`voice-handoff:${id}`),
          messageId: MessageId.make(`voice-handoff:${id}`),
          text: handoff.prompt,
          attachments: [],
          mode: "auto",
          createdBy: "user",
          creationSource: "server",
        })
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("Thread voice handoff failed", { failure: error._tag }).pipe(
              Effect.as(null),
            ),
          ),
        );
      if (sent === null) {
        yield* record({
          id: MessageId.make(`voice-handoff-failed:${id}`),
          role: "user",
          text: handoff.request,
          complete: true,
        });
        yield* speak(handoff.id, handoff.generation, "I couldn't reach the thread's agent.");
        return;
      }
      const runId = sent.run.id;
      const turnEpoch = ++epoch;
      active = { delegationId: handoff.id, generation: handoff.generation, epoch: turnEpoch };
      yield* Effect.logDebug("Thread voice input delivered", { delivery: sent.delivery });
      yield* reply(runId).pipe(
        Effect.orElseSucceed(() => emptyAnswer),
        Effect.flatMap((answer) =>
          Queue.offer(pending, { type: "completion", epoch: turnEpoch, answer }),
        ),
        Effect.forkIn(scope),
      );
    });

    // Runs after the reply was heard: it repairs a wrong verdict, it can't prevent one.
    const checkVerdict = Effect.fn("ThreadVoiceCalls.checkVerdict")(function* (reply: string) {
      const learner = attempt;
      const key = lessonKey;
      attempt = null;
      if (learner === null || key === null) return;
      yield* Effect.tryPromise({
        try: (signal) =>
          checkReply({
            key: tutorCheckKey,
            question: key.question,
            correct: learner.value === key.value,
            learner: learner.text,
            value: learner.value,
            reply,
            signal,
          }),
        catch: () => "verifier-request-failed" as const,
      }).pipe(
        Effect.timeoutOption("2 seconds"),
        Effect.flatMap((result) => {
          const verdict = result._tag === "Some" ? result.value : ({ type: "timeout" } as const);
          return Effect.logInfo("Voice tutor checked reply", { verdict: verdict.type }).pipe(
            Effect.andThen(
              verdict.type === "correction"
                ? Queue.offer(pending, {
                    type: "correction",
                    turn: learner.turn,
                    text: verdict.text,
                  })
                : Effect.void,
            ),
          );
        }),
        Effect.catch(() => Effect.logWarning("Voice tutor check unavailable")),
        Effect.forkIn(scope),
      );
    });

    const readFrames = Effect.gen(function* () {
      while (true) {
        const frames = yield* live.reader.pull.pipe(Effect.mapError(GptLiveCall.connectionFailure));
        for (const frame of frames) {
          yield* log({ direction: "received", frame });
          const event = conversation.receive(frame);
          if (event.type !== "ignore") yield* Queue.offer(pending, event);
        }
      }
    });
    const watchApprovals = Effect.gen(function* () {
      const { runtimeRequests } = yield* threads.getThreadRecords(input.threadId, [
        "runtimeRequests",
      ]);
      for (const request of runtimeRequests) {
        if (request.status === "pending" && isApproval(request.kind))
          yield* Queue.offer(pending, { type: "approval", id: request.id });
      }
      yield* orchestrator
        .streamStoredEventsFrom({
          threadId: input.threadId,
          afterSequence,
          eventType: "runtime-request.updated",
        })
        .pipe(
          Stream.runForEach(({ event }) =>
            event.type === "runtime-request.updated" &&
            event.payload.status === "pending" &&
            isApproval(event.payload.kind)
              ? Queue.offer(pending, { type: "approval", id: event.payload.id })
              : Effect.void,
          ),
        );
    });
    yield* watchApprovals.pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not watch for voice call approvals", { failure: error._tag }),
      ),
      Effect.forkIn(scope),
    );
    if (lessonCards !== null) {
      yield* orchestrator
        .streamStoredEventsFrom({
          threadId: input.threadId,
          afterSequence,
          eventType: "run.updated",
        })
        .pipe(
          Stream.runForEach(({ event }) => {
            if (event.type !== "run.updated" || event.payload.status !== "completed")
              return Effect.void;
            return reply(event.payload.id).pipe(
              Effect.orElseSucceed(() => emptyAnswer),
              Effect.flatMap(({ card }) =>
                card === null
                  ? Effect.void
                  : Queue.offer(pending, { type: "exercise", card }).pipe(Effect.asVoid),
              ),
            );
          }),
          Effect.forkIn(scope),
        );
    }
    const handleEvents = Effect.gen(function* () {
      let cardRequested = false;
      while (true) {
        const event = yield* Queue.take(pending);
        switch (event.type) {
          case "started":
            if (!cardRequested) {
              cardRequested = true;
              yield* requestCard();
            }
            break;
          case "closed":
            return;
          case "ignore":
            break;
          case "ack":
            yield* Effect.logDebug("Thread voice speakable append acknowledged");
            break;
          case "context-ack":
            yield* Effect.logDebug("Thread voice context append acknowledged");
            break;
          case "transcript": {
            if (!event.text) break;
            if (tutorCheckKey && event.role === "user") {
              learnerTurn += 1;
              const value = event.complete ? spokenNumber(event.text) : null;
              attempt = value === null ? null : { turn: learnerTurn, text: event.text, value };
            }
            if (tutorCheckKey && event.role === "assistant" && event.complete)
              yield* checkVerdict(event.text);

            yield* record({ ...event, id: MessageId.make(`voice:${input.callId}:${event.id}`) });
            break;
          }
          case "delegation": {
            yield* Effect.logDebug("Thread voice received a handoff");
            const calculation = delegatedSubtraction(event.request);
            if (calculation === null) yield* submit(event);
            else yield* speak(event.id, event.generation, calculation);
            break;
          }
          case "approval": {
            if (announcedApprovals.has(event.id)) break;
            announcedApprovals.add(event.id);
            yield* speak(
              null,
              conversation.generation(),
              "The agent needs your approval in the thread.",
            );
            break;
          }
          case "completion": {
            if (active === null || active.epoch !== event.epoch) break;
            const { delegationId, generation } = active;
            active = null;
            if (generation !== conversation.generation()) break;
            if (event.answer.card !== null) yield* appendExercise(event.answer.card);
            yield* speak(delegationId, generation, event.answer.text);
            break;
          }
          case "exercise": {
            yield* appendExercise(event.card);
            break;
          }
          case "correction": {
            // The learner has moved on; correcting an older answer would interrupt them.
            if (event.turn !== learnerTurn) {
              yield* Effect.logInfo("Voice tutor dropped a stale correction");
              break;
            }
            yield* speak(null, conversation.generation(), event.text);
            yield* log({ direction: "local", event: "tutor-correction" });
            break;
          }
        }
      }
    });
    yield* Effect.raceFirst(readFrames, handleEvents);
  });

  const connection = Effect.gen(function* () {
    const owner = yield* Scope.Scope;
    let current: { id: string; scope: Scope.Closeable } | null = null;
    const start: CallConnection["start"] = Effect.fn("ThreadVoiceCalls.start")(function* (input) {
      if (!enabled) return yield* new ThreadVoiceError({ reason: "disabled" });
      yield* Effect.annotateCurrentSpan({ callId: input.callId, threadId: input.threadId });
      const thread = yield* threads
        .getThreadShell(input.threadId)
        .pipe(Effect.mapError(GptLiveCall.connectionFailure));
      if (thread === null || thread.deletedAt !== null || thread.archivedAt !== null) {
        return yield* new ThreadVoiceError({ reason: "thread-unavailable" });
      }
      const ready = yield* Deferred.make<typeof ThreadVoiceStartResult.Type, ThreadVoiceError>();
      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          if (current !== null || reserved) return yield* new ThreadVoiceError({ reason: "busy" });
          const scope = yield* Scope.fork(owner);
          reserved = true;
          current = { id: input.callId, scope };
          const release = Effect.sync(() => {
            current = null;
            reserved = false;
          });
          yield* runCall(input, thread, ready).pipe(
            Effect.scoped,

            Effect.onExit((exit) => {
              let reason = "upstream-failed";
              if (Exit.isSuccess(exit)) reason = "upstream-ended";
              else if (Cause.hasInterruptsOnly(exit.cause)) reason = "cancelled";
              return Effect.withSpan(
                Deferred.complete(
                  ready,
                  Exit.isFailure(exit)
                    ? Effect.failCause(exit.cause)
                    : Effect.fail(GptLiveCall.connectionFailure()),
                ),
                "ThreadVoiceCalls.finished",
                { attributes: { callId: input.callId, threadId: input.threadId, reason } },
              );
            }),
            Effect.ensuring(release),
            Effect.interruptible,
            Effect.forkIn(scope, { startImmediately: true }),
          );
        }),
      );
      return yield* Deferred.await(ready);
    });
    const end = Effect.fn("ThreadVoiceCalls.end")(function* (callId: string) {
      yield* Effect.annotateCurrentSpan({ callId });
      if (current?.id === callId) yield* Scope.close(current.scope, Exit.void);
    });
    const report: CallConnection["report"] = Effect.fn("ThreadVoiceCalls.report")(function* ({
      callId,
      threadId,
      observation: { _tag, ...fields },
    }) {
      yield* Effect.annotateCurrentSpan({ callId, threadId, observation: _tag, ...fields });
    });
    return { enabled, start, end, report, readLog };
  });
  return ThreadVoiceCalls.of({ connection });
});

export const layer = Layer.effect(ThreadVoiceCalls, make);
