/**
 * S11 sign flows. The page shows one proposal and the actions open to the connected key; each
 * action raises the sign sheet over it. Proposal screens link to `…/sign/<action>`.
 *
 * The screen and its signing stack load on first visit, after the browser runtime they need.
 */
import { lazy, Suspense } from "react";
import { KitStyles } from "@opensquadron/ui-web";
import { SignStyles, Skeleton } from "./parts.tsx";

const SignScreen = lazy(() => import("./entry.ts").then((m) => ({ default: m.SignScreen })));

function Sign() {
  return (
    <Suspense
      fallback={
        <>
          <KitStyles />
          <SignStyles />
          <div className="sg-page" aria-busy="true">
            <Skeleton kind="strip" />
            <div className="sg-dock">
              <Skeleton kind="block" />
            </div>
          </div>
        </>
      }
    >
      <SignScreen />
    </Suspense>
  );
}

export const path = "/s/:multisig/proposals/:index/sign";
export const title = "Sign";
export const element = <Sign />;
export const routes = [{ path: "/s/:multisig/proposals/:index/sign/:verb", title: "Sign", element: <Sign /> }];
