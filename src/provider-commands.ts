import type { InspectionSection } from "./providers/inspection.ts";
import type { ProviderId } from "./providers/types.ts";
export const providerCommandSections = [
  "status",
  "plugins",
  "config",
  "agents",
] as const satisfies readonly InspectionSection[];
export type ProviderCommandSection = (typeof providerCommandSections)[number];
export function parseProviderCommand(
  text: string,
  provider: ProviderId | undefined,
): ProviderCommandSection | "commands" | "unknown" | undefined {
  const value = text.trim();
  if (value === "/" || value === "/help") return "commands";
  if (value === "/skills") return undefined;
  if (!/^\/[a-z][a-z-]*$/i.test(value)) return undefined;
  const name = value.slice(1);
  const section = providerCommandSections.find((section) => section === name);
  if (section) return section;
  return provider === "claude" ? undefined : "unknown";
}
