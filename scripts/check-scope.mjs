import { execFile } from "node:child_process";
import { appendFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  changelogHeadings,
  extractReleaseNotes,
  releaseVersion,
} from "./release-notes.mjs";

export const fullCheckJobs = [
  "Fast checks",
  "Service tests",
  "Electron shard 1/3",
  "Electron shard 2/3",
  "Electron shard 3/3",
  "Apple Silicon package / Verify Apple Silicon release",
  "e2e",
];

export function hasFullCheck(jobs, commit) {
  return fullCheckJobs.every((name) => {
    const matches = jobs.filter((job) => job.name === name);
    return (
      matches.length === 1 &&
      matches[0].head_sha === commit &&
      matches[0].status === "completed" &&
      matches[0].conclusion === "success"
    );
  });
}

export async function classifyCheck({
  candidate,
  base,
  paths,
  changelog,
  evidence,
}) {
  const full = { scope: "full" };
  const notes = await changelog(candidate);
  const version = changelogHeadings(notes)[0]?.[1];
  if (!version || !releaseVersion.test(version)) return full;
  try {
    extractReleaseNotes(notes, version);
  } catch {
    return full;
  }

  const changed = await paths(base, candidate);
  if (changed.length !== 1 || changed[0] !== "CHANGELOG.md") return full;
  if (
    changelogHeadings(await changelog(base)).some(
      (heading) => heading[1] === version,
    )
  )
    return full;
  const verified = await evidence(base);
  return verified ? { scope: "notes", version, base, ...verified } : full;
}

const execute = promisify(execFile);

async function command(file, args) {
  const { stdout } = await execute(file, args, {
    timeout: 15_000,
    maxBuffer: 2 * 1024 * 1024,
  });
  return stdout;
}

const git = (...args) => command("git", args);
const gh = async (endpoint) =>
  JSON.parse(await command("gh", ["api", endpoint]));

async function workflowEvidence(repository, commit) {
  const prefix = `repos/${repository}/actions`;
  const {
    workflow_runs: [run],
  } = await gh(
    `${prefix}/workflows/check.yml/runs?branch=master&event=push&head_sha=${commit}&per_page=1`,
  );
  if (
    !run ||
    run.head_sha !== commit ||
    run.head_branch !== "master" ||
    run.event !== "push" ||
    run.status !== "completed" ||
    run.conclusion !== "success"
  )
    return;
  const { jobs } = await gh(
    `${prefix}/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`,
  );
  if (hasFullCheck(jobs, commit))
    return { run: run.id, attempt: run.run_attempt };
}

async function main() {
  const {
    GITHUB_OUTPUT: output,
    GITHUB_SHA: candidate,
    GITHUB_REPOSITORY: repository,
    GITHUB_EVENT_NAME: event,
    CHECK_BASE_SHA: base,
  } = process.env;
  if (!output || !/^[0-9a-f]{40}$/.test(candidate) || !repository)
    throw new Error("Expected GitHub Actions candidate context");
  let result = { scope: "full" };
  try {
    if ((await git("rev-parse", "HEAD")).trim() !== candidate)
      throw new Error("Checkout differs from workflow candidate");
    if (
      process.env.COD_FORCE_FULL_CHECKS !== "true" &&
      /^[0-9a-f]{40}$/.test(base)
    ) {
      if (
        event === "pull_request" &&
        (await git("rev-parse", "HEAD^1")).trim() !== base
      )
        throw new Error("Checkout parent differs from pull request base");
      await git("merge-base", "--is-ancestor", base, candidate);
      result = await classifyCheck({
        candidate,
        base,
        paths: async (base, commit) =>
          (
            await git(
              "diff",
              "--name-only",
              "--no-renames",
              "-z",
              base,
              commit,
              "--",
            )
          )
            .split("\0")
            .filter(Boolean),
        changelog: (commit) => git("show", `${commit}:CHANGELOG.md`),
        evidence: (commit) => workflowEvidence(repository, commit),
      });
    }
  } catch (error) {
    console.log(
      `Scope evidence unavailable. Running full checks. ${error.message}`,
    );
  }
  console.log(JSON.stringify({ candidate, ...result }));
  await appendFile(output, `scope=${result.scope}\n`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  await main();
