export class LiveDataError extends Error {
  readonly code: "NOT_FOUND" | "UNAVAILABLE" | "ENDPOINT_MISMATCH" | "INVALID_DATA";
  constructor(code: LiveDataError["code"], message: string) {
    super(message);
    this.name = "LiveDataError";
    this.code = code;
  }
}

export function unavailable(message: string): never {
  throw new LiveDataError("UNAVAILABLE", message);
}

/** Cancellation also works with injected readers that cannot cancel their underlying transport. */
export function abortable<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve().then(() => { signal.throwIfAborted(); return run(); }).then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}
