import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { SessionEvent } from "@deepseek-ai/dsh-session";
import type { MessageCapture } from "../../../model/plugin-host.js";
import { recordMessageCapture } from "../../../services/messages/message-capture.js";
import { finalDshAnswer } from "../../../integrations/hosts/dsh/messages.js";

type Question = Extract<SessionEvent, { type: "user/message" }>;

function userMessageText(content: Question["data"]["content"]): string {
  return content.flatMap(block => block.type === "text" ? [block.text] :
    block.type === "image" ? ["[图片 " + (block.attachment.name ?? block.attachment.attachmentId) + "]"] :
      block.type === "file" ? ["[附件 " + (block.attachment.name ?? block.attachment.attachmentId) + "]"] : []).join("\n");
}

function safeIsoTime(time: unknown): string | undefined {
  if (typeof time !== "number" && typeof time !== "string" && !(time instanceof Date)) return undefined;
  const date = new Date(time);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

/** Capture root-session Q&A exchanges into `.pbot/messages/`. */
export function registerDshMessageEvents(ctx: Context, agent: Agent, root: string) {
  let final = false;
  let lastAnswer = "";
  let lastAnswerTime: string | undefined;

  // Serialize per-session writes so session/flush awaits every earlier capture without breaking the chain.
  let writeChain: Promise<void> = Promise.resolve();
  function capture(observation: MessageCapture) {
    writeChain = writeChain.then(async () => {
      try {
        await recordMessageCapture(root, "dsh", observation);
      } catch (error) {
        try { ctx.logger.warn(`消息归档失败：${error}`); } catch { /* Logger failure must not poison writeChain. */ }
      }
    });
  }
  ctx.on("session/flush", session => session === agent.session ? writeChain : undefined);
  ctx.effect(() => () => writeChain);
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
        const timestamp = safeIsoTime(event.time);
        capture({ kind: "input", sessionId: agent.id, text, ...(timestamp ? { timestamp } : {}) });
      }
    }
    if (event.type === "assistant/message") {
      const completeText = finalDshAnswer(event).trim();
      final = Boolean(completeText);
      const body = completeText || event.data.message.content.filter(block => block.type === "text").map(block => block.text).join("\n").trim();
      if (body) {
        lastAnswer = body;
        lastAnswerTime = safeIsoTime(event.time);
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
