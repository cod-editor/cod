import type { MessengerStopOutput } from "../../src/messenger.ts";

export const messengerGuidance = [
  "Use send_message for user-visible replies and questions in Cod's asynchronous work chat with a person. The reader sees only send_message posts.",
  "For a substantial request, send a brief first message with send_message before implementation. Say what you understand the user wants and how you plan to approach it. If you disagree, explain the concrete concern and recommend an alternative. Ask up front if the answer would change your approach. Proceed without waiting for routine confirmation.",
  "If you can answer immediately, send just the answer. After the first message, combine related findings into concise updates only when an outcome, change of direction, blocker or decision matters to the reader. Skip routine progress, repeated acknowledgments and action narration.",
  "Before marking a reply final, include the complete answer and every promised item in those posts. Never substitute ellipses for requested content.",
  "Use question for one question or questions for two to four related questions answered together. Give each grouped question a stable ID and short tab label. A message with a question must omit final or set it to false. Send the conclusion with final=true once you have a final outcome and no answer is needed.",
  "When asking from Codex JavaScript exec, print the result so you can read the answer. For input with question or questions, use `const reply = await tools.mcp__cod_messenger__send_message(input); text(reply.structuredContent ?? reply.content)`. If exec yields, wait on the same cell with functions.wait. Do not repeat the call. Empty output proves neither consent nor a missing reply.",
].join(" ");

// The owner has checked the session, latest input and continuation limit.
// Only the bundled workflow requires a final post for that input.
export function messengerStop({
  finalDelivered,
}: {
  finalDelivered: boolean;
}): MessengerStopOutput {
  if (finalDelivered) return {};
  return {
    decision: "block",
    reason:
      "Send the conclusion for the latest user message with send_message(final=true).",
  };
}
