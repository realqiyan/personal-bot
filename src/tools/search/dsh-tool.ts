import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { dshParameters, dshOutputSchema } from "../../integrations/hosts/dsh/schema.js";
import { requireThat } from "../../common/validation.js";
import { schema } from "../../common/schema.js";
import { json } from "../../common/json.js";
import { markdownFields } from "../../common/markdown.js";
import { searchDescription, searchInput, searchParameters, searchResultSchema } from "./contract.js";
import { executeSearch } from "./actions.js";

export function registerDshSearchTool(
  ctx: Context,
  agent: Agent,
  root: string,
  includeMessages: boolean,
  lifetime: AbortSignal,
  check: () => void,
) {
  const valid = schema(searchResultSchema);
  ctx.tools.register({
    name: "workspace_search",
    description: searchDescription,
    parameters: dshParameters(searchParameters),
    output: {
      schema: dshOutputSchema(searchResultSchema),
      render: (_args, value) => [{ type: "text", text: "# 工作区搜索\n\n" + markdownFields(value) }],
    },
    async execute(value, exec) {
      check();
      requireThat(exec.agent === agent, "搜索工具不属于当前会话。");
      const signal = AbortSignal.any([exec.signal, lifetime]);
      const result = await executeSearch(root, searchInput(value), { includeMessages }, signal);
      check();
      signal.throwIfAborted();
      requireThat(valid(result), "搜索输出不符合契约。");
      return json(result);
    },
  });
}
