import { spawn } from "node:child_process";
import { build } from "esbuild";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";

// Bundles the release download check and runs it inside Electron.
//
// The Electron runtime does not strip TypeScript types, so the check is
// bundled into plain JavaScript before it runs.
const root = process.cwd();
const output = path.join(root, "artifacts", "check-release-download.mjs");
await mkdir(path.dirname(output), { recursive: true });
await build({
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  external: ["electron"],
  entryPoints: [
    path.join(root, "tests/support/electron/check-release-download.mjs"),
  ],
  outfile: output,
});
const electron = path.join(
  root,
  "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
);
const child = spawn(electron, [output], { stdio: "inherit" });
const code = await new Promise((resolve) =>
  child.on("close", (value) => resolve(value ?? 1)),
);
await rm(output, { force: true });
process.exit(code);
