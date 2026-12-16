import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { WorkspaceApp } from "../workspace-app";

export async function configureClaudeShell(
  app: WorkspaceApp,
  endpoint: string,
  token: string,
) {
  const zsh = process.platform === "darwin";
  delete app.environment.ANTHROPIC_BASE_URL;
  delete app.environment.ANTHROPIC_AUTH_TOKEN;
  Object.assign(app.environment, {
    HOME: app.temporary,
    ZDOTDIR: app.temporary,
    SHELL: zsh ? "/bin/zsh" : "/bin/bash",
  });
  await writeFile(
    path.join(app.temporary, zsh ? ".zshrc" : ".bash_profile"),
    `case $- in *i*) export ANTHROPIC_BASE_URL='${endpoint}' ANTHROPIC_AUTH_TOKEN='${token}' ;; esac\n`,
    { mode: 0o600 },
  );
}
