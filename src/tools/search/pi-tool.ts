import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { markdownResult } from "../result.js";
import { searchDescription, searchInput, searchParameters, searchResultSchema } from "./contract.js";
import { executeSearch } from "./actions.js";

export function registerPiSearchTool(
  pi: ExtensionAPI,
  root: string,
  access: { check(): void; features: { messages: boolean } },
) {
  const tool = defineTool({
    namespace: { name: "pbot", description: "工作区文档与对话消息搜索。" },
    name: "workspace_search",
    label: "工作区搜索",
    description: searchDescription,
    parameters: searchParameters,
    outputSchema: searchResultSchema,
    async execute(_id, args, signal) {
      access.check();
      const result = await executeSearch(root, searchInput(args), { includeMessages: access.features.messages }, signal);
      access.check();
      return markdownResult(result, "工作区搜索");
    },
  });
  pi.registerTool(tool);
  return () => pi.registerTool({ ...tool, exposure: "hidden" });
}
