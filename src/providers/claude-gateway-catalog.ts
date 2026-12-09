import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import type { resolveProviderExecutable } from "../provider-executables";
import {
  claudeGatewaySettingsOverride,
  openClaudeSession,
} from "./claude-native";
import {
  claudeProjectGatewayOverrides,
  claudeProjectModelDefaultsOnly,
  claudeProjectTrusted,
} from "./claude-project-trust";

type Launch = Awaited<ReturnType<typeof resolveProviderExecutable>>;
const gatewayDiscovery = "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY";
const otherNativeProviders = [
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_ANTHROPIC_AWS",
  "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
  "CLAUDE_CODE_USE_MANTLE",
  "CLAUDE_CODE_USE_GATEWAY",
  "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST",
];
export const withoutClaudeGatewayDiscovery = (env: NodeJS.ProcessEnv) => ({
  ...env,
  [gatewayDiscovery]: "0",
});

export class ClaudeGatewayCatalog {
  private readonly scopeKey = randomBytes(32);
  private current?: {
    authority: string;
    expiresAt: number;
    controller: AbortController;
    models: Promise<ModelInfo[]>;
  };

  clear() {
    this.current?.controller.abort();
    this.current = undefined;
  }

  async authority(
    cwd: string,
    launch: Launch,
    env: NodeJS.ProcessEnv,
    native = false,
  ) {
    if (
      launch.args?.length ||
      (env[gatewayDiscovery] !== undefined && env[gatewayDiscovery] !== "1")
    )
      return;
    try {
      const trusted = await claudeProjectTrusted(cwd, env);
      if (trusted && (native || (await claudeProjectGatewayOverrides(cwd))))
        return;
      const { resolveSettings } =
        await import("@anthropic-ai/claude-agent-sdk");
      const { sources, effective } = await resolveSettings({
        cwd,
        settingSources: trusted ? ["user", "project", "local"] : ["user"],
      });
      if (
        sources.some(
          ({ source, settings }) =>
            source === "managed" && Object.keys(settings).length,
        )
      )
        return;
      if (
        trusted &&
        (sources.some(
          ({ source, settings }) =>
            (source === "project" || source === "local") &&
            !claudeProjectModelDefaultsOnly(settings),
        ) ||
          claudeGatewaySettingsOverride(effective))
      )
        return;
      const user = sources.find(({ source }) => source === "user")?.settings;
      if (
        user?.env?.[gatewayDiscovery] !== undefined &&
        user.env[gatewayDiscovery] !== "1"
      )
        return;
      if (native) {
        // Only discover the literal route this ordinary native launch already
        // uses. A profile flag must never move credentials to another origin.
        if (
          (user?.env?.[gatewayDiscovery] ?? env[gatewayDiscovery]) !== "1" ||
          !env.ANTHROPIC_BASE_URL ||
          !(env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY) ||
          user?.apiKeyHelper ||
          env.CLAUDE_CODE_OAUTH_TOKEN ||
          user?.env?.CLAUDE_CODE_OAUTH_TOKEN ||
          env.CLAUDE_CODE_HOST_AUTH_ENV_VAR ||
          user?.env?.CLAUDE_CODE_HOST_AUTH_ENV_VAR ||
          otherNativeProviders.some((key) =>
            [env[key], user?.env?.[key]].some(
              (value) => value && /^(?:1|true|yes|on)$/i.test(value.trim()),
            ),
          ) ||
          [
            "ANTHROPIC_BASE_URL",
            "ANTHROPIC_AUTH_TOKEN",
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_CUSTOM_HEADERS",
          ].some(
            (key) =>
              user?.env?.[key] !== undefined && user.env[key] !== env[key],
          )
        )
          return;
        const url = new URL(env.ANTHROPIC_BASE_URL);
        if (
          !["https:", "http:"].includes(url.protocol) ||
          url.username ||
          url.password ||
          url.search ||
          url.hash
        )
          return;
      }
      const executable = await stat(launch.executable, { bigint: true });
      const authority = createHmac("sha256", this.scopeKey)
        .update(
          JSON.stringify([
            await realpath(cwd),
            launch.executable,
            String(executable.ino),
            String(executable.ctimeNs),
            user?.model,
            native,
            trusted ? effective : null,
            Object.entries(env).sort(([a], [b]) => a.localeCompare(b)),
          ]),
        )
        .digest("hex");
      return {
        authority,
        trusted,
        defaults: trusted
          ? {
              model: env.ANTHROPIC_MODEL ? undefined : effective.model,
              reasoning: env.CLAUDE_CODE_EFFORT_LEVEL
                ? undefined
                : effective.effortLevel,
            }
          : undefined,
      };
    } catch {
      // A native settings source that cannot be checked does not qualify.
      return;
    }
  }

  hasCurrent(authority: string) {
    return (
      this.current?.authority === authority &&
      this.current.expiresAt > Date.now()
    );
  }

  read(
    authority: string,
    cwd: string,
    executable: string,
    env: NodeJS.ProcessEnv,
  ) {
    if (this.current && this.hasCurrent(authority)) return this.current.models;
    this.clear();
    const controller = new AbortController();
    this.current = {
      authority,
      controller,
      expiresAt: Date.now() + 30_000,
      models: this.discover(cwd, executable, env, controller).catch(() => []),
    };
    return this.current.models;
  }

  private async discover(
    cwd: string,
    executable: string,
    env: NodeJS.ProcessEnv,
    controller: AbortController,
  ) {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "cod-claude-catalog-"),
    );
    const profile = path.join(directory, "profile");
    const timeout = setTimeout(() => controller.abort(), 5_500);
    const scoped = {
      ...env,
      HOME: directory,
      CLAUDE_CONFIG_DIR: profile,
      XDG_CONFIG_HOME: path.join(directory, "config"),
      XDG_CACHE_HOME: path.join(directory, "cache"),
      XDG_DATA_HOME: path.join(directory, "data"),
      XDG_STATE_HOME: path.join(directory, "state"),
      [gatewayDiscovery]: "1",
      CLAUDE_CODE_GATEWAY_MODEL_DISCOVERY_TIMEOUT_MS: "3000",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    };
    const open = async () => {
      controller.signal.throwIfAborted();
      let finish!: () => void;
      const finished = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const session = await openClaudeSession(
        {
          cwd,
          executable,
          env: scoped,
          nativeId: randomUUID(),
          resume: false,
          persistSession: false,
          abortController: controller,
        },
        (async function* () {
          await finished;
        })(),
      );
      return {
        ...session,
        close: async () => {
          finish();
          await session.dispose();
        },
      };
    };
    try {
      await mkdir(profile);
      const initial = await open();
      let known: Set<string>;
      try {
        await initial.ready;
        known = new Set(
          (await initial.query.supportedModels()).map(({ value }) => value),
        );
        const cache = path.join(profile, "cache", "gateway-models.json");
        for (
          let remaining = 37;
          !(await access(cache).then(
            () => true,
            () => false,
          ));
          remaining--
        ) {
          if (!remaining) return [];
          await wait(90, undefined, { signal: controller.signal });
        }
      } finally {
        await initial.close();
      }
      const refreshed = await open();
      try {
        await refreshed.ready;
        return (await refreshed.query.supportedModels()).filter(
          ({ value, resolvedModel }) =>
            resolvedModel === value &&
            /(?:claude|anthropic)/i.test(value) &&
            /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{1,255}$/.test(value) &&
            !known.has(value),
        );
      } finally {
        await refreshed.close();
      }
    } finally {
      clearTimeout(timeout);
      await rm(directory, { recursive: true, force: true });
    }
  }
}
