import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { recordMessageCapture } from "../../../services/messages/message-capture.js";
import type { Lifecycle } from "./lifecycle.js";

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap(block => block?.type === "text" ? [String(block.text)] : block?.type === "image" ? ["[图片]"] : []).join("\n");
}

/** Persist a user prompt after `before_agent_start` context preparation succeeds. */
export async function capturePiUserInput(
  instance: { root: string; features: { messages: boolean } },
  sessionId: string,
  prompt: string,
  images: unknown,
): Promise<void> {
  if (!instance.features.messages) return;
  const text = [prompt.trim(), messageText(images).trim()].filter(Boolean).join("\n");
  if (!text) return;
  try {
    await recordMessageCapture(instance.root, "pi", {
      kind: "input",
      sessionId,
      text,
    });
  } catch (error) { console.warn(`[personal-bot] 消息归档失败：${error}`); }
}

/** Capture main-session assistant replies into `.pbot/messages/`. */
export function registerMessageEvents(pi: ExtensionAPI, lifecycle: Lifecycle) {
  pi.on("agent_end", async (event, ctx) => {
    const instance = lifecycle.active;
    if (!instance || !instance.features.messages) return;
    const assistant = [...event.messages].reverse().find(message => message.role === "assistant");
    if (!assistant || !("content" in assistant)) return;
    const text = messageText(assistant.content).trim();
    if (!text) return;
    const completed = "stopReason" in assistant && assistant.stopReason === "stop" &&
      !(Array.isArray(assistant.content) && assistant.content.some(block => block.type === "toolCall"));
    try {
      await recordMessageCapture(instance.root, "pi", {
        kind: "answer",
        sessionId: ctx.sessionManager.getSessionId(),
        assistantText: text,
        completed,
      });
    } catch (error) { console.warn(`[personal-bot] 消息归档失败：${error}`); }
  });
}
