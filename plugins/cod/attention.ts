import type { ConversationFacts } from "../../src/application/conversation-icons";

// Bundled workflow only. A custom workflow can make the same choice from
// conversation events and return --color or --clear without status reports.
export function attentionIcon(facts: ConversationFacts) {
  const working = { color: "#85b7ff" },
    waiting = { color: "#d9bd85" },
    failed = { color: "#e06c75" },
    ready = { color: "#98c379" };
  if (facts.failed) return failed;
  if (
    facts.pendingApprovals ||
    facts.state === "waiting" ||
    facts.reviewRequested
  )
    return waiting;
  if (facts.report === "failed") return failed;
  if (facts.report === "waiting" || facts.report === "review") return waiting;
  if (
    facts.state === "working" ||
    facts.backgroundRunning ||
    facts.report === "working"
  )
    return working;
  if (facts.report === "ready" || facts.completionUnseen) return ready;
  return facts.state === "starting" ? working : { clear: "true" };
}
