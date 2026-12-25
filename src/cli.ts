#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { invokeCommand } from "./command-client";
import { defaultSocketPath } from "./paths";
import { runMessengerMcp, runMessengerStop } from "./messenger-mcp";
import { messengerMcpArgument, messengerStopArgument } from "./messenger";
import {
  desktopWorkspaceOperations,
  isBrowserTabCommand,
  help,
  parseArguments,
} from "./command-catalog";
import type { OperationRequest, ReviewSummary } from "./types";

const invoke = (request: OperationRequest) =>
  invokeCommand(defaultSocketPath(), request, {
    // The paired upload bounds each chunk separately. A slow link can still
    // move a large history without the local CLI abandoning the whole call.
    timeoutMs:
      request.op === "conversation.transfer"
        ? null
        : desktopWorkspaceOperations.has(request.op)
          ? 45_000
          : undefined,
  });

async function main(): Promise<void> {
  try {
    if (process.argv[2] === messengerMcpArgument)
      return await runMessengerMcp();
    if (process.argv[2] === messengerStopArgument)
      return await runMessengerStop();
    const request = parseArguments(process.argv.slice(2));
    if (!request) {
      process.stdout.write(help);
      return;
    }
    // A caller can request focus without asking to move its own chat.
    if (
      request.op === "workspace.prepare" ||
      request.op === "workspace.create" ||
      request.op === "conversation.move"
    )
      request.sourceConversation =
        process.env.COD_CONVERSATION_ID ?? request.id;
    if (typeof request.imagesFile === "string") {
      if (request.images !== undefined)
        throw new Error("Use images or images-file, not both");
      request.images = JSON.parse(await readFile(request.imagesFile, "utf8"));
      delete request.imagesFile;
    }
    if (request.op === "context" && request.conversation === undefined) {
      if (!process.env.COD_CONVERSATION_ID)
        throw new Error(
          "Use --conversation ID outside an app-managed conversation",
        );
      request.conversation = process.env.COD_CONVERSATION_ID;
    }
    if (
      (request.op === "browser.open" ||
        isBrowserTabCommand(request.op) ||
        (request.op === "pane.new" && request.sameAs !== undefined)) &&
      process.env.COD_CONVERSATION_ID
    )
      request.conversation = process.env.COD_CONVERSATION_ID;
    if (
      request.op === "review.wait" ||
      (request.op === "conversation.events" && request.after !== undefined)
    ) {
      const timeout =
        request.timeoutMs === undefined ? 30000 : Number(request.timeoutMs);
      if (!Number.isInteger(timeout) || timeout < 1 || timeout > 86400000)
        throw new Error("timeout-ms must be 1..86400000");
      const deadline = Date.now() + timeout;
      do {
        if (request.op === "conversation.events") {
          const facts = (await invoke({ op: request.op, id: request.id })) as {
            revision: string;
          };
          if (facts.revision !== request.after) {
            process.stdout.write(JSON.stringify(facts) + "\n");
            return;
          }
        } else {
          const summary = (await invoke({
            op: "review.inspect",
            id: request.id,
          })) as ReviewSummary;
          const round = summary.rounds.find((r) => r.id === request.round);
          if (!round) throw new Error("Unknown review round");
          if (round.status === "cancelled") {
            process.stdout.write(
              JSON.stringify({
                status: "cancelled",
                reviewId: request.id,
                roundId: round.id,
              }) + "\n",
            );
            return;
          }
          if (round.submission) {
            process.stdout.write(JSON.stringify(round.submission) + "\n");
            return;
          }
          if (round.completion) {
            process.stdout.write(JSON.stringify(round.completion) + "\n");
            return;
          }
        }
        if (Date.now() >= deadline) {
          process.exitCode = 2;
          return;
        }
        await new Promise((resolve) =>
          setTimeout(resolve, Math.min(100, deadline - Date.now())),
        );
      } while (true);
    }
    process.stdout.write(`${JSON.stringify(await invoke(request))}\n`);
  } catch (error) {
    process.stderr.write(
      `${JSON.stringify({ error: error instanceof Error ? error.message : String(error) })}\n`,
    );
    process.exitCode = 1;
  }
}
void main();
