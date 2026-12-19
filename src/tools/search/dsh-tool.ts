import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { dshParameters, dshOutputSchema } from "../../integrations/hosts/dsh/schema.js";
import { requireThat } from "../../common/validation.js";
import { schema } from "../../common/schema.js";
import { json } from "../../common/json.js";
import type { WorkspaceSearchResult, WorkspaceThreadResult } from "../../model/search.js";
import {
  searchDescription,
  searchInput,
  searchParameters,
  searchResultSchema,
  threadDescription,
  threadInput,
  threadParameters,
  threadResultSchema,
} from "./contract.js";
import { executeSearch, executeThread } from "./actions.js";
import { renderSearchMarkdown, renderThreadMarkdown } from "./render.js";

export function registerDshSearchTools(
  ctx: Context,
  agent: Agent,
  root: string,
  includeMessages: boolean,
  lifetime: AbortSignal,
  check: () => void,
) {
  const validSearch = schema(searchResultSchema);
  ctx.tools.register({
    name: "workspace_search",
    description: searchDescription(includeMessages),
    parameters: dshParameters(searchParameters),
    output: {
      schema: dshOutputSchema(searchResultSchema),
      render: (_args, value) => [{ type: "text", text: renderSearchMarkdown(value as unknown as WorkspaceSearchResult) }],
    },
    async execute(value, exec) {
      check();
      requireThat(exec.agent === agent, "搜索工具不属于当前会话。");
      const signal = AbortSignal.any([exec.signal, lifetime]);
      const result = await executeSearch(root, searchInput(value), { includeMessages }, signal);
      check();
      signal.throwIfAborted();
      requireThat(validSearch(result), "搜索输出不符合契约。");
      return json(result);
    },
  });

  if (includeMessages) {
    const validThread = schema(threadResultSchema);
    ctx.tools.register({
      name: "workspace_thread",
      description: threadDescription,
      parameters: dshParameters(threadParameters),
      output: {
        schema: dshOutputSchema(threadResultSchema),
        render: (_args, value) => [{ type: "text", text: renderThreadMarkdown(value as unknown as WorkspaceThreadResult) }],
      },
      async execute(value, exec) {
        check();
        requireThat(exec.agent === agent, "对话回读工具不属于当前会话。");
        const signal = AbortSignal.any([exec.signal, lifetime]);
        const result = executeThread(root, threadInput(value), signal);
        check();
        signal.throwIfAborted();
        requireThat(validThread(result), "对话回读输出不符合契约。");
        return json(result);
      },
    });
  }
}
