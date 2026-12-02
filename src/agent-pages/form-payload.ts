export interface BoundSubmission {
  pageId: string;
  workspaceId: string;
  conversationId: string;
  submissionId: string;
  payload: unknown;
}
export function jsonPayload(payload: unknown) {
  const seen = new Set<object>();
  let nodes = 0;
  const validate = (value: unknown, depth: number) => {
    if (++nodes > 20000 || depth > 64) throw new Error("Invalid form response");
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "boolean"
    )
      return;
    if (typeof value === "number" && Number.isFinite(value)) return;
    if (typeof value !== "object" || seen.has(value))
      throw new Error("Invalid form response");
    if (
      !Array.isArray(value) &&
      Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null
    )
      throw new Error("Invalid form response");
    seen.add(value);
    for (const child of Array.isArray(value) ? value : Object.values(value))
      validate(child, depth + 1);
    seen.delete(value);
  };
  validate(payload, 0);
  const encoded = JSON.stringify(payload);
  if (Buffer.byteLength(encoded) > 65536)
    throw new Error("Form response exceeds 64 KiB");
  if (
    payload &&
    typeof payload === "object" &&
    !Array.isArray(payload) &&
    ["pageId", "workspaceId", "conversationId", "submissionId"].some((key) =>
      Object.hasOwn(payload, key),
    )
  )
    throw new Error("Form response cannot override page identity");
  return JSON.parse(encoded);
}
