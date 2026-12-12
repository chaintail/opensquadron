import { useLayoutEffect } from "react";
import { Link, isAddress, navigate, useLocation, useParams } from "../../app/index.ts";
import { Head, Notice, Page } from "../connect/bridge/ui.tsx";
import { reviewPath } from "./draft.ts";

/** Forward only the canonical fragment to its local review screen. Re-read
 * the location at handoff so a stale render cannot replace a newer link. */
export function DraftArrival() {
  const { multisig = "" } = useParams();
  const { pathname, search, hash } = useLocation();
  const squadron = isAddress(multisig) ? "/s/" + multisig : null;
  useLayoutEffect(() => {
    const current = window.location;
    if (current.hash !== hash || current.search !== search || current.pathname !== pathname) return;
    const target = !search && squadron && pathname === squadron + "/draft"
      ? reviewPath(hash, multisig, Date.now()) : null;
    if (target) navigate(target, { replace: true });
    else if (hash || search) navigate(pathname, { replace: true });
  }, [pathname, search, hash, squadron, multisig]);

  return (
    <Page testId="draft-unavailable" centre>
      <Head title="Review draft" />
      <Notice
        title="This draft can’t be opened"
        body="The link may have expired, changed or been made for a different squadron. Ask for a new draft. Nothing was submitted."
        action={<Link to={squadron ?? "/squadrons"} replace className="ob-link os-t-label">
          {squadron ? "Open squadron" : "See your squadrons"}
        </Link>}
      />
    </Page>
  );
}
