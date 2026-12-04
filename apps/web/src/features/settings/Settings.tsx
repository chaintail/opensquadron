/** S02: where the app reads the chain from, and how it behaves on this device. */
import { useEffect, useState } from "react";
import { Button, Glyph, Sheet } from "@opensquadron/ui-web";
import { Link, useSettings } from "../../app/index.ts";
import { EXPLORERS } from "../../app/index.ts";
import { normalizeEndpoint, normalizeOrigin } from "../../app/settings.ts";
import type { Explorer } from "../../app/index.ts";
import { Chevron, Dots, Field, Group, Head, HealthDot, Line, List, Page } from "../connect/bridge/ui.tsx";
import { summary } from "../notifications/store.ts";
import { usePrefs } from "../notifications/usePrefs.ts";
import { compareProbes, probeEndpoint, sameProvider, shortHost, slotText } from "./probe.ts";
import type { Probe, Verdict } from "./probe.ts";

type Which = 1 | 2;
type Run = { state: "idle" } | { state: "testing" } | { state: "done"; probes: [Probe, Probe]; verdict: Verdict };

const EXPLORER_NAMES: Record<Explorer, string> = { solscan: "Solscan", "solana-explorer": "Solana Explorer", solanafm: "SolanaFM" };
const post = (url: string, init: Parameters<typeof fetch>[1]) => fetch(url, init);

function EndpointRow({ which, url, probe, testing, onEdit }: { which: Which; url: string | null; probe: Probe | undefined; testing: boolean; onEdit: () => void }) {
  const dot = testing || probe === undefined ? "idle" : probe.ok ? "ok" : "danger";
  const latency = testing ? "Testing" : probe === undefined ? "—" : probe.ok ? `${probe.ms} ms` : "—";
  return (
    <li>
      <button type="button" className="ob-row ob-row--endpoint" onClick={onEdit} data-testid={`s02-rpc-${which}`}>
        <span className="ob-row__top">
          <span className="os-t-body">{`Endpoint ${which}`}</span>
          <span className="os-src ob-latency" data-testid={`s02-rpc-${which}-latency`}>{latency}</span>
          <HealthDot health={dot} testId={`s02-rpc-${which}-dot`} />
          <Chevron />
        </span>
        <span className="os-t-mono ob-row__name" title={url ?? undefined} style={{ color: url ? "var(--color-text-primary)" : "var(--color-text-muted)" }}>
          {url ? shortHost(url, 44) : "None"}
        </span>
      </button>
    </li>
  );
}

function EndpointSheet({ which, url, other, onClose }: { which: Which | null; url: string | null; other: string | null; onClose: () => void }) {
  const { update } = useSettings();
  const [value, setValue] = useState("");
  const [tested, setTested] = useState<{ for: string; probe: Probe } | "testing" | null>(null);
  const [problem, setProblem] = useState<"invalid" | "sameProvider" | null>(null);
  useEffect(() => {
    if (which !== null) {
      setValue(url ?? "");
      setTested(null);
      setProblem(null);
    }
  }, [which, url]);

  const normal = normalizeEndpoint(value);
  const invalid = value.trim() !== "" && normal === null;
  const good = tested !== null && tested !== "testing" && tested.probe.ok && tested.for === normal;
  const run = async () => {
    if (normal === null) {
      setProblem("invalid");
      return;
    }
    setTested("testing");
    setProblem(null);
    setTested({ for: normal, probe: await probeEndpoint(normal, post) });
  };
  const save = () => {
    if (normal === null || which === null) return;
    if (other !== null && sameProvider(normal, other)) {
      setProblem("sameProvider");
      return;
    }
    const result = update(which === 1 ? { rpcPrimary: normal } : { rpcSecondary: normal });
    if (result.ok) onClose();
    else setProblem("sameProvider");
  };
  const error = invalid || problem === "invalid" ? "That is not an https URL." : problem === "sameProvider" ? "Both endpoints are the same provider. Use two providers." : undefined;

  return (
    <Sheet open={which !== null} onClose={onClose} label="Edit endpoint" title="Edit endpoint" meta={which === null ? undefined : `Endpoint ${which}`} testId="s02-edit">
      <form className="ob-sheet" noValidate onSubmit={(e) => { e.preventDefault(); void run(); }}>
        <Field
          label="URL"
          error={error}
          inputProps={{
            value,
            inputMode: "url",
            placeholder: "https://",
            autoFocus: true,
            onChange: (e) => {
              setValue(e.target.value);
              setTested(null);
              setProblem(null);
            },
          }}
          testId="s02-edit-url"
          errorTestId="s02-edit-error"
        />
        {tested !== null && tested !== "testing" ? (
          tested.probe.ok ? <Line tone="pass" testId="s02-edit-result" live>{`${tested.probe.ms} ms`}</Line> : <Line tone="stop" testId="s02-edit-result" live>{`Endpoint ${which ?? ""} did not answer.`}</Line>
        ) : null}
        <div className="ob-actions">
          <Button wide type="submit" disabled={tested === "testing" || normal === null} testId="s02-edit-test">
            {tested === "testing" ? <Dots /> : null}
            {tested === "testing" ? "Testing" : "Test"}
          </Button>
          <Button tone="primary" wide disabled={!good} onClick={save} testId="s02-edit-save">Save</Button>
        </div>
      </form>
    </Sheet>
  );
}

function ServerSheet({ open, url, onClose }: { open: boolean; url: string; onClose: () => void }) {
  const { update } = useSettings();
  const [value, setValue] = useState("");
  const [invalid, setInvalid] = useState(false);
  useEffect(() => {
    if (open) {
      setValue(url);
      setInvalid(false);
    }
  }, [open, url]);
  const save = () => {
    const ok = value.trim() === "" || normalizeOrigin(value) !== null;
    if (!ok) return setInvalid(true);
    if (update({ serverUrl: value }).ok) onClose();
    else setInvalid(true);
  };
  return (
    <Sheet open={open} onClose={onClose} label="Server" title="Server" testId="s02-server-sheet">
      <form className="ob-sheet" noValidate onSubmit={(e) => { e.preventDefault(); save(); }}>
        <Field
          label="URL"
          error={invalid ? "That is not an https URL." : undefined}
          inputProps={{ value, inputMode: "url", placeholder: "https://", autoFocus: true, onChange: (e) => { setValue(e.target.value); setInvalid(false); } }}
          testId="s02-server-url"
          errorTestId="s02-server-error"
        />
        <Button tone="primary" wide type="submit" testId="s02-server-save">Save</Button>
      </form>
    </Sheet>
  );
}

function ExplorerSheet({ open, current, onClose }: { open: boolean; current: Explorer; onClose: () => void }) {
  const { update } = useSettings();
  return (
    <Sheet open={open} onClose={onClose} label="Explorer" title="Explorer" testId="s02-explorer-sheet">
      <List label="Explorer">
        {EXPLORERS.map((id) => (
          <li key={id}>
            <button type="button" className="ob-row" data-testid={`s02-explorer-${id}`} onClick={() => { update({ explorer: id }); onClose(); }}>
              <span className="ob-choice-row">
                <span className="os-t-body">{EXPLORER_NAMES[id]}</span>
                {id === current ? <span className="ob-check"><Glyph name="check" /></span> : null}
              </span>
            </button>
          </li>
        ))}
      </List>
    </Sheet>
  );
}

export function Settings() {
  const { settings, pair } = useSettings();
  const { prefs } = usePrefs();
  const [run, setRun] = useState<Run>({ state: "idle" });
  const [editing, setEditing] = useState<Which | null>(null);
  const [server, setServer] = useState(false);
  const [explorer, setExplorer] = useState(false);

  const [first, second] = pair.pair;
  const providers = second !== null && sameProvider(first, second);
  const testing = run.state === "testing";

  const test = async () => {
    setRun({ state: "testing" });
    const a = await probeEndpoint(first, post);
    const b = second === null ? ({ ok: false } as Probe) : await probeEndpoint(second, post);
    setRun({ state: "done", probes: [a, b], verdict: compareProbes(a, b) });
  };
  // A change of endpoints makes an earlier result stale.
  useEffect(() => setRun({ state: "idle" }), [first, second]);

  const probes = run.state === "done" ? run.probes : undefined;

  return (
    <Page testId="s02">
      <Head title="Settings" />

      <Group title="Endpoints">
        <List label="Endpoints">
          <EndpointRow which={1} url={first} probe={probes?.[0]} testing={testing} onEdit={() => setEditing(1)} />
          <EndpointRow which={2} url={second} probe={probes?.[1]} testing={testing} onEdit={() => setEditing(2)} />
        </List>
        <div className="ob-stack" style={{ alignItems: "flex-start", marginTop: "var(--spacing-2)" }}>
          <Button onClick={() => void test()} disabled={testing} testId="s02-rpc-test">
            {testing ? <Dots /> : null}
            {testing ? "Testing" : "Test endpoints"}
          </Button>
          {providers ? (
            <Line tone="review" testId="s02-rpc-result">Both endpoints are the same provider. Use two providers.</Line>
          ) : run.state === "done" ? (
            run.verdict.kind === "agree" ? (
              <Line tone="pass" testId="s02-rpc-result" live>{`Both endpoints answer and agree at slot ${slotText(run.verdict.slot)}.`}</Line>
            ) : run.verdict.kind === "down" ? (
              <Line tone="stop" testId="s02-rpc-result" live>{`Endpoint ${run.verdict.which} did not answer.`}</Line>
            ) : (
              <Line tone="stop" testId="s02-rpc-result" live>Endpoints disagree. Nothing to sign.</Line>
            )
          ) : null}
        </div>
      </Group>

      <Group title="Network">
        <List label="Network">
          <li>
            <button type="button" className="ob-row" onClick={() => setServer(true)} data-testid="s02-server">
              <span className="os-t-body ob-row__label">Server</span>
              <span className="ob-row__value">
                <span className={settings.serverUrl === "" ? "os-t-body" : "os-t-mono"}>{settings.serverUrl === "" ? "None" : shortHost(settings.serverUrl)}</span>
              </span>
              <Chevron />
            </button>
          </li>
          <li>
            <div className="ob-row" data-testid="s02-network">
              <span className="os-t-body ob-row__label">Network</span>
              <span className="ob-row__value os-t-body">{settings.network === "mainnet-beta" ? "Mainnet" : "Devnet"}</span>
              <span className="ob-chev-gap" aria-hidden="true" />
            </div>
          </li>
          <li>
            <button type="button" className="ob-row" onClick={() => setExplorer(true)} data-testid="s02-explorer">
              <span className="os-t-body ob-row__label">Explorer</span>
              <span className="ob-row__value os-t-body">{EXPLORER_NAMES[settings.explorer]}</span>
              <Chevron />
            </button>
          </li>
        </List>
      </Group>

      <Group title="Notifications">
        <List label="Notifications">
          <li>
            <Link to="/notifications" className="ob-row" data-testid="s02-notifications">
              <span className="os-t-body ob-row__label">Notifications</span>
              <span className="ob-row__value os-t-body" data-testid="s02-notifications-summary">{summary(prefs)}</span>
              <Chevron />
            </Link>
          </li>
        </List>
      </Group>

      <EndpointSheet which={editing} url={editing === 1 ? first : editing === 2 ? second : null} other={editing === 1 ? second : editing === 2 ? first : null} onClose={() => setEditing(null)} />
      <ServerSheet open={server} url={settings.serverUrl} onClose={() => setServer(false)} />
      <ExplorerSheet open={explorer} current={settings.explorer} onClose={() => setExplorer(false)} />
    </Page>
  );
}
