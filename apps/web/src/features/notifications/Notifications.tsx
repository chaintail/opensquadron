/** Only explicit screen fixtures can opt into the isolated preview. */
import { lazy, Suspense } from "react";
import { Link, useIdentity } from "../../app/index.ts";
import { Group, Head, Line, List, Page, RowSkeleton, ToggleRow } from "../connect/bridge/ui.tsx";
import { hasPreview } from "./client.ts";
import { PrivateTelegram } from "./PrivateTelegram.tsx";
import { EVENTS } from "./store.ts";
import { usePrefs } from "./usePrefs.ts";

const Preview = import.meta.env.DEV ? lazy(() => import("./PreviewTelegram.tsx")) : null;

export function Notifications() {
  const record = usePrefs();
  const { prefs, change, scope, persistent } = record;
  const { identity } = useIdentity();
  const preview = Preview && hasPreview();
  const storage = identity.mode === "wallet" ? "Saved locally for this wallet." :
    identity.mode === "watch" ? "Saved locally for this watched address." : "Saved on this device only.";
  return (
    <Page testId="s26">
      <Head title="Notifications" />
      <Group title="Channels">
        {identity.mode === "wallet" ? (
          Preview && preview ? <Suspense fallback={<RowSkeleton rows={1} />}>
            <Preview key={scope} {...record} />
          </Suspense> : <PrivateTelegram key={scope} defaults={prefs.events} />
        ) : (
          <div className="os-card ob-channel" data-testid="s26-telegram">
            <span className="os-t-label">Telegram</span>
            <Line>{identity.mode === "watch" ? "Watch mode can’t manage Telegram links." : "Connect a wallet to check Telegram availability."}</Line>
            <Link to="/connect" className="os-btn os-btn--line" data-testid="s26-telegram-connect">Connect a wallet</Link>
          </div>
        )}
      </Group>
      <Group title={preview || identity.mode !== "wallet" ? "Events" : "Event defaults"}>
        <p className="ob-lede os-t-body-small" data-testid="s26-local">
          {persistent ? storage : "Storage unavailable. Changes last until you reload."} These choices don’t start notifications.
          {!preview && identity.mode === "wallet" && " They apply to new setups only."}
        </p>
        <List label="Events">
          {EVENTS.map((event) => (
            <ToggleRow
              key={event.id}
              label={event.label}
              caption={!preview && event.id === "health" ? "Local preference only" : undefined}
              on={prefs.events[event.id]}
              onChange={(on) => change((p) => ({ ...p, events: { ...p.events, [event.id]: on } }))}
              testId={`s26-event-${event.id}`}
            />
          ))}
        </List>
      </Group>
    </Page>
  );
}
