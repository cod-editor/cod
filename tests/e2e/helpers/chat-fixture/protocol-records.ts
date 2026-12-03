import { readFile } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";

export type Provider = "codex" | "kimi";
export interface ProtocolRecord {
  event: string;
  pid?: number;
  provider: Provider;
  nativeId?: string;
  message?: { method?: string; params?: Record<string, unknown> };
}

export async function readProtocolRecords(
  recording: string,
  { timeoutMs = 1500, retry = () => setTimeout(25) } = {},
): Promise<ProtocolRecord[]> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const snapshot = await readFile(recording);
    const records: ProtocolRecord[] = [];
    let start = 0;
    for (
      let end = snapshot.indexOf(0x0a);
      end >= 0;
      end = snapshot.indexOf(0x0a, start)
    ) {
      try {
        records.push(JSON.parse(snapshot.toString("utf8", start, end)));
      } catch {
        throw new Error(
          `Malformed native protocol record ${records.length + 1} (${end - start} bytes, newline-terminated)`,
        );
      }
      start = end + 1;
    }
    if (start === snapshot.length) return records;
    if (performance.now() >= deadline)
      throw new Error(
        `Incomplete native protocol record ${records.length + 1} (${snapshot.length - start} bytes, missing newline)`,
      );
    // Returning only the framed prefix could make an absence check miss a prompt.
    await retry();
  }
}
