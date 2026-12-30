import type { AgentFiles } from "../../storage/agent-files.js";

// Budget the serialized history. Code and JSON can expand when quoted in the new prompt.
const historyBudget = 32_000;
const fieldLimit = 12_000;

function excerpt(value: string) {
  let remaining = fieldLimit, end = 0;
  for (const character of value) {
    remaining -= JSON.stringify(character).length - 2; // Exclude the surrounding quotes.
    if (remaining < 0) break;
    end += character.length;
  }
  return value.slice(0, end);
}

export function taskHistory(files: AgentFiles, id: string, before: number): string {
  const history = [];
  let remaining = historyBudget - JSON.stringify({ omittedTurns: before - 1, history: [] }).length;
  for (let turn = before - 1; turn > 0; turn--) {
    const input = files.turn(id, turn);
    if (!input) break;
    const output = files.output(id, input.requestId);
    const item = { turn, status: output?.state ?? "interrupted" };
    if (output?.state === "completed") {
      const message = excerpt(input.message), report = excerpt(output.text);
      const truncated = message.length < input.message.length || report.length < output.text.length;
      Object.assign(item, { message, report, ...(truncated ? { truncated } : {}) });
    }
    const length = JSON.stringify(item).length;
    if (length > remaining) break;
    history.push(item);
    remaining -= length + 1;
  }
  return JSON.stringify({ omittedTurns: before - 1 - history.length, history: history.reverse() });
}
