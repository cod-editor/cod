import {
  discoverIntegrationProfiles,
  inspectIntegration,
  installIntegration,
} from "../agent-plugin.ts";
import { ownerProfile } from "../agent-plugin-receipt.ts";
import type { OperationRequest } from "../types";
import { requiredString } from "./request.ts";
export class IntegrationApplicationService {
  constructor(private readonly checkIdle: (provider: string) => void) {}
  async handle(request: OperationRequest, trustedUi = false): Promise<unknown> {
    switch (request.op) {
      case "agent-integration.workflow": {
        if (!trustedUi)
          throw new Error(
            "Review workflow changes in Cod on the owning machine or a paired desktop",
          );
        const { provider, workflow } = request;
        if (
          (provider !== "codex" && provider !== "claude") ||
          (workflow !== "bundled" && workflow !== "native") ||
          request.profilePath !== undefined
        )
          throw new Error("Choose a supported workflow on the owner's profile");
        const options: import("../agent-plugin").IntegrationOptions = {
          provider,
          workflow,
          profilePath: ownerProfile(provider),
          ...(request.expectedLinkedTargetHash !== undefined && {
            expectedLinkedTargetHash: requiredString(
              request,
              "expectedLinkedTargetHash",
            ),
          }),
        };
        return request.expectedPreviewHash === undefined
          ? inspectIntegration(options)
          : installIntegration({
              ...options,
              checkIdle: () => this.checkIdle(provider),
              expectedPreviewHash: requiredString(
                request,
                "expectedPreviewHash",
              ),
            });
      }
      case "agent-integration.profiles":
        return discoverIntegrationProfiles();

      case "agent-integration.inspect":

      case "agent-integration.install": {
        const provider = requiredString(request, "provider");
        if (
          provider !== "codex" &&
          provider !== "kimi" &&
          provider !== "claude"
        )
          throw new Error("Unsupported integration provider");
        const options: import("../agent-plugin").IntegrationOptions = {
          provider,
          profilePath: requiredString(request, "profilePath"),
          ...(request.expectedLinkedTargetHash === undefined
            ? {}
            : {
                expectedLinkedTargetHash: requiredString(
                  request,
                  "expectedLinkedTargetHash",
                ),
              }),
        };
        return request.op === "agent-integration.inspect"
          ? inspectIntegration(options)
          : installIntegration({
              ...options,
              expectedPreviewHash: requiredString(
                request,
                "expectedPreviewHash",
              ),
            });
      }

      default:
        throw new Error("Unknown integration operation");
    }
  }
}
