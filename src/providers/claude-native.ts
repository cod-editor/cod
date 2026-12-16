import { messengerGuidance } from "../../plugins/cod/messenger.ts";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import type {
  Options,
  Query,
  Settings,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";

import {
  messengerServerName,
  messengerToolName,
  type MessengerMcpConfig,
} from "../messenger.ts";
import { claudeLoginRoute } from "../provider-environment.ts";
import {
  claudeExecutableOutsideProject,
  claudeProjectModelDefaultsOnly,
  claudeProjectTrusted,
} from "./claude-project-trust.ts";
import { gatewayChoiceChanged, ProviderOptionError } from "./option-error.ts";

const sdk = () => import("@anthropic-ai/claude-agent-sdk");

export async function claudeSdkAvailable(): Promise<boolean> {
  return sdk().then(
    () => true,
    () => false,
  );
}

function requireClaudeId(id: string): void {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id))
    throw new Error("Claude Code session ID must be a UUID");
}

async function matchingDirectory(saved: string | undefined, cwd: string) {
  if (!saved || !isAbsolute(saved)) return false;
  if (resolve(saved) === resolve(cwd)) return true;
  try {
    return (await realpath(saved)) === (await realpath(cwd));
  } catch {
    return false;
  }
}

export async function discoverClaudeSessions(cwd?: string) {
  const { listSessions } = await sdk();
  const sessions = await listSessions(
    cwd ? { dir: cwd, includeWorktrees: false } : undefined,
  );
  const matches = await Promise.all(
    sessions.map(async (session) => {
      const savedDirectory = session.cwd;
      if (!savedDirectory || !isAbsolute(savedDirectory)) return;
      if (cwd && !(await matchingDirectory(savedDirectory, cwd))) return;
      return { ...session, cwd: cwd ?? savedDirectory };
    }),
  );
  return matches.filter((session) => session !== undefined);
}

export async function findClaudeSession(cwd: string, id: string) {
  requireClaudeId(id);
  const { getSessionInfo } = await sdk();
  const session = await getSessionInfo(id, { dir: cwd });
  if (
    !session ||
    session.sessionId !== id ||
    !(await matchingDirectory(session.cwd, cwd))
  )
    return undefined;
  return session;
}

export async function readClaudeMessages(
  cwd: string,
  id: string,
  limit?: number,
) {
  const { getSessionMessages } = await sdk();
  return getSessionMessages(id, { dir: cwd, limit });
}

export async function readClaudeSession(cwd: string, id: string) {
  const session = await findClaudeSession(cwd, id);
  if (!session) return undefined;
  return { session, messages: await readClaudeMessages(cwd, id) };
}

export async function readClaudeFollowup(
  cwd: string,
  nativeId: string,
  id: string,
) {
  const history = await readClaudeSession(cwd, nativeId);
  if (!history?.messages.length) return undefined;
  return history.messages.some(
    (row) =>
      row.type === "user" && row.session_id === nativeId && row.uuid === id,
  );
}

export function claudeHandoffArgs(id: string, hasHistory: boolean): string[] {
  requireClaudeId(id);
  return [hasHistory ? "--resume" : "--session-id", id];
}

type ClaudeSessionOptions = {
  cwd: string;
  executable: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  nativeId: string;
  resume: boolean;
  persistSession?: boolean;
  abortController?: AbortController;
  gatewayChoice?: {
    model: string;
    effort?: Options["effort"];
    trusted?: boolean;
  };
  allowBypass?: boolean;
  canUseTool?: Options["canUseTool"];
  messengerMcp?: MessengerMcpConfig;
  directClaudeMessenger?: boolean;
  messengerStop?: import("./types").AdapterOptions["messengerStop"];
};

type AppliedClaudeSettings = {
  model?: string;
  effort?: string;
};

export function claudeGatewaySettingsOverride(
  settings: Settings | undefined,
): boolean {
  return (
    !!(
      settings?.apiKeyHelper ||
      settings?.modelPicker ||
      settings?.availableModels ||
      settings?.fallbackModel ||
      settings?.modelOverrides
    ) ||
    Object.keys(settings?.env ?? {}).some((key) =>
      /^(?:ANTHROPIC_|CLAUDE_CODE_USE_|CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST$|CLAUDE_CODE_OAUTH_TOKEN$)/.test(
        key,
      ),
    )
  );
}

async function appliedClaudeSettings(
  session: Query,
  gateway?: "isolated" | "trusted",
): Promise<AppliedClaudeSettings> {
  // Some SDK releases implement this native read without declaring it in Query.
  const query = session as Query & {
    getSettings?: () => Promise<{
      applied?: { model?: unknown; effort?: unknown };
      effective?: Settings;
      sources?: unknown[];
    }>;
  };
  const read = query.getSettings;
  if (typeof read !== "function") return {};
  const response = await within(
    read.call(query),
    2_000,
    "Claude Code did not report its applied settings",
  ).catch(() => undefined);
  if (
    gateway &&
    (!response?.effective ||
      !Array.isArray(response.sources) ||
      (gateway === "trusted"
        ? response.sources.some(
            (source) =>
              !source ||
              typeof source !== "object" ||
              !("source" in source) ||
              (source.source !== "userSettings" &&
                !(
                  ["projectSettings", "localSettings"].includes(
                    String(source.source),
                  ) &&
                  "settings" in source &&
                  claudeProjectModelDefaultsOnly(source.settings)
                )),
          ) || claudeGatewaySettingsOverride(response.effective)
        : response.sources.length ||
          Object.keys(response.effective.env ?? {}).length))
  )
    return {};
  const { model, effort } = response?.applied ?? {};
  return {
    model: typeof model === "string" && model ? model : undefined,
    effort: typeof effort === "string" && effort ? effort : undefined,
  };
}

function within<T>(promise: Promise<T>, timeoutMs: number, reason: string) {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(reason)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const maxClaudeSettingsBytes = 1024 * 1024;

async function configuredClaudeModel(
  options: ClaudeSessionOptions,
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  if (
    options.resume ||
    env.ANTHROPIC_MODEL ||
    options.args?.some((arg) => /^--(?:model|settings)(?:=|$)/.test(arg))
  )
    return undefined;

  const profile =
    env.CLAUDE_CONFIG_DIR || resolve(env.HOME || homedir(), ".claude");
  try {
    const file = await open(
      resolve(options.cwd, profile, "settings.json"),
      constants.O_RDONLY | constants.O_NONBLOCK,
    );
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > maxClaudeSettingsBytes)
        return undefined;
      const data = Buffer.alloc(stat.size + 1);
      const { bytesRead } = await file.read(data);
      if (bytesRead !== stat.size) return undefined;
      const settings = JSON.parse(data.toString("utf8", 0, bytesRead)) as {
        model?: unknown;
      } | null;
      const model = settings?.model;
      if (
        typeof model === "string" &&
        model !== "default" &&
        /^[!-~]{1,256}$/.test(model)
      )
        return model;
    } finally {
      await file.close();
    }
  } catch {
    // Unavailable or invalid user settings leave the native default in place.
  }
}

const authenticationVariables = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_UNIX_SOCKET",
  "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST",
  "CLAUDE_CODE_HOST_AUTH_ENV_VAR",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_GATEWAY_TOKEN",
  "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
  "CLAUDE_CODE_GATEWAY_TOKEN_FILE_DESCRIPTOR",
  "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
]);

function nativeAuthentication(env: NodeJS.ProcessEnv) {
  return Object.keys(env).some(
    (key) =>
      authenticationVariables.has(key) || key.startsWith("CLAUDE_CODE_USE_"),
  );
}

export async function claudeLaunchEnvironment(
  cwd: string,
  executable: string,
  env: NodeJS.ProcessEnv,
  trusted: boolean,
) {
  if (nativeAuthentication(env)) return env;
  try {
    if (!(await claudeExecutableOutsideProject(cwd, executable))) return env;
    const { resolveSettings } = await sdk();
    const { sources } = await resolveSettings({
      cwd,
      settingSources: trusted ? ["user", "project", "local"] : ["user"],
    });
    if (
      sources.some(
        ({ settings }) =>
          settings.apiKeyHelper || nativeAuthentication(settings.env ?? {}),
      )
    )
      return env;
    const route = await claudeLoginRoute();
    // Claude keeps host-provided credentials out of tools and ignores project route changes.
    if (route)
      return { ...env, ...route, CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: "1" };
  } catch {
    // Unreadable native settings or login startup leave native sign-in unchanged.
  }
  return env;
}

export async function openClaudeSession(
  options: ClaudeSessionOptions,
  prompt: AsyncIterable<SDKUserMessage>,
): Promise<{
  query: Query;
  ready: Promise<unknown>;
  appliedSettings(): Promise<AppliedClaudeSettings>;
  messengerStatus(): ReturnType<Query["mcpServerStatus"]>;
  dispose(): Promise<void>;
}> {
  requireClaudeId(options.nativeId);
  if (!isAbsolute(options.cwd) || !isAbsolute(options.executable))
    throw new Error("Claude Code cwd and executable must be absolute paths");
  const { query } = await sdk();
  const effectiveEnv = options.env ?? process.env;
  // Draft option probes must not run project startup hooks.
  const trustProject =
    options.persistSession !== false &&
    !options.args?.some((arg) =>
      /^(?:--worktree|--add-dir|-w)(?:=|$)/.test(arg),
    ) &&
    (await claudeProjectTrusted(options.cwd, effectiveEnv));
  const env =
    options.persistSession === false || options.args?.length
      ? effectiveEnv
      : await claudeLaunchEnvironment(
          options.cwd,
          options.executable,
          effectiveEnv,
          trustProject,
        );
  if (options.gatewayChoice && !!options.gatewayChoice.trusted !== trustProject)
    throw new ProviderOptionError("not-ready", gatewayChoiceChanged);
  const model =
    trustProject || options.gatewayChoice
      ? undefined
      : await configuredClaudeModel(options, effectiveEnv);
  let child: ChildProcessWithoutNullStreams | undefined;
  let childExit: Promise<void> | undefined;
  let disposal: Promise<void> | undefined;
  const session = query({
    prompt,
    options: {
      cwd: options.cwd,
      env,
      ...(options.resume
        ? { resume: options.nativeId }
        : { sessionId: options.nativeId }),
      pathToClaudeCodeExecutable: options.executable,
      persistSession: options.persistSession ?? true,
      ...(options.abortController && {
        abortController: options.abortController,
      }),
      ...(options.gatewayChoice && {
        model: options.gatewayChoice.model,
        effort: options.gatewayChoice.effort,
      }),
      settingSources: trustProject ? ["user", "project", "local"] : [],
      // Pass only the user model while keeping project settings and hooks isolated.
      ...(model && { settings: { model } }),
      strictMcpConfig: true,
      ...(options.directClaudeMessenger && {
        systemPrompt: {
          type: "preset" as const,
          preset: "claude_code" as const,
          append: messengerGuidance,
          snapshot: false,
        },
      }),
      ...(options.messengerStop && {
        hooks: {
          ...(options.directClaudeMessenger && {
            PreToolUse: [
              {
                matcher: `mcp__${messengerServerName}__${messengerToolName}`,
                hooks: [
                  async (event) => {
                    if (
                      event.hook_event_name !== "PreToolUse" ||
                      !event.agent_id
                    )
                      return {};
                    return {
                      hookSpecificOutput: {
                        hookEventName: "PreToolUse",
                        permissionDecision: "deny",
                        permissionDecisionReason:
                          "Only the main Claude session can message the user.",
                      },
                    };
                  },
                ],
              },
            ],
          }),
          Stop: [
            {
              hooks: [
                async (event) => {
                  if (event.hook_event_name !== "Stop") return {};
                  return options.messengerStop!(event);
                },
              ],
            },
          ],
        },
      }),
      ...(options.messengerMcp && {
        mcpServers: {
          [messengerServerName]: {
            ...options.messengerMcp,
            type: "stdio" as const,
            alwaysLoad: true,
          },
        },
        allowedTools: [`mcp__${messengerServerName}__${messengerToolName}`],
      }),
      ...(options.persistSession !== false && {
        disallowedTools: ["AskUserQuestion"],
      }),
      tools: { type: "preset", preset: "claude_code" },
      permissionMode: "default",
      ...(options.allowBypass && { allowDangerouslySkipPermissions: true }),
      includePartialMessages: true,
      extraArgs: { "replay-user-messages": null },
      canUseTool: options.canUseTool,
      spawnClaudeCodeProcess({ command, args, cwd, env, signal }) {
        const process = spawn(command, [...(options.args ?? []), ...args], {
          cwd,
          env,
          signal,
        });
        // The SDK does not consume stderr for a custom spawner.
        process.stderr.resume();
        child = process;
        childExit = new Promise((done) => process.once("close", () => done()));
        return process;
      },
    },
  });
  const dispose = () =>
    (disposal ??= (async () => {
      session.close();
      if (!childExit) return;
      try {
        await within(childExit, 5_000, "Claude Code did not exit");
      } catch {
        if (child?.exitCode === null && child?.signalCode === null)
          child.kill("SIGKILL");
        await within(
          childExit,
          2_000,
          "Claude Code did not release the session",
        );
      }
    })().catch((error) => {
      disposal = undefined;
      throw error;
    }));
  const ready = within(
    session.initializationResult(),
    10_000,
    "Claude Code did not initialize",
  );
  return {
    query: session,
    ready,
    appliedSettings: () =>
      appliedClaudeSettings(
        session,
        options.gatewayChoice
          ? trustProject
            ? "trusted"
            : "isolated"
          : undefined,
      ),
    messengerStatus: () =>
      within(
        session.mcpServerStatus(),
        2_000,
        "Claude did not report MCP status",
      ),
    dispose,
  };
}
