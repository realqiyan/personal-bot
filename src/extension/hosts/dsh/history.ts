import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { SessionEvent } from "@deepseek-ai/dsh-session";
import type { HistoryCapture } from "../../../model/plugin-host.js";
import { recordHistoryCapture } from "../../../services/history/history-capture.js";
import { finalDshAnswer } from "../../../integrations/hosts/dsh/messages.js";

type Question = Extract<SessionEvent, { type: "user/message" }>;

function userMessageText(content: Question["data"]["content"]): string {
  return content.flatMap(block => block.type === "text" ? [block.text] :
    block.type === "image" ? ["[图片 " + (block.attachment.name ?? block.attachment.attachmentId) + "]"] :
      block.type === "file" ? ["[附件 " + (block.attachment.name ?? block.attachment.attachmentId) + "]"] : []).join("\n");
}

/** Capture root-session raw Q&A exchanges into .pbot/history/raw/. Summaries run on explicit trigger. */
export function registerDshHistoryEvents(ctx: Context, agent: Agent, root: string) {
  let final = false;
  let lastAnswer = "";
  let lastAnswerTime: string | undefined;

  // The archive serializes writes per host. Its latest operation includes all earlier events.
  let lastWrite: Promise<void> | undefined;
  function capture(observation: HistoryCapture) {
    lastWrite = recordHistoryCapture(root, "dsh", observation).catch(error => {
      ctx.logger.warn(`历史归档失败：${error}`);
    });
  }
  ctx.on("session/flush", session => session === agent.session ? lastWrite : undefined);
  ctx.effect(() => () => lastWrite);
  ctx.on("session/event", (session, event) => {
    if (session !== agent.session) return;
    if (event.type === "turn/start") {
      final = false;
      lastAnswer = "";
      lastAnswerTime = undefined;
    }
    if (event.type === "user/message" && event.data.source.kind === "user") {
      const text = userMessageText(event.data.content).trim();
      if (text) {
        capture({ kind: "input", sessionId: agent.id, text, timestamp: new Date(event.time).toISOString() });
      }
    }
    if (event.type === "assistant/message") {
      const completeText = finalDshAnswer(event).trim();
      final = Boolean(completeText);
      const body = completeText || event.data.message.content.filter(block => block.type === "text").map(block => block.text).join("\n").trim();
      if (body) {
        lastAnswer = body;
        lastAnswerTime = new Date(event.time).toISOString();
      }
    }
    if (event.type === "turn/end" && lastAnswer) {
      const completed = event.data.reason.kind === "completed" && final;
      capture({
        kind: "answer", sessionId: agent.id, assistantText: lastAnswer, completed,
        ...(lastAnswerTime ? { timestamp: lastAnswerTime } : {}),
      });
      lastAnswer = "";
      lastAnswerTime = undefined;
    }
  });
}
