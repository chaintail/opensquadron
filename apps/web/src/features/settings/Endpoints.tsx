import { useEffect, useRef, useState } from "react";
import { Button, Sheet } from "@opensquadron/ui-web";
import { Link, useSettings } from "../../app/index.ts";
import { applyPatch, primaryEndpoint, secondaryEndpoint, SECONDARY_PUBLIC_RPC } from "../../app/settings.ts";
import { Chevron, Dots, Field, Group, HealthDot, Line, List } from "../connect/bridge/ui.tsx";
import { compareProbes, probeEndpoint, shortHost, slotText } from "./probe.ts";
import type { Probe } from "./probe.ts";
import { rpcHelp } from "./setup.ts";
import type { EndpointNumber as Which, PairProbes } from "./setup.ts";

type Run<T> = null | "testing" | T;
const sameProvider = "Choose a different RPC provider. Two subdomains of one provider count as one.";
const post = (url: string, init: RequestInit) => fetch(url, init);

function useProbe<T>() {
  const [result, setResult] = useState<Run<T>>(null);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const reset = () => {
    controller.current?.abort();
    setResult(null);
  };
  const run = async (request: (signal: AbortSignal) => Promise<T>) => {
    controller.current?.abort();
    const next = new AbortController();
    controller.current = next;
    setResult("testing");
    const response = await request(next.signal);
    if (!next.signal.aborted) setResult(response);
  };
  return { result, reset, run };
}

function failure(which: Which, probe: Probe) {
  if (!probe.ok && probe.denied) {
    return `Endpoint ${which} refused access. Check your access settings or use a provider that accepts browser requests.`;
  }
  return !probe.ok && probe.limited
    ? `Endpoint ${which} is rate limited. Wait a moment or switch providers.`
    : `Endpoint ${which} didn’t return account data. Check the URL and your connection.`;
}

function EndpointRow({ which, url, probe, testing, onEdit }: {
  which: Which; url: string | null; probe?: Probe | undefined; testing: boolean; onEdit: () => void;
}) {
  const dot = !probe ? "idle" : probe.ok ? "ok" : "danger";
  const latency = testing ? "Testing" : !probe ? "Untested" : probe.ok ? `${probe.ms} ms` : "Failed";
  return (
    <li>
      <button type="button" className="ob-row ob-row--endpoint" onClick={onEdit} data-testid={`s02-rpc-${which}`}>
        <span className="ob-row__top">
          <span className="os-t-label">{`Endpoint ${which}`}</span>
          {url && <span className="os-src ob-latency" data-testid={`s02-rpc-${which}-latency`}>{latency}</span>}
          {url && <HealthDot health={dot} testId={`s02-rpc-${which}-dot`} />}
          <Chevron />
        </span>
        {url ? <span className="os-t-mono ob-row__name">{shortHost(url, 44)}</span> :
          <span className="os-t-body-small os-muted">Not set</span>}
      </button>
    </li>
  );
}

function EndpointEditor({ which, url, onClose }: { which: Which; url: string | null; onClose: () => void }) {
  const { settings, update } = useSettings();
  const [value, setValue] = useState(url ?? "");
  const { result, run, reset } = useProbe<Probe>();
  const field = which === 1 ? "rpcPrimary" : "rpcSecondary";
  const custom = settings[field] !== null;
  const usingDefault = custom && value.trim() === "";
  const patch = { [field]: value };
  // The app resolves proxy paths against the configured server and applies the signing pair check.
  const draft = applyPatch(settings, patch);
  const endpoint = !draft.ok || (!custom && !value.trim()) ? null : which === 1 ? primaryEndpoint(draft.settings) : secondaryEndpoint(draft.settings);
  const error = draft.ok ? undefined : draft.error.problem === "sameHost" ? sameProvider : "Enter an HTTPS URL. HTTP is available only on this device.";
  const fallback = SECONDARY_PUBLIC_RPC[settings.network];
  const recommend = !url && which === 2 && applyPatch(settings, { rpcSecondary: fallback }).ok;
  const ready = result && result !== "testing" && result.ok;
  const remove = usingDefault && draft.ok && endpoint === null;
  const change = (next: string) => {
    reset();
    setValue(next);
  };

  return (
    <form className="ob-sheet" noValidate onSubmit={(event) => {
      event.preventDefault();
      if (endpoint && result !== "testing") void run((signal) => probeEndpoint(endpoint, post, { signal }));
    }}>
      <Field
        label="RPC URL"
        error={error}
        hint={usingDefault ? (endpoint ? `Test the default provider at ${shortHost(endpoint)}.` : "Removing this endpoint stops verified reads.") :
          `Choose a provider for ${settings.network === "mainnet-beta" ? "Mainnet" : "Devnet"}. Test the URL before saving it on this device.`}
        inputProps={{ value, inputMode: "url", placeholder: "https://", autoFocus: true, onChange: (event) => change(event.target.value) }}
        testId="s02-edit-url"
        errorTestId="s02-edit-error"
      />
      {recommend && value.trim() === "" && (
        <Button tone="line" wide onClick={() => change(fallback)} testId="s02-public">Use {shortHost(fallback)}</Button>
      )}
      {result && result !== "testing" && (
        <Line tone={result.ok ? "pass" : "stop"} testId="s02-edit-result" live>
          {result.ok ? `Received account data in ${result.ms} ms.` : failure(which, result)}
        </Line>
      )}
      <div className="ob-actions">
        {!remove && <Button type="submit" disabled={result === "testing" || !endpoint} testId="s02-edit-test">
          {result === "testing" ? <><Dots /> Testing</> : "Test"}
        </Button>}
        <Button tone={remove ? "danger" : "primary"} disabled={!ready && !remove} onClick={() => {
          if ((ready || remove) && update(patch).ok) onClose();
        }} testId="s02-edit-save">{remove ? "Remove endpoint" : usingDefault ? "Use default" : "Save"}</Button>
      </div>
      {custom && value.trim() !== "" && <Button tone="quiet" onClick={() => change("")} testId="s02-default">Clear custom URL</Button>}
    </form>
  );
}

function Outcome({ probes }: { probes: PairProbes }) {
  const { settings, pair } = useSettings();
  const help = rpcHelp(settings.network === "devnet" ? "Devnet" : "Mainnet", pair, probes);
  const verdict = compareProbes(...probes);
  if (verdict.kind === "agree") {
    return <Line tone="pass" testId="s02-rpc-result" live>Both providers returned matching account data. Latest slot {slotText(verdict.slot)}.</Line>;
  }
  const message = verdict.kind === "disagree" ? "The providers disagree. Check that both use the same network." :
    verdict.which === "both" ? "Neither endpoint returned account data. Check your connection and both URLs." :
      failure(verdict.which, probes[verdict.which - 1]!);
  return <>
    <Line tone="stop" testId="s02-rpc-result" live>
      {help.denied ? help.status + ". " + help.detail :
        help.limited ? help.status + ". Wait before testing again." : message}
    </Line>
    <Link replace className="s02-rpc-help os-btn os-btn--quiet" to="/settings?help=rpc" data-testid="s02-rpc-help">Get help</Link>
  </>;
}

/** Shared by Settings and its help sheet. Only an explicit test starts a request. */
export function useEndpointCheck() {
  const { pair } = useSettings();
  const [editing, setEditing] = useState<Which | null>(null);
  const { result, run } = useProbe<PairProbes | [Probe]>();
  const testing = result === "testing";
  const results = result && result !== "testing" ? result : undefined;
  const probes = results?.length === 2 ? results : undefined;
  const single = results?.length === 1 ? results[0] : undefined;
  const testPrimary = () => {
    if (pair.ok || pair.problem !== "secondMissing" || testing) return;
    void run(async signal => [await probeEndpoint(pair.pair[0], post, { signal })]);
  };
  const test = () => {
    const [first, second] = pair.pair;
    if (!pair.ok || !second || testing) return;
    void run(signal => Promise.all([
      probeEndpoint(first, post, { signal }),
      probeEndpoint(second, post, { signal }),
    ]));
  };
  return { editing, setEditing, probes, single, testing, test, testPrimary };
}

export type EndpointCheck = ReturnType<typeof useEndpointCheck>;

export function Endpoints({ check }: { check: EndpointCheck }) {
  const { pair } = useSettings();
  const [first, second] = pair.pair;
  const { editing, setEditing, probes, single, testing, test, testPrimary } = check;

  return (
    <Group title="RPC endpoints">
      <List label="RPC endpoints">
        <EndpointRow which={1} url={first} probe={probes?.[0] ?? single} testing={testing} onEdit={() => setEditing(1)} />
        <EndpointRow which={2} url={second} probe={probes?.[1]} testing={testing} onEdit={() => setEditing(2)} />
      </List>
      <div className="ob-check-rpc">
        {pair.ok && second ? (
          <>
            {probes ? <Outcome probes={probes} /> : <Line>Two providers check the same account data before you sign.</Line>}
            <Button onClick={test} disabled={testing} testId="s02-rpc-test">
              {testing ? <><Dots /> Testing</> : "Test endpoints"}
            </Button>
          </>
        ) : (
          <>
            <Line tone={single && !single.ok ? "stop" : "review"} testId="s02-rpc-result" live>
              {single ? (single.ok ? "Endpoint 1 responded. " : failure(1, single) + " ") : ""}
              {second ? sameProvider : "Add a second provider so OpenSquadron can verify account data."}
            </Line>
            <div className="s02-primary-actions">
              {!second && <Button onClick={testPrimary} disabled={testing} testId="s02-primary-test">
                {testing ? "Testing…" : "Test endpoint 1"}
              </Button>}
              {single && !single.ok ? (
                <Button tone="primary" onClick={() => setEditing(1)} testId="s02-primary-edit">Edit endpoint 1</Button>
              ) : (
                <Button tone="primary" onClick={() => setEditing(2)} testId="s02-rpc-setup">Set up endpoint 2</Button>
              )}
            </div>
          </>
        )}
      </div>
      <Sheet open={editing !== null} onClose={() => setEditing(null)} label="Edit endpoint" title="Edit endpoint" meta={editing ? `Endpoint ${editing}` : undefined} testId="s02-edit">
        {editing && <EndpointEditor which={editing} url={editing === 1 ? first : second} onClose={() => setEditing(null)} />}
      </Sheet>
    </Group>
  );
}
