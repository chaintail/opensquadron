/** Device preferences and the connection used for verified reads. */
import { useId, useState } from "react";
import { Button, Glyph, Segmented, Sheet } from "@opensquadron/ui-web";
import { EXPLORERS, Link, navigate, useOpenConnection, useSettings } from "../../app/index.ts";
import { applyPatch, endpointPair, normalizeOrigin } from "../../app/settings.ts";
import { SETTINGS_ENV } from "../../app/SettingsProvider.tsx";
import type { Explorer, Theme } from "../../app/settings.ts";
import { Chevron, Field, Group, Head, Line, List, Page } from "../connect/bridge/ui.tsx";
import { summary } from "../notifications/store.ts";
import { usePrefs } from "../notifications/usePrefs.ts";
import { memberDestination } from "../connect/memberSession.ts";
import { Endpoints, useEndpointCheck } from "./Endpoints.tsx";
import { SetupHelp } from "./SetupHelp.tsx";
import { serviceOff } from "./setup.ts";
import { shortHost } from "./probe.ts";

const EXPLORER_NAMES: Record<Explorer, string> = {
  solscan: "Solscan",
  "solana-explorer": "Solana Explorer",
  solanafm: "SolanaFM",
};

function ServerForm({ onClose }: { onClose: () => void }) {
  const { settings, pair, update } = useSettings();
  const [value, setValue] = useState(settings.serverUrl);
  const patch = { serverUrl: value };
  const draft = applyPatch(settings, patch);
  const supplied = normalizeOrigin(SETTINGS_ENV.serverUrl);
  const destination = draft.ok ? memberDestination(window.location.origin, draft.settings.serverUrl, SETTINGS_ENV.serverUrl) : undefined;
  const next = draft.ok ? endpointPair(draft.settings).pair : undefined;
  const changed = next && next.some((url, i) => pair.pair[i] !== url);
  const error = draft.ok ? undefined : draft.error.problem === "sameHost"
    ? "This server would use the same provider for both endpoints. Change an endpoint first."
    : "Enter an HTTPS origin without a path, query or credentials.";
  return (
    <form className="ob-sheet" noValidate onSubmit={(event) => {
      event.preventDefault();
      if (draft.ok && update(patch).ok) onClose();
    }}>
      <Field
        label="Server URL"
        hint="Use a trusted OpenSquadron server. Leave this blank for RPC only."
        error={error}
        inputProps={{ value, inputMode: "url", autoComplete: "off", spellCheck: false, placeholder: "https://", autoFocus: true, onChange: (event) => setValue(event.target.value) }}
        testId="s02-server-url"
        errorTestId="s02-server-error"
      />
      {destination && <Line testId="s02-server-access" live>
        {destination.ok
          ? "This app allows member sign-in at this address. Saving does not test the service."
          : serviceOff(destination.reason).detail}
      </Line>}
      {changed && <Line tone="review" testId="s02-server-pair">
        {next[1] ? "This changes your default RPC providers. Test both endpoints after saving."
          : "This leaves only one RPC provider. Set up a second endpoint before signing."}
      </Line>}
      {supplied && value !== supplied && <Button tone="line" wide onClick={() => setValue(supplied)}
        testId="s02-server-default">Use app server</Button>}
      <Button tone="primary" wide type="submit" disabled={!draft.ok} testId="s02-server-save">Save</Button>
    </form>
  );
}

/** Remount the test and any open editor when the network or provider pair changes. */
function Setup({ onServer, onNetwork }: { onServer(): void; onNetwork(): void }) {
  const check = useEndpointCheck();
  const helpButton = useId();
  return <>
    <Head title="Settings" action={<Button id={helpButton} tone="quiet" glyph="doc" aria-haspopup="dialog"
      onClick={() => navigate("/settings?help=setup", { replace: true })} testId="s02-help">Help and setup</Button>} />
    <Endpoints check={check} />
    <SetupHelp triggerId={helpButton} check={check} onServer={onServer} onNetwork={onNetwork} />
  </>;
}

export function Settings() {
  const { settings, pair, update } = useSettings();
  const { prefs } = usePrefs();
  const openConnection = useOpenConnection();
  const [server, setServer] = useState(false);
  const [explorer, setExplorer] = useState(false);

  return (
    <Page testId="s02">
      <Setup key={JSON.stringify([settings.network, settings.serverUrl, ...pair.pair])}
        onServer={() => setServer(true)} onNetwork={openConnection} />

      <Group title="Connection">
        <List label="Connection">
          <li>
            <button type="button" className="ob-row" onClick={openConnection} data-testid="s02-network">
              <span className="os-t-body ob-row__label">Network</span>
              <span className="ob-row__value os-t-body">{settings.network === "mainnet-beta" ? "Mainnet" : "Devnet"}</span>
              <Chevron />
            </button>
          </li>
          <li>
            <button type="button" className="ob-row" onClick={() => setServer(true)} data-testid="s02-server">
              <span className="os-t-body ob-row__label">Server</span>
              <span className="ob-row__value">
                <span className={settings.serverUrl ? "os-t-mono" : "os-t-body"}>{settings.serverUrl ? shortHost(settings.serverUrl) : "None"}</span>
              </span>
              <Chevron />
            </button>
          </li>
        </List>
      </Group>

      <Group title="Preferences">
        <List label="Preferences">
          <li>
            <button type="button" className="ob-row" onClick={() => setExplorer(true)} data-testid="s02-explorer">
              <span className="os-t-body ob-row__label">Explorer</span>
              <span className="ob-row__value os-t-body">{EXPLORER_NAMES[settings.explorer]}</span>
              <Chevron />
            </button>
          </li>
          <li>
            <Link to="/notifications" className="ob-row" data-testid="s02-notifications">
              <span className="os-t-body ob-row__label">Notifications</span>
              <span className="ob-row__value os-t-body" data-testid="s02-notifications-summary">{summary(prefs)}</span>
              <Chevron />
            </Link>
          </li>
          <li className="ob-row ob-appearance">
            <span className="os-t-body ob-row__label">Appearance</span>
            <Segmented<Theme>
              label="Appearance"
              value={settings.theme ?? "system"}
              onChange={(theme) => update({ theme })}
              testId="s02-theme"
              options={[
                { value: "system", label: "System" },
                { value: "day", label: "Day" },
                { value: "night", label: "Night" },
              ]}
            />
          </li>
        </List>
      </Group>

      <Sheet open={server} onClose={() => setServer(false)} label="Server" title="Server" testId="s02-server-sheet">
        {server && <ServerForm onClose={() => setServer(false)} />}
      </Sheet>
      <Sheet open={explorer} onClose={() => setExplorer(false)} label="Explorer" title="Explorer" testId="s02-explorer-sheet">
        <List label="Explorer">
          {EXPLORERS.map((id) => (
            <li key={id}>
              <button type="button" className="ob-row" aria-pressed={id === settings.explorer} data-testid={`s02-explorer-${id}`}
                onClick={() => { update({ explorer: id }); setExplorer(false); }}>
                <span className="ob-choice-row">
                  <span className="os-t-body">{EXPLORER_NAMES[id]}</span>
                  {id === settings.explorer && <span className="ob-check"><Glyph name="check" /></span>}
                </span>
              </button>
            </li>
          ))}
        </List>
      </Sheet>
    </Page>
  );
}
