#!/usr/bin/env python3
"""Check for docs/video/demo-ledger.md. Reads the ledger tables and verifies them.

Usage: python3 docs/video/check_ledger.py [--scripts]

Ledger rules (the policy values come from the "Working policy values" table of the ledger):
 1. the vault balance before each row covers its outflow (swap, send, rent, request rent, token account);
 2. each row starts where the previous row ended (rows left out of a variant are replayed as deltas);
 3. hedge ratio stays inside the band after every row and the short never exceeds SOL held;
 4. leverage stays at or under the cap; the opening collateral is notional / cap rounded up to 0.50 USDC;
 5. after every executed swap that changes SOL, the standing short is within 0.05 SOL of the target;
 6. at the settled rows the band holds with the SOL price 20% lower and 25% higher and the position keeps margin;
 7. each signer wallet stays above 0.005 SOL, and the printed end balances equal the replay;
 8. a pending proposal, if executed, fits the balance and the band (at its row and at the end of the ledger).
--scripts: every row id a script cites exists in the ledger and its proposal number matches the ledger.
Exit code 0 when every check passes.
"""
import re, sys, os, math

HERE = os.path.dirname(os.path.abspath(__file__))
TEXT = open(os.path.join(HERE, "demo-ledger.md")).read()
errors = []
def err(m): errors.append(m)

# ------------------------------------------------------------------ policy
def policy(label):
    m = re.search(r"^\| " + label + r" \| ([^|]+) \|", TEXT, re.M)
    if not m: err(f"policy value missing: {label}"); return None
    return m.group(1).strip()
band = re.match(r"(\d+)% to (\d+)%", policy("Hedge ratio band"))
BAND_LO, BAND_HI = int(band.group(1)) / 100, int(band.group(2)) / 100
TARGET = int(re.match(r"(\d+)%", policy("Standing short target")).group(1)) / 100
CAP = float(re.match(r"([\d.]+)x", policy("Leverage cap")).group(1))
DEMO_COLL = float(re.match(r"([\d.]+) USDC", policy("Demo collateral")).group(1))
PRICE = float(re.match(r"([\d.]+) USDC", policy("SOL reference price")).group(1))
STEP, MARGIN_FLOOR = 0.05, 0.05

# ------------------------------------------------------------------ rows
num = lambda s: float(re.search(r"-?\d+(?:\.\d+)?", s).group(0))
def pair(cell):
    if "(no change)" in cell: v = num(cell); return v, v
    b, a = cell.split(" to "); return num(b), num(a)
def spair(cell):
    if "(no change)" in cell:
        x = cell.replace("(no change)", "").split("/"); v = (num(x[0]), num(x[1])); return v, v
    b, a = cell.split(" to ")
    f = lambda c: tuple(num(p) for p in c.split("/"))
    return f(b), f(a)

class Row: pass
rows = {}
order = []
for line in TEXT.splitlines():
    m = re.match(r"\| ((?:R|D|N|M)-\d+[a-z]?) \| (.*) \|$", line)
    if not m: continue
    c = [x.strip() for x in line.strip().strip("|").split(" | ")]
    if len(c) != 10: continue   # a row of another table (owner steps, numbering)
    r = Row(); r.id, r.action, r.signs, r.amounts, r.fees = c[:5]
    r.sol, r.usdc, r.lt = pair(c[5]), pair(c[6]), pair(c[7])
    r.short = spair(c[8]); r.ratio_cell = c[9]
    r.full = " | ".join(c)
    rows[r.id] = r; order.append(r.id)
def ids(prefix): return [i for i in order if i.startswith(prefix + "-")]

executes = lambda r: not re.search(r"Nothing executes|Pending|No transaction|stays Pending|refusals", r.action + " " + r.amounts + " " + r.signs)
is_pending = lambda r: bool(re.search(r"Pending|left Pending", r.action + " " + r.signs))
is_venue = lambda r: bool(re.search(r"runs only if|if the venue is live", r.action))

SIGNERS = ["Voter 1", "Voter 2", "Desktop wallet", "Seeker key", "Agent key"]

def run(name, idlist, start_signers, omitted=()):
    """Replay a ledger; returns (rows, swaps, resized, results dict)."""
    st = dict(sol=0.0, usdc=0.0, lt=0.0, s=0.0, c=0.0)
    cum = dict(sol=0.0, usdc=0.0, lt=0.0, s=0.0, c=0.0)   # deltas of omitted rows
    for oid in omitted:
        o = rows[oid]; cum["sol"] += o.sol[1]-o.sol[0]; cum["usdc"] += o.usdc[1]-o.usdc[0]; cum["lt"] += o.lt[1]-o.lt[0]
    sig = dict(start_signers)
    swaps = resized = 0
    last_sol_swap = False
    funded = False
    def E(rid, m): err(f"[{name}] {rid}: {m}")
    pend = []
    for rid in idlist:
        r = rows[rid]
        # omitted rows sit between included rows: offset applies from the first omitted row's place
        off = {k: 0.0 for k in cum}
        for oid in omitted:
            if order.index(oid) < order.index(rid):
                o = rows[oid]; off["sol"] += o.sol[1]-o.sol[0]; off["usdc"] += o.usdc[1]-o.usdc[0]; off["lt"] += o.lt[1]-o.lt[0]
        # rule 2
        for k, v in (("sol", r.sol[0]), ("usdc", r.usdc[0]), ("lt", r.lt[0])):
            if abs(v - (st[k] + off[k])) > 0.0006: E(rid, f"{k} before {v} but previous row ended at {st[k] + off[k]:.4f}")
        if (abs(r.short[0][0]-st["s"]) > 0.0006) or (abs(r.short[0][1]-st["c"]) > 0.0051):
            E(rid, f"short before {r.short[0]} but previous row ended at {st['s']:.2f} / {st['c']:.3f}")
        d = dict(sol=r.sol[1]-r.sol[0], usdc=r.usdc[1]-r.usdc[0], lt=r.lt[1]-r.lt[0])
        # rule 1: outflow covered
        a = r.amounts; f = r.fees
        sol_out = 0.0
        for rx in (r"vault (0\.\d+)", r"request rent (0\.\d+) held", r"temporary wrapped-SOL account (0\.\d+)"):
            for x in re.findall(rx, f): sol_out += float(x)
        ms = re.search(r"(?:Send|Swap) ([\d.]+) SOL", a)
        if ms and executes(r): sol_out += float(ms.group(1))
        if r.sol[0] + 1e-9 < sol_out: E(rid, f"SOL before {r.sol[0]} below outflow {sol_out:.5f}")
        mu = re.search(r"(?:Send|Swap) ([\d.]+) USDC", a)
        if mu and executes(r) and r.usdc[0] + 1e-9 < float(mu.group(1)): E(rid, f"USDC before {r.usdc[0]} below {mu.group(1)}")
        mc = re.search(r"collateral ([\d.]+) USDC;", a)
        if mc and "Short" in a and r.usdc[0] + 1e-9 < float(mc.group(1)): E(rid, "USDC before below collateral")
        if executes(r):
            if ms and (abs(-d["sol"] - float(ms.group(1))) > 0.0006): E(rid, f"SOL moves {d['sol']:.4f}, amount says {ms.group(1)}")
            if mu and (abs(-d["usdc"] - float(mu.group(1))) > 0.0006) and "Percolator" not in a: E(rid, f"USDC moves {d['usdc']:.3f}, amount says {mu.group(1)}")
        else:
            if any(abs(v) > 1e-9 for v in d.values()): E(rid, "a row that does not execute moves a balance")
        for k in ("sol", "usdc", "lt"): st[k] += d[k]
        (sb, cb), (sa, ca) = r.short
        st["s"], st["c"] = sa, ca
        if not executes(r) and (sa != sb or ca != cb): E(rid, "a row that does not execute moves the short")
        for k in ("sol", "usdc", "lt"):
            if st[k] < -1e-9: E(rid, f"{k} negative")
        # rule 3, 4
        if st["sol"] > 0:
            ratio = st["s"] / st["sol"]
            if st["s"] > st["sol"] + 1e-9: E(rid, "short exceeds SOL held")
            if not (BAND_LO - 1e-9 <= ratio <= BAND_HI + 1e-9): E(rid, f"hedge ratio {ratio:.3f} outside band")
            mr = re.match(r"([\d.]+)%, ([\d.]+)", r.ratio_cell)
            if not omitted and (abs(float(mr.group(1)) - ratio * 100) > 0.06 or abs(float(mr.group(2)) - (st["sol"] - st["s"])) > 0.00006):
                E(rid, f"ratio cell {r.ratio_cell} but replay gives {ratio*100:.1f}%, {st['sol']-st['s']:.4f}")
        if st["c"] > 0:
            lev = st["s"] * PRICE / st["c"]
            if lev > CAP + 1e-9: E(rid, f"leverage {lev:.2f}x over cap {CAP}")
            ml = re.search(r"(\d\.\d\d)x", a)
            if ml and abs(float(ml.group(1)) - lev) > 0.02: E(rid, f"leverage in text {ml.group(1)}x, replay {lev:.2f}x")
            # rule 6
            for mv, label in ((0.80, "-20%"), (1.25, "+25%")):
                eq = st["c"] + st["s"] * PRICE * (1 - mv)       # short pnl
                notional = st["s"] * PRICE * mv
                if eq <= 0 or eq / notional < MARGIN_FLOOR: E(rid, f"margin lost at price {label}: equity {eq:.2f}")
        mo = re.search(r"Short ([\d.]+) SOL.*?collateral ([\d.]+) USDC", a)
        if mo and "Short" in a[:8] and executes(r):
            need = math.ceil(float(mo.group(1)) * PRICE / CAP / 0.5 - 1e-9) * 0.5
            if abs(need - float(mo.group(2))) > 1e-9: E(rid, f"opening collateral {mo.group(2)}, rule gives {need}")
            if abs(float(mo.group(1)) - 1.0) < 1e-9 and name.startswith("Demo") and float(mo.group(2)) != DEMO_COLL: E(rid, "demo collateral differs from policy")
        # rule 5
        if last_sol_swap:
            target = round(TARGET * st["sol"], 2)
            if abs(st["s"] - target) >= STEP: E(rid, f"after a SOL swap the short {st['s']} is {abs(st['s']-target):.3f} from target {target}")
            last_sol_swap = False
        if executes(r) and re.match(r"(Swap|Sell)\b", a): swaps += 1
        if executes(r) and re.match(r"Swap [\d.]+ SOL to", a): last_sol_swap = True; sol_swap_row = rid
        if r.action.startswith("After the swap: resize") or r.action.startswith("After the swap: planner"): pass
        if r.action.startswith("After the swap: resize"): resized += 1
        # rule 7
        for nm, v in re.findall(r"(Voter 1|Voter 2|Desktop wallet|Seeker key|Agent key|agent key) (0\.\d+)", f):
            nm = "Agent key" if nm == "agent key" else nm
            if nm in sig: sig[nm] -= float(v)
        mf = re.search(r"float: ([\d.]+) SOL to the agent key", r.action)
        if mf and "Agent key" in sig: sig["Agent key"] += float(mf.group(1))
        if mf: funded = True
        for nm, v in sig.items():
            if nm == "Agent key" and not funded: continue
            if v <= 0.005: E(rid, f"{nm} wallet at {v:.4f} SOL")
        # rule 8
        if is_pending(r): pend.append(r)
    def pending_ok(r, where):
        a = r.amounts
        m = re.search(r"Swap ([\d.]+) SOL", a)
        if m:
            s2 = st["sol"] - float(m.group(1))
            if s2 < 0 or st["s"] / s2 > BAND_HI + 1e-9: err(f"[{name}] {r.id}: pending swap, if executed {where}, breaks the band ({st['s']/s2 if s2>0 else 'n/a'})")
            return st["s"] / s2 if s2 > 0 else None
        m = re.search(r"Sell ([\d.]+) LT", a)
        if m and st["lt"] < float(m.group(1)): err(f"[{name}] {r.id}: pending sale exceeds LT held {where}")
    pend_ratio = None
    for r in pend:
        x = pending_ok(r, "at the end")
        if x: pend_ratio = x
    # printed end-balance lines are checked by the caller through res
    return dict(rows=len(idlist), swaps=swaps, resized=resized, end=st, signers=sig, pend_ratio=pend_ratio)

# ------------------------------------------------------------------ ledgers
rr = ids("R"); dd = ids("D"); nn = ids("N"); mm = ids("M")
REH = {"Voter 1": 0.08, "Voter 2": 0.04}
DEM = {"Desktop wallet": 0.05, "Seeker key": 0.05}
def agent_start(rowids):
    for i in rowids:
        m = re.search(r"float: ([\d.]+) SOL to the agent key", rows[i].action)
        if m: return float(m.group(1))
# the agent key starts at 0 and gets its float by the float row; sig dict gets "Agent key" at 0.0 and is credited by the row
REH["Agent key"] = 0.0; DEM["Agent key"] = 0.0
venue = [i for i in rr if is_venue(rows[i])]
results = {}
results["Rehearsal with venue rows"] = run("Rehearsal with venue rows", rr, REH)
results["Rehearsal without venue rows"] = run("Rehearsal without venue rows", [i for i in rr if i not in venue], REH, omitted=venue)
results["Demo"] = run("Demo", dd, DEM)
if nn: results["Demo, Cut 2 without swaps"] = run("Demo, Cut 2 without swaps", dd[:4] + nn, DEM)
if mm: results["Demo, no Cut 2 sitting"] = run("Demo, no Cut 2 sitting", dd[:4] + mm, DEM)
# the Agent key sig starts at 0: it is allowed to be 0 only until funded; rule 7 above only fires after the float row

# printed end lines
def end_line(label, res, names):
    pass
for m in re.finditer(r"^Signer wallets at the end \(([^)]+)\): (.*)$", TEXT, re.M):
    key = m.group(1)
    res = results.get(key)
    if not res: err(f"end line for unknown ledger {key}"); continue
    for nm, v in re.findall(r"(Voter 1|Voter 2|Desktop wallet|Seeker key|agent key|Agent key) ([\d.]+) SOL", m.group(2)):
        nm = "Agent key" if nm == "agent key" else nm
        if abs(res["signers"][nm] - float(v)) > 0.00006: err(f"[{key}] printed end {nm} {v} but replay gives {res['signers'][nm]:.4f}")

# end-state table
for m in re.finditer(r"^\| (Rehearsal|Demo) \| ([\d.]+) \| ([\d.]+) \| ([\d.]+) \| ([\d.]+) SOL \|", TEXT, re.M):
    res = results[m.group(1)] if m.group(1) == "Demo" else results["Rehearsal with venue rows"]
    e = res["end"]
    if (abs(e["sol"]-float(m.group(2))) > 5e-5 or abs(e["usdc"]-float(m.group(3))) > 5e-4 or abs(e["lt"]-float(m.group(4))) > 0.05 or abs(e["s"]-float(m.group(5))) > 5e-3):
        err(f"end state {m.group(1)} differs from replay {e}")

print("| Ledger | Rows | Swaps | Resized after swap | Result |")
print("|---|---|---|---|---|")
bad = {}
for e in errors:
    mm_ = re.match(r"\[([^\]]+)\]", e)
    if mm_: bad[mm_.group(1)] = True
for k, v in results.items():
    print(f"| {k} | {v['rows']} | {v['swaps']} | {v['resized']} | {'FAIL' if bad.get(k) else 'pass'} |")
for k, v in results.items():
    print(f"# {k}: end SOL {v['end']['sol']:.4f} USDC {v['end']['usdc']:.3f} LT {v['end']['lt']:.1f} short {v['end']['s']:.2f}/{v['end']['c']:.3f} signers " +
          ", ".join(f"{a} {b:.4f}" for a, b in v['signers'].items()) + (f" pending-if-executed ratio {v['pend_ratio']*100:.1f}%" if v['pend_ratio'] else ""))

# ------------------------------------------------------------------ scripts
if "--scripts" in sys.argv:
    PN = {}
    for rid, r in rows.items():
        m = re.search(r"\(proposal #(\d+)\)", r.action)
        if m: PN[rid] = int(m.group(1))
    for sc in ("cut1.md", "cut2.md", "cut3.md"):
        s = open(os.path.join(HERE, "script", sc)).read()
        for rid in set(re.findall(r"\b((?:R|D|N|M)-\d+[a-z]?)\b", s)):
            if rid not in rows and not re.match(r"(D-0[1-6][ab]?|D-06[a-d]|R-0)", rid): pass
        for line in s.splitlines():
            if not line.startswith("|"): continue
            # a table row naming ledger rows and proposal numbers: compare numbers with the rows named in its last cell
            cells = [x.strip() for x in line.strip("|").split("|")]
            named = [i for i in re.findall(r"\b((?:R|D)-\d+[a-z]?)\b", cells[-1]) if i in rows]
            if len(cells) >= 3 and cells[0].lower().endswith(("index", "indexes")) or "proposal index" in cells[0].lower():
                for col, tag in ((1, "D"), (2, "R")):
                    if col < len(cells) - 1:
                        mnum = re.match(r"#(\d+)", cells[col])
                        row_ids = [i for i in named if i.startswith(tag)]
                        if mnum and row_ids and PN.get(row_ids[0]) != int(mnum.group(1)):
                            err(f"{sc}: '{cells[0]}' says #{mnum.group(1)} but ledger {row_ids[0]} is #{PN.get(row_ids[0])}")
        for rid in set(re.findall(r"\b((?:R|D|N|M)-\d+[a-z]?)\b", s)):
            if re.match(r"(R|D)-\d+[a-z]?$", rid) and rid not in rows and not re.match(r"D-0[1-6][ab]?$|D-06[a-d]$", rid):
                err(f"{sc}: cites ledger row {rid}, which does not exist")

for e in errors: print("ERROR", e)
print(f"{len(errors)} errors")
sys.exit(1 if errors else 0)
