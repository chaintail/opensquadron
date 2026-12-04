/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Origin of the OpenSquadron server for this deployment. Public; never a secret. */
  readonly VITE_SERVER_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
