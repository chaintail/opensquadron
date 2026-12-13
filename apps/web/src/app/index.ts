/**
 * @opensquadron/web: application shell. What screens and panels may use from it.
 *
 * Screens register under src/features/<name>/route.tsx and detail panels under
 * src/panels/<DetailPanelId>/panel.tsx; the shell discovers both with import.meta.glob.
 * See registry.ts for the exact exports a folder provides.
 */
export type { NavEntry, RouteDef } from "./registry.ts";
export { Link, navigate, useLocation, useNavigate, useParams, useStickyParams } from "./router.tsx";
export type { LinkProps, Location } from "./router.tsx";
export type { Params } from "./match.ts";
export { DetailPanels, panelIds } from "./DetailPanels.tsx";
export { useSettings } from "./SettingsProvider.tsx";
export type { SettingsApi } from "./SettingsProvider.tsx";
export { explorerUrl, EXPLORERS, NETWORKS, PUBLIC_RPC } from "./settings.ts";
export type { Explorer, Network, PairResult, Settings, SettingsError, SettingsPatch } from "./settings.ts";
export { useIdentity } from "./identity.tsx";
export type { Identity, IdentityApi } from "./identity.tsx";
export { assetLabel, isAddress, shortAddress } from "./address.ts";
export { Dialog } from "./Dialog.tsx";
export { IdentityControl, useOpenConnection, useOpenIdentity } from "./IdentityControl.tsx";
export { goBack, usePushedScreen } from "./pushed.tsx";
export { errorMessage, isRpcFailure, rateLimit, readErrorLine, readFailure, readWait, rpcMessage } from "./readError.ts";
export type { RateLimit } from "./readError.ts";
export { ReadErrorText } from "./ReadErrorText.tsx";
export type { PushedScreen } from "./pushed.tsx";
