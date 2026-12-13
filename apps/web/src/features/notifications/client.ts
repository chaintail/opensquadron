/** Dedicated development preview, explicitly installed by the isolated screen harness. */
export interface LinkStart {
  /** Example code displayed by screen tests. */
  code: string;
}

/** The injected screen harness can simulate a disabled provider. */
export type LinkStatus = { linked: true; handle: string } | { linked: false; off?: true };

export interface NotifyClient {
  readonly preview?: boolean;
  status(): Promise<LinkStatus>;
  startLink(): Promise<LinkStart>;
  checkLink(code: string): Promise<LinkStatus>;
  sendTest(): Promise<{ delivered: boolean }>;
  unlink(): Promise<void>;
}

type Factory = (scope: string) => NotifyClient;
let injected: Factory | null = null;

/** Tests inject a fresh transport for each identity, server and network. */
export function setNotifyClient(factory: Factory | null): void {
  injected = factory;
}

export function hasPreview(): boolean {
  return import.meta.env.DEV && injected !== null;
}

export function getNotifyClient(scope: string): NotifyClient | null {
  return import.meta.env.DEV && injected ? injected(scope) : null;
}
