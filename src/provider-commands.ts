import type { InspectionSection } from "./providers/inspection.ts";
import type { ProviderId } from "./providers/types.ts";
export const providerCommandSections: InspectionSection[] = [
  "status",
  "skills",
  "plugins",
  "config",
  "agents",
];
export function parseProviderCommand(
  text: string,
  provider: ProviderId | undefined,
): InspectionSection | "commands" | "unknown" | undefined {
  const value = text.trim();
  if (value === "/" || value === "/help") return "commands";
  if (!/^\/[a-z][a-z-]*$/i.test(value)) return undefined;
  const name = value.slice(1);
  const section = providerCommandSections.find((section) => section === name);
  if (section) return section;
  return provider === "claude" ? undefined : "unknown";
}
