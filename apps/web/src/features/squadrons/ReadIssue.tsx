import { Button } from "@opensquadron/ui-web";
import { Link, ReadErrorText } from "../../app/index.ts";
import { Line } from "../connect/bridge/ui.tsx";

/** Never infer that a key is invalid from a transport or verification failure. */
export function ReadIssue({ testId, error, retrying, retry, fallback }: {
  testId: string; error: unknown; retrying: boolean; retry: () => void; fallback: string;
}) {
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : null;
  const message = error instanceof Error ? error.message : "";
  const guidance = code === "ENDPOINT_MISMATCH" ? "The RPC endpoints disagree. Check both providers before trying again."
    : message.includes("second independent RPC endpoint") ? "Add a second RPC provider in Settings to verify account data."
    : message.includes("two different providers") ? "Choose two independent RPC providers in Settings."
    : fallback;
  return (
    <div className="os-card ob-stack s03-issue" data-testid={testId}>
      <Line tone="review" live>
        <ReadErrorText error={error} retrying={retrying} fallback={guidance} />
      </Line>
      <div className="ob-actions">
        {!retrying ? <Button small onClick={retry}>Try again</Button> : null}
        <Link to="/settings" className="os-btn os-btn--quiet os-btn--small">Check endpoints</Link>
      </div>
    </div>
  );
}
