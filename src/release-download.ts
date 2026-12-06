import { net } from "electron";
import { Readable } from "node:stream";

/**
 * The release download must never use Node networking. A Node fetch resolves
 * its host on the libuv thread pool, and Node cannot cancel an in-flight
 * getaddrinfo. A worker stuck in the resolver therefore keeps the desktop
 * main process alive after it quits, leaving a process without a window.
 * The Chromium stack resolves in the network service and leaves no worker.
 */
export interface ReleaseDownload {
  (
    url: string,
    options: { signal: AbortSignal },
  ): Promise<ReleaseDownloadResponse>;
}

export interface ReleaseDownloadResponse {
  status: number;
  ok: boolean;
  headers: { get(name: string): string | null };
  body: ReadableStream<Uint8Array> | null;
  /** The absolute location of a redirect that was not followed. */
  redirect?: string;
}

function headerReader(headers: Record<string, string | string[]>): {
  get(name: string): string | null;
} {
  const entries = Object.entries(headers).map(([name, value]) => [
    name.toLowerCase(),
    Array.isArray(value) ? value.join(", ") : value,
  ]);
  return {
    get: (name) =>
      entries.find(([key]) => key === name.toLowerCase())?.[1] ?? null,
  };
}

/**
 * Downloads through the Chromium network stack. Redirects are never followed
 * automatically: the caller validates the release asset host before any
 * further request is made.
 */
export function chromiumReleaseDownload(): ReleaseDownload {
  return async (url, options) => {
    const request = net.request({
      url,
      method: "GET",
      redirect: "manual",
      credentials: "omit",
    });
    // Cancelling the reader of a Chromium response does not close the
    // underlying request. Aborting the request does, so the abort signal is
    // the only way to release a download that is still in flight. The
    // listener therefore stays registered until the body is finished.
    const abort = () => request.abort();
    options.signal.addEventListener("abort", abort, { once: true });
    try {
      return await new Promise<ReleaseDownloadResponse>((resolve, reject) => {
        let settled = false;
        const settle = (action: () => void) => {
          if (settled) return;
          settled = true;
          action();
        };
        if (options.signal.aborted) {
          settle(() =>
            reject(new DOMException("The request was aborted", "AbortError")),
          );
          request.abort();
          return;
        }
        request.on("redirect", (status, _method, redirectUrl) => {
          settle(() => {
            // The redirect is reported instead of followed. The request is
            // aborted so no body of the redirect target is ever transferred.
            options.signal.removeEventListener("abort", abort);
            request.abort();
            resolve({
              status,
              ok: false,
              headers: headerReader({}),
              body: null,
              redirect: redirectUrl,
            });
          });
        });
        request.on("response", (response) => {
          settle(() =>
            resolve({
              status: response.statusCode,
              ok: response.statusCode >= 200 && response.statusCode < 300,
              headers: headerReader(response.headers),
              body: releasable(
                Readable.toWeb(
                  response as unknown as Readable,
                ) as ReadableStream<Uint8Array>,
                () => options.signal.removeEventListener("abort", abort),
              ),
            }),
          );
        });
        request.on("error", (error) =>
          settle(() => {
            options.signal.removeEventListener("abort", abort);
            reject(error);
          }),
        );
        request.on("abort", () =>
          settle(() => {
            options.signal.removeEventListener("abort", abort);
            reject(new DOMException("The request was aborted", "AbortError"));
          }),
        );
        request.end();
      });
    } catch (error) {
      options.signal.removeEventListener("abort", abort);
      throw error;
    }
  };
}

/**
 * Wraps a response body so the abort listener is dropped once the body is
 * no longer used. The body itself is released by aborting the request.
 */
function releasable(
  source: ReadableStream<Uint8Array>,
  release: () => void,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { value, done } = await reader.read();
      if (done) {
        release();
        controller.close();
        return;
      }
      controller.enqueue(value);
    },
    cancel(reason) {
      release();
      return reader.cancel(reason);
    },
  });
}
