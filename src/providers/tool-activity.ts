import type { ProviderId } from "./types";

type ToolDetails = Record<string, unknown> | null;

// Only Kimi renders individual ACP tool calls in the transcript.
export function kimiToolRequestsAnswer(details: unknown): boolean {
  const info = details as ToolDetails;
  return /request.?user.?input|ask.?user|question/i.test(
    String(info?.name ?? info?.toolName ?? ""),
  );
}

export function toolFailed(info: ToolDetails): boolean {
  return !!(
    info?.error ||
    info?.isError ||
    (info?.result as { isError?: boolean } | null)?.isError ||
    info?.status === "failed" ||
    info?.status === "error"
  );
}

// Live events and restored tools keep their original native payloads.
export function foregroundCommand(provider: ProviderId, details: unknown) {
  const info = details as ToolDetails;
  if (!info) return;
  let command: unknown;
  if (provider === "codex" && info.type === "commandExecution") {
    command = info.command;
  } else if (provider === "claude" && info.kind === "Bash") {
    const input = info.input as ToolDetails;
    if (input?.run_in_background === true) return;
    command = input?.command;
  }
  if (typeof command !== "string" || !command.trim()) return;
  const exitCode =
    typeof info.exitCode === "number" ? info.exitCode : undefined;
  const durationMs = info.durationMs;
  return {
    command,
    exitCode,
    durationMs:
      typeof durationMs === "number" &&
      Number.isFinite(durationMs) &&
      durationMs >= 0
        ? durationMs
        : undefined,
    outcome:
      toolFailed(info) || (exitCode !== undefined && exitCode !== 0)
        ? "failed"
        : info.status === "declined" || info.status === "interrupted"
          ? info.status
          : undefined,
  };
}
