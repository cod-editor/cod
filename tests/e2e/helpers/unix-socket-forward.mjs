import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import {
  chatBase,
  restoreSnapshot,
} from "../../../src/remote-workspace/watch.ts";

const [local, remote] = process.argv[2].split(":");
const dropReply = process.argv[3];
const holdRequest = dropReply && dropReply + ".hold";
const holdState = dropReply && dropReply + ".hold-state";
let withholding = false;
if (dropReply && existsSync(dropReply + ".offline")) {
  writeFileSync(dropReply + ".failures", "x", { flag: "a" });
  process.exit(1);
}
createServer((client) => {
  const host = connect(remote);
  if (dropReply) {
    let watch = false;
    let withheld;
    let pendingState;
    let pendingFollow = "";
    let snapshot, chat;
    let releaseState;
    forward(client, host, (line) => {
      const frame = JSON.parse(line);
      watch ||= frame.op === "workspace.watch";
      const request = frame.request ?? frame;
      const operation = request.op;
      if (
        dropReply &&
        existsSync(dropReply + ".interrupt") &&
        readFileSync(dropReply + ".interrupt", "utf8") === operation
      ) {
        unlinkSync(dropReply + ".interrupt");
        writeFileSync(dropReply + ".offline", "x");
        process.exit(0);
      }
      const phase =
        request.cursor && operation === "workspace-host.artifact-read"
          ? "continue"
          : (request.phase ?? (request.transferId ? "commit" : "check"));
      const matches = (selector) =>
        selector === operation || selector === operation + ":" + phase;
      if (
        holdRequest &&
        existsSync(holdRequest) &&
        matches(readFileSync(holdRequest, "utf8"))
      ) {
        writeFileSync(holdRequest + ".seen", "");
        const release = setInterval(() => {
          if (existsSync(holdRequest)) return;
          clearInterval(release);
          host.write(line + "\n");
        }, 25);
        host.once("close", () => clearInterval(release));
        return false;
      }
      if (existsSync(dropReply) && matches(readFileSync(dropReply, "utf8"))) {
        unlinkSync(dropReply);
        withholding = true;
        withheld = frame.type === "review-command" ? frame.id : true;
      }
      return true;
    });
    forward(host, client, (line) => {
      const frame = JSON.parse(line);
      if (
        (withheld === true && frame.ok !== undefined) ||
        (withheld !== undefined &&
          frame.type === "review-reply" &&
          frame.id === withheld)
      )
        process.exit(0);
      if (!watch || (frame.type !== "state" && frame.type !== "state-delta"))
        return true;
      snapshot =
        frame.type === "state"
          ? frame
          : restoreSnapshot(snapshot, frame, 32 * 1024 * 1024, chat);
      chat = chatBase(snapshot, chat);
      if (
        frame.type === "state-delta" &&
        existsSync(dropReply + ".skip-delta")
      ) {
        unlinkSync(dropReply + ".skip-delta");
        return false;
      }
      if (withholding) return false;
      // Model a link lost after opening the chat but before the provider responds.
      if (
        existsSync(dropReply + ".starting") &&
        snapshot.value.conversations?.some(
          (c) => c.status === "starting" && c.nativeId === "",
        )
      ) {
        withholding = true;
        unlinkSync(dropReply + ".starting");
      }
      if (releaseState || (holdState && existsSync(holdState))) {
        // A follow instruction stays ordered even when newer state is coalesced.
        if (frame.follow) {
          pendingFollow = line + "\n";
          pendingState = "";
          writeFileSync(holdState + ".seen", "");
        } else pendingState = JSON.stringify(snapshot) + "\n";
        if (!releaseState) {
          releaseState = setInterval(() => {
            if (existsSync(holdState)) return;
            clearInterval(releaseState);
            releaseState = undefined;
            client.write(pendingFollow + pendingState);
            pendingFollow = "";
          }, 25);
          host.once("close", () => clearInterval(releaseState));
        }
        return false;
      }
      return true;
    });
  } else {
    client.pipe(host);
    host.pipe(client);
  }
  client.on("close", () => host.destroy());
  client.on("error", () => host.destroy());
  host.on("close", () => client.destroy());
  host.on("error", () => client.destroy());
}).listen(local);

function forward(from, to, beforeWrite) {
  let pending = "";
  from.setEncoding("utf8").on("data", (chunk) => {
    pending += chunk;
    let newline;
    while ((newline = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      if (beforeWrite(line)) to.write(line + "\n");
    }
  });
  from.on("end", () => to.end());
}
