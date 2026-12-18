import { join } from "node:path";
import type { MessageHost } from "../../model/message.js";
import { MessageFiles } from "../../storage/message-files.js";

/** Build a MessageFiles instance rooted at `.pbot/messages/`. */
export function workspaceMessageFiles(root: string, host: MessageHost = "pi"): MessageFiles {
  return new MessageFiles(join(root, ".pbot", "messages"), host);
}
