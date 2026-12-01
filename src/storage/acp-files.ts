import { isAbsolute } from "node:path";
import { object } from "../common/json.js";
import { isAcpBackend, isOneOf, requireThat } from "../common/validation.js";
import { fileId } from "./file-access.js";
import { acpAnswerStates, acpElicitationActions, acpPermissionPolicies, isAcpElicitationValue } from "../model/acp.js";
import type { AcpAnswer, AcpInput, AcpInteraction, AcpInteractionReply, AcpSessionReference } from "../model/acp.js";
import type { AgentAcpConfig } from "../model/agent.js";

const text = (value: unknown): value is string => typeof value === "string" && value.length > 0 && !value.includes("\0");

export function acpConfig(value: unknown): AgentAcpConfig {
  requireThat(object(value) && isAcpBackend(value.backend) &&
    text(value.command) && isAbsolute(value.command) &&
    Array.isArray(value.args) && value.args.every(arg => typeof arg === "string" && !arg.includes("\0")), "ACP 启动配置无效。");
  if (value.env !== undefined) {
    requireThat(object(value.env) && Object.entries(value.env).every(([k, v]) => text(k) && typeof v === "string" && !v.includes("\0")), "ACP 环境变量配置无效。");
  }
  requireThat(value.permission === undefined || isOneOf(value.permission, acpPermissionPolicies), "ACP 权限策略无效。");
  return value as unknown as AgentAcpConfig;
}

export function acpReference(value: unknown): AcpSessionReference {
  requireThat(object(value) && value.host === "acp" && (value.sessionId === null || text(value.sessionId)), "ACP 会话引用无效。");
  acpConfig(value);
  const capabilities = value.capabilities;
  if (capabilities !== undefined) {
    requireThat(object(capabilities) &&
      ["resume", "load", "close"].every(key => typeof capabilities[key] === "boolean"), "ACP 会话能力无效。");
  }
  return value as unknown as AcpSessionReference;
}

export function acpInput(value: unknown): AcpInput {
  requireThat(object(value) && text(value.generation) && text(value.requestId), "ACP 输入关联无效。");
  fileId(value.requestId);
  return value as unknown as AcpInput;
}

export function acpAnswer(value: unknown): AcpAnswer {
  acpInput(value);
  requireThat(object(value) && typeof value.answer === "string" && isOneOf(value.state, acpAnswerStates) &&
    (value.error === undefined || typeof value.error === "string"), "ACP 最终回答无效。");
  return value as unknown as AcpAnswer;
}

export function acpInteraction(value: unknown): AcpInteraction {
  acpInput(value);
  requireThat(object(value) && (value.cycleId === undefined || text(value.cycleId)), "ACP 交互请求无效。");
  if (value.kind === "permission") {
    requireThat(typeof value.description === "string" && Array.isArray(value.options) && value.options.every(option =>
      object(option) && text(option.optionId) && text(option.name) && isOneOf(option.kind, ["allow_once", "allow_always", "reject_once", "reject_always"])), "ACP 确认请求无效。");
    return value as unknown as AcpInteraction;
  }
  if (value.kind === "form") {
    requireThat(typeof value.message === "string" && object(value.schema), "ACP 表单交互请求缺少有效 schema。");
    return value as unknown as AcpInteraction;
  }
  requireThat(value.kind === "url" && typeof value.message === "string" && text(value.url), "ACP URL 交互请求无效。");
  return value as unknown as AcpInteraction;
}

export function acpInteractionReply(value: unknown): AcpInteractionReply {
  acpInput(value);
  requireThat(object(value), "ACP 交互答复无效。");
  if (value.kind === "permission") {
    requireThat(value.optionId === null || text(value.optionId), "ACP 确认答复无效。");
    return value as unknown as AcpInteractionReply;
  }
  if (value.kind === "form") {
    requireThat(isOneOf(value.action, acpElicitationActions), "ACP 表单答复 action 无效。");
    if (value.content !== undefined) {
      requireThat(value.action === "accept" && object(value.content) &&
        Object.values(value.content).every(isAcpElicitationValue), "ACP 表单答复 content 无效。");
    }
    return value as unknown as AcpInteractionReply;
  }
  requireThat(value.kind === "url" && isOneOf(value.action, acpElicitationActions), "ACP URL 交互答复无效。");
  return value as unknown as AcpInteractionReply;
}
