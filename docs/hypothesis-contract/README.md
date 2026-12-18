# hypothesis-contract — deliverables (v2, post-review)

Shared hypothesis lifecycle contract between **CortexIQ** and **Gaia-Cloud**,
grounded in the actual code of both repos (shallow clones, verified against
the trees of 2026-12-18). The benchmark deliverable now lives separately in
`../memory-benchmark/` (not committed yet) — a contract and a benchmark have different lifecycles
and different reviewers.

## What is here

| File | What it is | Verified |
|---|---|---|
| `HYPOTHESIS-CONTRACT.md` | **v2, DRAFT for review — not normative until D10 and D12 are decided.** Status vocabulary, transition tables as they exist in code *including off-table exceptions* (refine, reopen, retract, supersede, correct), the decision ledger D1–D12, the bridge loop (labelled PROPOSAL — nothing of it is built), provenance pointer format | `verify-hypothesis-contract.js` — 20/20 checks green against both checkouts |
| `verify-hypothesis-contract.js` | the verifier: parses Go `validTransitions` and JS `VALID_TRANSITIONS` out of the source, checks both diff directions, and confirms the name anchors (functions/guards/literals the behavioural deltas cite) still exist | run below |

## How to verify

```bash
node verify-hypothesis-contract.js --gaia <path/to/Gaia-Cloud> --cortexiq <path/to/cortexiq>
```

**Verifier scope, honestly stated:** it machine-checks the tables (statuses,
transitions, both directions of the documented-difference ledger, the
verwerp_bron enum) and name anchors for behavioural claims. It does not test
behaviour — a green build does not prove the behaviour paragraphs are still
true, only that the files and literals they cite exist. §7 of the contract
states this in full.

## v1 → v2: corrected after review

v1 had six substantive errors (found in review, each re-verified against code
before fixing): D3 misread CortexIQ's refine path as demotion; D9 claimed a
shared "contradiction demotes" guarantee that `consolidate_hypothesis.go`
refutes (CortexIQ rejects definitively above `HypothesisAutoRejectThreshold`
or only records below it — new pivotal delta **D12**); D8 said Gaia requires a
counter only for `macro` (it requires one before *every* confirm); Gaia's
exits from `confirmed` (retract/supersede/correct) were unlisted; "at most one
of a pair" is enforced on the machine path only (`ConfirmHypothesis` has no
pair check); a D10/D11 cross-reference was wrong. Also added: the bridge loop
is now explicitly a proposal with an `external_key` coupling suggestion; the
"only a human confirms" rule is stated as convention, not enforcement; CI
wiring is listed as to-be-done, not done.

## The two decisions that matter most

Per the review's advice, decide these together — they are the ones that
change behaviour:

- **D10 — who may confirm** (CortexIQ's agent-callable confirm vs Gaia's
  human-only Absolute Override).
- **D12 — may the machine take an irreversible decision** (CortexIQ's
  auto-reject from `corroborated` with no reopen vs Gaia's demote-to-testing
  and reopenable supersession). D6 (a human reopen for CortexIQ) is the
  prerequisite that unchains D12.

## Where to put things in the repos (when the draft is accepted)

- `HYPOTHESIS-CONTRACT.md` → `Gaia-Cloud/docs/` (canonical) **and**
  `cortexiq/docs/` — byte-identical copies, per its own header rule.
- `verify-hypothesis-contract.js` → `Gaia-Cloud/scripts/` (wired into the
  workflow that runs `verify-architecture.js`) and `cortexiq/scripts/` (or a
  `make verify-contract` target). No dependencies beyond Node.
