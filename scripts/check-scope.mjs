import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

const productInputs = [
  "src",
  "tests",
  "plugins",
  "assets",
  "scripts",
  ".github/workflows",
  "package.json",
  "package-lock.json",
  "npm-shrinkwrap.json",
  ".npmrc",
  "tsconfig.json",
  "playwright.config.ts",
  ".prettierrc.json",
  ".prettierignore",
];

const git = (...args) =>
  execFileSync("git", args, { encoding: "utf8", timeout: 15_000 });

function scope() {
  const {
    GITHUB_SHA: head,
    CHECK_BASE_SHA: base,
    GITHUB_EVENT_NAME: event,
  } = process.env;
  if (
    process.env.COD_FORCE_FULL_CHECKS === "true" ||
    !["pull_request", "push"].includes(event) ||
    ![head, base].every((sha) => /^[0-9a-f]{40}$/.test(sha)) ||
    git("rev-parse", "HEAD").trim() !== head ||
    (event === "pull_request" && git("rev-parse", "HEAD^1").trim() !== base)
  )
    return "full";
  git("merge-base", "--is-ancestor", base, head);
  // Disabling rename detection checks both the old and the new path.
  const diff = git(
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
    base,
    head,
    "--",
  );
  if (!diff) return "full";
  const files = diff.split("\0");
  if (
    files.some((file) =>
      productInputs.some(
        (path) => file === path || file.startsWith(path + "/"),
      ),
    )
  )
    return "full";
  return files.some((file) =>
    /^\.agents\/skills\/teamlead\/queue\/[^/]+\.cjs$/.test(file),
  )
    ? "queue"
    : "light";
}

let mode = "full";
try {
  mode = scope();
} catch (error) {
  console.warn(
    "Cannot verify changed paths. Running full checks.",
    error.message,
  );
}
appendFileSync(process.env.GITHUB_OUTPUT, `scope=${mode}\n`);
