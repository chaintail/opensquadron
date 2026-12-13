import { useState } from "react";
import { Button, Glyph } from "@opensquadron/ui-web";
import { Link } from "../../app/index.ts";
import { COMPANION_ID } from "./companion.ts";
import { compatibility, destinations, DEVICES, initialDevice, initialIntent, REQUESTS } from "./compatibility.ts";
import type { Condition, Device, Intent } from "./compatibility.ts";
import type { Site, Vault } from "./sites.ts";
import type { FollowUp } from "./outcome.ts";

export function SetupGuide({ inReview = false }: { inReview?: boolean }) {
  return (
    <details className="os-apps-guide" data-testid={inReview ? "apps-review-setup" : "apps-setup"}>
      <summary className="os-t-body"><Glyph name="key" /> Chrome companion setup <Glyph name="caret" /></summary>
      <p className="os-t-body">Check that the site can wait for a proposal first. Use Chrome 116 or later. There’s no store listing. Never install a copy supplied by the requesting site.</p>
      <ol className="os-t-body">
        <li>In chrome://extensions, enable Developer mode. Choose <strong>Load unpacked</strong> and select the reviewed companion folder containing manifest.json.</li>
        <li>Refresh Apps on app.opensquadron.com in the same Chrome profile. Choose a mainnet vault, two independent providers and a member wallet with Propose permission.</li>
        <li>Choose <strong>Open with companion</strong>. In the site tab, open OpenSquadron Companion from Chrome’s Extensions menu. Compare the full origin and vault before choosing <strong>Share vault address</strong>.</li>
      </ol>
      <p className="os-t-caption">After an update, reload it and refresh Apps. The expected ID is <code>{COMPANION_ID}</code>. The ID alone can’t verify a build.</p>
    </details>
  );
}

const explanation = {
  wallet: "Connect a member wallet in OpenSquadron to create proposals.",
  permission: "This member can’t create proposals. Choose a wallet with Propose permission.",
  providers: "Choose two independent mainnet providers before connecting a vault.",
};

interface Props {
  multisig: string;
  site: Site;
  vault: Vault;
  installed: boolean;
  condition: Condition;
  followUps: readonly FollowUp[];
  onClose: () => void;
  onOpen: () => void;
  onSettings: () => void;
}

/** An intent chooser, never an automatic probe of the third-party website. */
export function SiteDecision({ multisig, site, vault, installed, condition, followUps, onClose, onOpen, onSettings }: Props) {
  const [device, setDevice] = useState<Device>(() => initialDevice(navigator.userAgent));
  const [intent, setIntent] = useState(() => initialIntent(site.kind));
  const { route, message } = compatibility(device, intent, condition !== "network");
  const links = destinations(multisig, vault.index);
  const desktop = route === "companion";
  const available = desktop && installed;
  const eligible = available && condition === "ok";
  return (
    <>
      <div className="os-apps-destination">
        <span className="os-t-label">Vault {vault.index} · {condition === "network" ? "Devnet" : "Solana mainnet"}</span>
        <code dir="ltr" className="os-t-mono-small">{vault.address}</code>
      </div>
      <div className="os-apps-choices">
        <label className="os-t-caption">Device
          <select className="os-t-body" value={device} data-testid="apps-device"
            onChange={(e) => setDevice(e.currentTarget.value as Device)}>
            {Object.entries(DEVICES).map(([value, label]) => <option value={value} key={value}>{label}</option>)}
          </select>
        </label>
        <label className="os-t-caption">What does the site need?
          <select className="os-t-body" value={intent} data-testid="apps-intent"
            onChange={(e) => setIntent(e.currentTarget.value as Intent)}>
            {Object.entries(REQUESTS).map(([value, label]) => <option value={value} key={value}>{label}</option>)}
          </select>
        </label>
      </div>
      <div role="status" aria-atomic="true" className="os-apps-advice os-t-body" data-testid="apps-advice" data-route={route}>
        {route === "blocked" ? (
          <strong>This request can’t use a vault proposal</strong>
        ) : route === "android" ? (
          <strong>Use Apps in OpenSquadron for Android</strong>
        ) : available ? (
          <strong>Check before sharing your vault</strong>
        ) : (
          <strong>Your vault stays disconnected</strong>
        )}
        {route === "android" && <>
          <p>The Android Chrome wallet picker connects only your member account to OpenSquadron.</p>
          <p>In Apps, choose Vault {vault.index} and open the exact site above. Select OpenSquadron in its wallet list. Compare the address before tapping <strong>Connect vault</strong>. This reveals balances and activity. Use Disconnect to end access.</p>
        </>}
        <p>{message}</p>
        {route !== "blocked" && <p>The vault must be the fee payer and only signer. {(available || route === "android")
          ? "Compatible sites can get a proposal number and status. They can’t get a signature."
          : "The site can’t get a signature."}</p>}
        {desktop && !installed && <p>We couldn’t find the companion in this Chrome profile.</p>}
        {available && intent === "swap" && <p>Choosing <strong>Check route</strong> sends the vault and quote inputs to Jupiter.</p>}
        {available && condition !== "ok" && condition !== "network" && <p>{explanation[condition]}</p>}
        {eligible && <p>Sharing reveals balances and activity. Use Disconnect in Apps or the toolbar to switch sites or vaults.</p>}
      </div>
      {followUps.length ? <div className="os-apps-advice" data-testid="apps-before-repeat">
        <p className="os-t-body">If you’ve already tried this request, check the previous submission before creating another.</p>
        <div className="os-apps-actions">
          {followUps.map(item => <Link className="os-btn os-btn--secondary" key={item.href} to={item.href}>{item.label}</Link>)}
        </div>
      </div> : <p className="os-t-caption os-muted">Site error after submission? <Link to={links.proposals} data-testid="apps-check-proposals">Check Proposals</Link> before trying again.</p>}
      {eligible && (
        <Button wide tone="primary" testId="apps-connect" onClick={onOpen}>Open with companion</Button>
      )}
      {available && condition !== "ok" && condition !== "network" && (
        <Button wide tone="primary" testId="apps-member-settings" onClick={onSettings}>
          {condition === "providers" ? "Review providers" : condition === "wallet" ? "Connect a wallet" : "Switch wallet"}
        </Button>
      )}
      {route !== "blocked" && (
        <div className="os-apps-alternative">
          {intent === "payment" ? <>
            <p className="os-t-body">Import an unsigned payment export without site access. The site gets no receipt.</p>
            <div className="os-apps-actions">
              <Link to={links.import} className="os-btn os-btn--secondary" data-testid="apps-use-import">Import transaction</Link>
              <Link to={links.send} className="os-btn os-btn--quiet" data-testid="apps-use-send">Start a new payment</Link>
            </div>
          </> : <>
            <p className="os-t-body">Import handles payments. To swap without connecting, get a new quote here. It won’t complete the website request.</p>
            <Link to={links.swap} className="os-btn os-btn--secondary" data-testid="apps-use-swap">Start a separate swap</Link>
          </>}
        </div>
      )}
      {desktop && !installed && <SetupGuide inReview />}
      <a className="os-btn os-btn--secondary" href={site.origin + "/"} target="_blank" rel="noopener noreferrer"
        data-testid="apps-open-site" onClick={onClose}>
        <Glyph name="external" /> Visit without connecting
      </a>
      <Button wide tone="quiet" onClick={onClose}>Cancel</Button>
    </>
  );
}
