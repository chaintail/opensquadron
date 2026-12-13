/** Rehearsal payment flow for the selected nonzero index. No funded wallet or remote RPC. */
import { expect, type Page } from "@playwright/test";
import { SystemProgram } from "@solana/web3.js";
import * as sqds from "@sqds/multisig";
import { assertNoHorizontalOverflow, holdToConfirm } from "../support/page.ts";
import { amount, clock, initial, primaryBalance, type Sparse } from "./sparseLedger.ts";

const detail = (s: Sparse) => `/s/${s.ms}/proposals/1`;

function proposal(s: Sparse, state: "Active" | "Approved" | "Executed", approved: string[]) {
  const address = sqds.getProposalPda({ multisigPda: s.multisigPda, transactionIndex: 1n })[0];
  const [account] = sqds.accounts.Proposal.deserialize(Buffer.from(s.chain.svm.getAccount(address)!.data));
  expect(account.status.__kind).toBe(state);
  expect(account.approved.map(k => k.toBase58()).sort()).toEqual(approved.slice().sort());
  expect(s.record().transactionIndex.toString()).toBe("1");
  expect(s.balance(s.zero)).toBe(primaryBalance);
  const paid = state === "Executed" ? amount : 0n;
  expect(s.balance(s.seven)).toBe(initial - paid);
  expect(s.balance(s.chain.recipient)).toBe(paid);
}

async function confirm(page: Page, verb: "approve" | "execute", result: string) {
  await page.getByTestId(`s10-${verb}`).click();
  const hold = page.getByTestId("s11-hold");
  await expect(hold).toContainText("Hold to " + verb);
  await hold.click({ trial: true });
  await assertNoHorizontalOverflow(page);
  if (await page.evaluate(() => navigator.maxTouchPoints > 0)) {
    const { x, y, width, height } = (await hold.boundingBox())!;
    const cdp = await page.context().newCDPSession(page);
    try {
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchStart", touchPoints: [{ x: x + width / 2, y: y + height / 2 }],
      });
      await hold.waitFor({ state: "detached" });
    } finally {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await cdp.detach();
    }
  } else {
    await holdToConfirm(page);
  }
  await expect(page.getByTestId("s11-result")).toContainText(result);
  await expect(page.getByTestId("s11-signature")).toBeVisible();
}

/** Reconcile the program's saved instructions before allowing the first vote. */
function checkTransfer(s: Sparse) {
  const address = sqds.getTransactionPda({ multisigPda: s.multisigPda, index: 1n })[0];
  const [tx] = sqds.accounts.VaultTransaction.deserialize(Buffer.from(s.chain.svm.getAccount(address)!.data));
  expect(tx.multisig.equals(s.multisigPda)).toBe(true);
  expect(tx.creator.equals(s.chain.voter1.publicKey)).toBe(true);
  expect(tx.vaultIndex).toBe(7);
  const { accountKeys, instructions, addressTableLookups } = tx.message;
  expect(addressTableLookups).toHaveLength(0);
  expect(instructions).toHaveLength(1);
  const [ix] = instructions;
  expect(accountKeys[ix!.programIdIndex]!.equals(SystemProgram.programId)).toBe(true);
  expect(Array.from(ix!.accountIndexes, i => accountKeys[i]!.toBase58())).toEqual([
    s.seven.toBase58(), s.chain.recipient.toBase58(),
  ]);
  const bytes = Buffer.from(ix!.data);
  expect(bytes.length).toBe(12);
  expect(bytes.readUInt32LE(0)).toBe(2); // SystemInstruction::Transfer
  expect(bytes.readBigUInt64LE(4)).toBe(amount);
}

export async function pay(s: Sparse, desktop: Page, phone: Page) {
  const recipient = s.chain.recipient.toBase58();
  await desktop.getByTestId("s07-recipient").fill(recipient);
  await desktop.getByTestId("s07-amount").fill("0.012345678");
  await desktop.getByTestId("s07-create").click();
  await expect(desktop.getByTestId("s07-review-recipient")).toContainText(recipient);
  await expect(desktop.getByRole("dialog")).toContainText(s.seven.toBase58());
  await desktop.getByTestId("s07-hold").click({ trial: true });
  await holdToConfirm(desktop, "s07-hold");
  await expect(desktop.getByTestId("s10")).toHaveAttribute("data-status", "active");
  expect(new URL(desktop.url()).pathname).toBe(detail(s));
  checkTransfer(s);
  proposal(s, "Active", []);
  await confirm(desktop, "approve", "Voted to approve");
  const votes = [s.chain.voter1.publicKey.toBase58()];
  proposal(s, "Active", votes);
  await phone.goto(detail(s));
  await expect(phone.getByTestId("s10")).toHaveAttribute("data-status", "active");
  await confirm(phone, "approve", "Approved");
  votes.push(s.chain.voter2.publicKey.toBase58());
  proposal(s, "Approved", votes);
  // The approval URL reopens the signing sheet. Revisit the proposal to inspect its time lock.
  await phone.goto(detail(s));
  await expect(phone.getByTestId("s10-countdown")).toBeVisible();
  await expect(phone.getByTestId("s10-execute")).toHaveCount(0);
  s.chain.advanceClock({ secs: 65n, slots: 165n });
  await phone.clock.setSystemTime(clock(s));
  await phone.reload();
  await confirm(phone, "execute", "Executed");
  proposal(s, "Executed", votes);
  await desktop.goto(detail(s));
  await expect(desktop.getByTestId("s10")).toHaveAttribute("data-status", "executed");
  await expect(desktop.getByTestId("s10-execute")).toHaveCount(0);
  await desktop.goto(s.url);
  await desktop.getByTestId("s06-open-SOL").click();
  await expect(desktop.getByTestId("s06-exact")).toContainText("7.113254322 SOL");
}
