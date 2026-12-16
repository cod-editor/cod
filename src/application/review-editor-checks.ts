import { randomUUID } from "node:crypto";

type Receipt = { reviewId: string; closed: true };
type Commit<T> = (editorFenceHeld: () => boolean) => Promise<T>;
type Requests = (request: { challenge: string; reviewId: string }) => void;

export class ReviewEditorChecks<T = Receipt> {
  private readonly pending = new Map<
    string,
    {
      timeout: ReturnType<typeof setTimeout>;
      commit: Commit<T>;
      resolve: (value: T) => void;
      reject: (error: unknown) => void;
    }
  >();

  request(reviewId: string, send: Requests, commit: Commit<T>): Promise<T> {
    const challenge = randomUUID();
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(challenge);
        reject(new Error("Could not check the Review editor on this desktop"));
      }, 5_000);
      this.pending.set(challenge, { timeout, commit, resolve, reject });
      try {
        send({ challenge, reviewId });
      } catch (error) {
        clearTimeout(timeout);
        this.pending.delete(challenge);
        reject(error);
      }
    });
  }

  disconnect() {
    for (const { timeout, reject } of this.pending.values()) {
      clearTimeout(timeout);
      reject(
        new Error("The desktop disconnected before checking the Review editor"),
      );
    }
    this.pending.clear();
  }

  async acknowledge(
    challenge: string,
    ready: boolean,
    editorFenceHeld: () => boolean,
  ) {
    const request = this.pending.get(challenge);
    if (!request) throw new Error("Review editor check has ended");
    clearTimeout(request.timeout);
    this.pending.delete(challenge);
    if (!ready) {
      request.reject(
        new Error("Save or cancel the unfinished Review comment first"),
      );
      return;
    }
    try {
      request.resolve(await request.commit(editorFenceHeld));
    } catch (error) {
      request.reject(error);
    }
  }
}
