export type WorkspaceHostFailure = {
  message: string;
  details?: string;
  retryable?: boolean;
};
export type WorkspaceHostFailureResult = {
  workspaceHostFailure: WorkspaceHostFailure;
};

export class WorkspaceHostError extends Error {
  readonly details?: string;
  readonly retryable: boolean;
  constructor(message: string, details?: string, retryable = false) {
    super(message);
    this.details = details;
    this.retryable = retryable;
  }
}

// Only connection attempts are repeated. The caller owns cancellation,
// destination checks and any readback needed before a write.
export async function retryWorkspaceConnection<T>(
  connect: () => Promise<T>,
  pending: () => boolean,
  retry: (error: unknown) => boolean,
): Promise<T | undefined> {
  let delay = 500;
  while (pending()) {
    try {
      return await connect();
    } catch (error) {
      if (!retry(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, delay));
      delay = Math.min(delay * 2, 5000);
    }
  }
}

type SshStage = "discovery" | "tunnel" | "update-check" | "update-restart";
type SshFailure = {
  code?: unknown;
  signal?: unknown;
  stderr?: string;
  killed?: boolean;
};

export function workspaceSshError(
  stage: SshStage,
  { code, signal, stderr, killed }: SshFailure,
): WorkspaceHostError {
  const details = stderr
    ?.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "")
    .trim()
    .slice(-2048);
  const diagnostic = details ?? "";
  const sshFailure = code === 255 || stage === "tunnel";
  const error = (text: string, retryable = false) =>
    new WorkspaceHostError(text, details || undefined, retryable);
  if (code === "ENOENT")
    return error(
      "OpenSSH is unavailable on this computer. Install or restore OpenSSH, then try again.",
    );
  if (
    sshFailure &&
    /host key verification failed|host identification has changed|no .*host key is known/i.test(
      diagnostic,
    )
  )
    return error(
      "OpenSSH could not verify the Linux host. Verify its host key before reconnecting.",
    );
  if (sshFailure && /permission denied \([^\n]*\)/i.test(diagnostic))
    return error(
      "The Linux host rejected SSH authentication. Check the user and key for this alias, then try again.",
    );
  if (
    sshFailure &&
    /could not resolve hostname|name or service not known/i.test(diagnostic)
  )
    return error(
      "OpenSSH could not find this Linux host. Check the SSH alias and network, then try again.",
      true,
    );
  if (
    sshFailure &&
    /open failed: connect failed|administratively prohibited/i.test(diagnostic)
  )
    return error(
      "SSH connected, but Cod could not reach the workspace service. Check the service and its socket, then reconnect.",
      !/administratively prohibited/i.test(diagnostic),
    );
  if (
    killed ||
    signal === "SIGKILL" ||
    code === "ETIMEDOUT" ||
    (sshFailure && /connection timed out|operation timed out/i.test(diagnostic))
  )
    return error(
      stage === "update-restart"
        ? "The host restart could not be confirmed. Check the update status before restarting again."
        : "The Linux host did not respond in time. Check the connection and try again.",
      true,
    );
  if (
    sshFailure &&
    /connection refused|network is unreachable|no route to host|connection reset|connection closed|broken pipe/i.test(
      diagnostic,
    )
  )
    return error(
      "OpenSSH could not reach the Linux host. Check that it is online and SSH is available, then try again.",
      true,
    );
  if (stage === "update-restart") {
    if (diagnostic.includes("The staged host build changed."))
      return error(
        "The staged host update changed. Check again before restarting.",
      );
    return error(
      "The host restart could not be confirmed. Check the update status before restarting again.",
    );
  }
  if (stage === "update-check" || (stage === "discovery" && code !== 255))
    return error(
      "Cod could not read the Linux workspace service. Check that the host is running, then try again.",
    );
  return error(
    "Cod could not establish the SSH connection. Check the host and try again.",
    !diagnostic,
  );
}
