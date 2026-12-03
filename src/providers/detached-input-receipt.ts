import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { object } from "../application/request";

export interface DetachedInputReceipt {
  conversationId: string;
  generation: string;
  sequence: number;
  inputId: string;
  turnId: string;
  nativeId: string;
  nativeTurnId: string;
  nativeItemId: string;
}

function receiptFile(profile: string, id: string, generation: string) {
  const name = createHash("sha256")
    .update(JSON.stringify([id, generation]))
    .digest("hex");
  return path.join(profile, "detached-input-receipts", name);
}

export function writeDetachedInputReceipt(
  profile: string,
  receipt: DetachedInputReceipt,
): void {
  const file = receiptFile(profile, receipt.conversationId, receipt.generation);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file + ".pending", JSON.stringify(receipt), { mode: 0o600 });
  renameSync(file + ".pending", file);
}

export function readDetachedInputReceipt(
  profile: string,
  id: string,
  generation: string,
): DetachedInputReceipt | undefined {
  try {
    const receipt = object(
      JSON.parse(readFileSync(receiptFile(profile, id, generation), "utf8")),
    );
    if (
      receipt.conversationId !== id ||
      receipt.generation !== generation ||
      typeof receipt.sequence !== "number" ||
      !Number.isSafeInteger(receipt.sequence) ||
      receipt.sequence <= 0 ||
      typeof receipt.inputId !== "string" ||
      !receipt.inputId ||
      typeof receipt.turnId !== "string" ||
      !receipt.turnId ||
      typeof receipt.nativeId !== "string" ||
      !receipt.nativeId ||
      typeof receipt.nativeTurnId !== "string" ||
      !receipt.nativeTurnId ||
      typeof receipt.nativeItemId !== "string" ||
      !receipt.nativeItemId
    )
      return undefined;
    return {
      conversationId: id,
      generation,
      sequence: receipt.sequence,
      inputId: receipt.inputId,
      turnId: receipt.turnId,
      nativeId: receipt.nativeId,
      nativeTurnId: receipt.nativeTurnId,
      nativeItemId: receipt.nativeItemId,
    };
  } catch {
    return undefined;
  }
}
