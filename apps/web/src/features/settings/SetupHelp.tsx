import { useId, useLayoutEffect } from "react";
import type { ReactNode } from "react";
import { Button, Glyph, Sheet } from "@opensquadron/ui-web";
import type { GlyphName } from "@opensquadron/ui-web";
import { Link, navigate, shortAddress, useIdentity, useLocation, useSettings } from "../../app/index.ts";
import { useMemberSession } from "../connect/MemberSessionProvider.tsx";
import type { EndpointCheck } from "./Endpoints.tsx";
import { readHelp, rpcHelp, serviceHelp, walletHelp } from "./setup.ts";
import type { Topic } from "./setup.ts";
import "./setup.css";

type TopicProps = {
  name: Topic;
  title: string;
  status: string;
  glyph: GlyphName;
  expanded: boolean;
  children: ReactNode;
};

function TopicRow({ name, title, status, glyph, expanded, children }: TopicProps) {
  const id = useId();
  return <div className="s02-topic" data-expanded={expanded}>
    <button type="button" aria-expanded={expanded} aria-controls={id} data-testid={`s02-help-${name}`}
      onClick={() => navigate("/settings?help=" + (expanded ? "setup" : name), { replace: true })}>
      <span className="s02-topic__icon"><Glyph name={glyph} /></span>
      <span className="s02-topic__text">
        <span className="os-t-label">{title}</span>
        <span className="os-t-body-small os-muted" aria-live={name === "rpc" ? "polite" : undefined}>{status}</span>
      </span>
      <Glyph name={expanded ? "minus" : "plus"} />
    </button>
    <div id={id} hidden={!expanded}>{expanded && <div className="s02-topic__body os-t-body-small">{children}</div>}</div>
  </div>;
}

/** All summaries use existing local state. No query parameter can change settings or launch a test. */
export function SetupHelp({ triggerId, check, onServer, onNetwork }: {
  triggerId: string;
  check: EndpointCheck;
  onServer(): void;
  onNetwork(): void;
}) {
  const { settings, pair } = useSettings();
  const { identity } = useIdentity();
  const { search } = useLocation();
  const session = useMemberSession();
  const topic = readHelp(search);
  const open = topic !== null;
  // A link from another page has no opener here. Establish the return target
  // before showModal so native dismissal never needs a deferred focus reset.
  useLayoutEffect(() => {
    if (open) document.getElementById(triggerId)?.focus();
  }, [open, triggerId]);
  const wallet = walletHelp(identity.mode);
  const services = serviceHelp(session, pair);
  const network = settings.network === "devnet" ? "Devnet" : "Mainnet";
  const rpc = rpcHelp(network, pair, check.probes, check.single);
  const endpoint = rpc.edit;
  const busy = session.state === "signing" || session.state === "review";
  const close = () => navigate("/settings", { replace: true });
  return <Sheet open={open} title="Help and setup" label="Help and setup" testId="s02-help-sheet" onClose={close}>
    <div className="s02-topics">
      <TopicRow name="access" title="Wallet access" glyph={identity.mode === "watch" ? "eye" : "wallet"}
        status={identity.mode === "none" ? wallet.status : wallet.status + " · " + shortAddress(identity.key)}
        expanded={topic === "access"}>
        {identity.mode !== "none" && <div className="s02-account">
          <span className="os-t-caption os-muted">{identity.mode === "wallet" ? "Connected account" : "Watched address"}</span>
          <bdi className="os-t-mono" data-testid="s02-help-key">{identity.key}</bdi>
        </div>}
        <p>{wallet.detail}</p>
        <Link to="/connect" className="os-btn os-btn--secondary" data-testid="s02-help-connect">{wallet.action}</Link>
      </TopicRow>
      <TopicRow name="rpc" title="Network and RPC" glyph="health" expanded={topic === "rpc"}
        status={network + " · " + (check.testing ? "Testing…" : rpc.status)}>
        <p>{rpc.detail}</p>
        {pair.ok && !check.probes && <p>Rate limited? Wait before testing again or switch the affected provider.</p>}
        <div className="s02-topic__actions">
          {endpoint && <Button disabled={check.testing} onClick={() => { close(); check.setEditing(endpoint); }} testId="s02-help-edit">
            {pair.ok || endpoint === 1 ? `Edit endpoint ${endpoint}` : "Set up endpoint 2"}
          </Button>}
          {!pair.ok && pair.problem === "secondMissing" && (
            <Button disabled={check.testing} onClick={check.testPrimary} testId="s02-help-primary-test">
              {check.testing ? "Testing…" : "Test endpoint 1"}
            </Button>
          )}
          {pair.ok && <Button disabled={check.testing} onClick={check.test} testId="s02-help-test">
            {check.testing ? "Testing…" : check.probes ? "Test again" : "Test endpoints"}
          </Button>}
          {(!pair.ok || !endpoint) && <Button tone="line" onClick={() => { close(); onNetwork(); }} testId="s02-help-network">
            Change network
          </Button>}
        </div>
      </TopicRow>
      <TopicRow name="server" title="Member services" glyph="cube" expanded={topic === "server"} status={services.status}>
        <p>{services.detail}</p>
        <p>Saving a shared policy needs a server and voting rights. Agent controls need a server with agents enabled on Mainnet.</p>
        {session.state !== "off" && <p>If Policy won’t load, confirm the server address with your squadron and retry from Policy.</p>}
        <Button disabled={busy} onClick={() => { close(); onServer(); }} testId="s02-help-server-settings">Server settings</Button>
      </TopicRow>
    </div>
  </Sheet>;
}
