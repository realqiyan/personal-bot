import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { result as toolResult } from "../result.js";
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

export function registerPiSearchTools(
  pi: ExtensionAPI,
  root: string,
  access: { check(): void; features: { messages: boolean } },
) {
  const searchTool = defineTool({
    namespace: { name: "pbot", description: "工作区文档与对话消息搜索。" },
    name: "workspace_search",
    label: "工作区搜索",
    description: searchDescription(access.features.messages),
    parameters: searchParameters,
    outputSchema: searchResultSchema,
    async execute(_id, args, signal) {
      access.check();
      const output = await executeSearch(root, searchInput(args), { includeMessages: access.features.messages }, signal);
      access.check();
      return toolResult(output, false, renderSearchMarkdown(output));
    },
  });
  pi.registerTool(searchTool);

  const hideCallbacks: (() => void)[] = [
    () => pi.registerTool({ ...searchTool, exposure: "hidden" }),
  ];

  if (access.features.messages) {
    const threadTool = defineTool({
      namespace: { name: "pbot", description: "工作区文档与对话消息搜索。" },
      name: "workspace_thread",
      label: "对话分支回读",
      description: threadDescription,
      parameters: threadParameters,
      outputSchema: threadResultSchema,
      async execute(_id, args, signal) {
        access.check();
        const output = executeThread(root, threadInput(args), signal);
        access.check();
        return toolResult(output, false, renderThreadMarkdown(output));
      },
    });
    pi.registerTool(threadTool);
    hideCallbacks.push(() => pi.registerTool({ ...threadTool, exposure: "hidden" }));
  }

  return () => {
    for (const hide of hideCallbacks) hide();
  };
}
