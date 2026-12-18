# HYPOTHESIS-CONTRACT.md

> **Canonical home:** `Gaia-Cloud/docs/HYPOTHESIS-CONTRACT.md`. CortexIQ keeps a
> byte-identical copy at `cortexiq/docs/HYPOTHESIS-CONTRACT.md`. Never edit one
> without the other; the verifier below fails the build if they drift from code.
>
> **Status: D2, D6, D7, D9, D10 and D12 are agreed and normative. D1, D4, D5,
> D8 and D11 are still open.**
> Every code claim below was verified against the trees of 2026-12-18:
> CortexIQ `internal/brain/` (hypothesis.go, consolidate_hypothesis.go,
> hypothesis_lapse.go, counter_hypothesis.go, external.go) and Gaia
> `services/cognition/src/` (transitions.js, hypotheses.js).

## 1. Purpose

Two systems in this ecosystem track beliefs held with uncertainty:

- **Gaia's Cognition service** — derived knowledge *about the person*:
  `services/cognition` (Postgres). Logos proposes; Cognition books transitions;
  a human confirms.
- **CortexIQ's hypothesis stream** — uncertainty *about memory itself* and
  agent-held beliefs: `internal/brain/hypothesis*.go`. Agents assert, the
  consolidator infers, the critic argues the counter, the evidence check
  corroborates.

**This contract does not merge those two tables.** They measure different
things and have different owners. What it does merge is:

1. **One status vocabulary** (with one alias: Gaia `expired` ≡ canonical `lapsed`).
2. **One decision ledger for the differences** (§4), so each divergence is a
   recorded decision with an owner, not an accident.
3. **One counter-hypothesis mechanic** (D8).
4. **One provenance pointer format** (§5).
5. **One proposed bridge loop** between the streams (§6 — a proposal, not a
   built path).

What the verifier (§7) machine-checks: the **tables** — status vocabularies,
both transition tables, the documented-difference ledger, the verwerp_bron
enum — plus **name anchors** for the behavioural claims (functions and guards
the deltas cite). It does not and cannot test behaviour itself; when a delta
cites behaviour, the citation names the file, and the verifier only confirms
that the named anchor still exists. Drift *inside* a function is invisible to
it until the anchor moves.

## 2. Streams are not merged — and which is which

| | Gaia Cognition | CortexIQ |
|---|---|---|
| What it holds | knowledge about the person (kinds: hypothesis, mental model, relationship, open question) | beliefs about memory content (methods: asserted, counter, inferred) |
| Lifecycle owner | Cognition (`transitions.js`, `hypotheses.js`) | Brain (`hypothesis.go`, `hypothesis_lapse.go`) |
| Who proposes | Logos (prompt-level faculty; Cognition never reasons) | agents (`asserted`), consolidator (`inferred`), critic (`counter`) |
| Who confirms | a person (D10) | a person: dashboard or CLI, no MCP tool (D10) |
| Machine tier | `corroborated`, narrow: micro + testing + C ≥ 0.80 + no contradiction (`hypothesisManager.js`) | `corroborated`, narrow: LLM verdict `supports` + confidence ≥ `HypothesisAutoConfirmThreshold` + testing + pair check (`consolidate_hypothesis.go`) |
| What a machine does with a contradicted `corroborated` | demotes a micro back to `testing` | demotes back to `testing` at or above `HypothesisAutoRejectThreshold`; below it only records the evidence (D12) |
| Where it is recalled from | mirrored into the derived store (`gaia:*`), never as a recall line on an ordinary turn | reflected answers carry open hypotheses separately, never as sources |

**"Only a human confirms" is narrowed, not enforced.** CortexIQ offers no MCP
tool to confirm, but its CLI and REST API still accept it from anyone with shell
access or an API token, and Cognition has no authentication of its own. The rule
rests on which surfaces agents are given.

## 3. Canonical vocabulary

Canonical statuses, in lifecycle order:

```
proposed → testing → corroborated → confirmed   |  rejected   |  lapsed
```

`lapsed`/`expired` is **not a judgement**: it says "no evidence for a while",
and later evidence revives the statement. `confirmed` and `rejected` are
terminal in both **transition tables** — but both systems carry named,
named exceptions that bypass the table (§4), all started by a person; "terminal" means
"no *machine* edge leaves it", never "nothing can change it".

Alias (the single naming difference):

| Canonical | Gaia column value | CortexIQ value |
|---|---|---|
| `lapsed` | `expired` | `lapsed` |

Rejection taxonomy — Gaia's `verwerp_bron` is the canonical enum; CortexIQ's
free-text `rejection_reason` maps onto it:

| verwerp_bron | Meaning | CortexIQ equivalent |
|---|---|---|
| `mens` | a person dismissed it | rejection whose reason names a user correction |
| `consolidatie` | a newer statement superseded it | rejection with the superseding pointer (D11) |
| `verlopen` | the machine's own lapse | **not a rejection** — the `lapsed` status itself |

## 4. Transitions — code truth, including what the tables do not show

### CortexIQ (`internal/brain/hypothesis.go`, `validTransitions`)

```
proposed    → testing | rejected | lapsed
testing     → corroborated | confirmed | rejected | proposed | lapsed
corroborated→ confirmed | rejected | testing | proposed
confirmed   → (no machine edge)
rejected    → (no machine edge; ReopenHypothesis is a named human-only exception → testing)
lapsed      → proposed | rejected
```

Behaviour the table does not show (all verified in code):

- `corroborated → testing` is the contradiction demotion (`demoteHypothesis`);
  `corroborated → proposed` is `RefineHypothesis`, a new formulation that must
  be re-tested.
- On contradicting evidence at or above `HypothesisAutoRejectThreshold` the
  machine rejects from `proposed` and `testing`, and demotes from
  `corroborated`; the table still allows `corroborated → rejected`, which only
  a person takes. Below the threshold the evidence is recorded and the status
  does not move.
- `ReopenHypothesis` is the only way out of `rejected`: reason required, no MCP
  tool.
- `ConfirmHypothesis` checks only `ConfirmedFactID` and the transition table,
  **not** the counter-pair. A person can confirm both halves of a pair; "at most
  one of a pair" is enforced on the machine corroborate path only
  (`counterpartIsSupported`).

### Gaia (`services/cognition/src/transitions.js`, `VALID_TRANSITIONS`)

```
proposed    → testing | confirmed | rejected | expired
testing     → corroborated | confirmed | rejected | proposed
corroborated→ confirmed | rejected | testing
confirmed   → (no machine edge)
rejected    → (no machine edge; reopen() is a named human-only exception → testing)
expired     → testing | confirmed | rejected | proposed
```

Named exceptions that bypass the table (all verified in `hypotheses.js`):

- `reopen()` — the only way out of `rejected`; human-only, reason required.
- `refine` — an update that changes the statement of a `testing` or
  `corroborated` record resets it to `proposed`. From `testing` that is an edge
  in the table; only `corroborated → proposed` goes around it.
- `retract()` — the human way out of `confirmed` (to `rejected`, with a
  reason, any status including `confirmed`).
- `supersede()` — rejects an older statement in favour of a newer one
  (`verwerp_bron: 'consolidatie'`, `superseded_by_id`), including from
  `confirmed`. Despite the name of the enum value, `gaia-api` calls it only from
  its `confirm` and `correct` routes, with a list the request supplies: it is a
  person's act, not a consolidation run.
- `correct()` — rewrites a `confirmed` statement and keeps it `confirmed`.

`confirmed` in Gaia is therefore *not* immutable: it is terminal for the
machine, with three named exits that a person starts.

### The decision ledger

Each delta is a decision to make once, here, and implement the same way on
both sides. `Status` is `agreed` (decided, normative) or `open decision`.

**D1 — human may confirm directly from `proposed`.**
Gaia allows `proposed → confirmed` because the Absolute Override must be
reachable for statements the machine has not picked up yet. CortexIQ forces a
walk through `testing`.
*Recommendation:* allow it everywhere, **human-initiated only** (a UI/API
assertion the machine cannot reach). *Status: open decision (owners: both).*

**D2 — which states may lapse.**
CortexIQ lapses `proposed` *and* `testing` beliefs. Gaia lapses only `proposed`.
*Recommendation:* keep both as-is, per-stream: the wider entry fits the memory
stream (an agent's `testing` belief that stopped getting evidence is dead
weight); the narrower rule fits person-knowledge (a `testing` claim about a
person has Logos attention and should resolve, not silently lapse).
*Status: agreed.*

**D3 — the two `corroborated` exit edges.**
`corroborated → testing` is the contradiction demotion and now exists on both
sides. `corroborated → proposed` is CortexIQ's refine; Gaia refines from
`corroborated` as a named exception that goes around its table. The remaining
difference is only where refine is written down.
*Status: agreed.*

**D4 — where a revived `lapsed` may land.**
CortexIQ revives `lapsed → proposed` only. Gaia revives `expired → testing`
and, via a person's rewrite, `→ proposed`; both systems already allow the
`proposed` landing and `lapsed → rejected` (agreed, recorded here). The open
difference is the `testing` landing: Gaia allows it, CortexIQ does not.
*Recommendation:* allow the `testing` landing in CortexIQ too — the reviving
evidence is the first new input; treating it as a fresh proposal discards the
prior evidence trail. *Status: open decision (owner: CortexIQ).*

**D5 — a person may settle a lapsed statement directly.**
Gaia allows `expired → confirmed`. CortexIQ cannot: a lapsed hypothesis must
first revive to `proposed`.
*Recommendation:* allow human settling from `lapsed` in CortexIQ too —
refusing it forces a person to wait for a machine round after they already
answered. *Status: open decision (owner: CortexIQ).*

**D6 — `reopen` out of `rejected`.**
Both sides have a human-only reopen to `testing` that requires a reason:
Gaia's `reopen()`, CortexIQ's `ReopenHypothesis` (dashboard and CLI). The
machine never reopens.
*Status: agreed (decided by Bo, 2026-12-18).*

**D7 — revival budget.**
CortexIQ bounds revival: after two automatic revivals the hypothesis becomes
`manual_revival_only`. Gaia revives without bound.
*Recommendation:* keep both as-is, per-stream (bounded revival fits the memory
stream; unbounded fits person-knowledge). *Status: agreed.*

**D8 — counter-hypothesis mechanics.**
Three code-verified facts: (i) Gaia requires a counter-hypothesis before
**every** confirmation — `hypotheses.js`: "a counter-hypothesis is required
before confirmation"; not only `macro`, as an earlier draft of this contract
claimed. (ii) CortexIQ auto-generates the counter as its own hypothesis row
(`counter_of`, critic model) and enforces "at most one of a pair corroborated"
on the machine path (`counterpartIsSupported`). (iii) CortexIQ's
`ConfirmHypothesis` does **not** check the pair, so a human can confirm both
halves today.
*Recommendation:* the pair-of-rows shape is canonical; add the pair check to
CortexIQ's `ConfirmHypothesis` (refuse, or require an explicit override, when
the counterpart is `corroborated`/`confirmed`); Gaia's confirm-time counter
requirement stands for the person-stream, and a confirm that flows across the
bridge (§6) must satisfy it on the Gaia side. *Status: open decision (owner:
CortexIQ).*

**D9 — machine-tier thresholds differ by evidence model.**
Gaia: `micro` + `testing` + confidence ≥ `softPromoteConfidence` (0.80) + no
active contradictions. CortexIQ: LLM evidence verdict `supports` +
`HypothesisAutoConfirmThreshold` + `testing` + pair check.
*Recommendation:* do not unify the numbers; unify the *guarantee*: on both
sides `corroborated` (i) is reachable only by the machine from `testing`,
(ii) is never presented as settled, (iii) is demoted, not rejected, by a
contradiction, and (iv) is the highest status a machine may set.
*Status: agreed (as a guarantee, not as numbers).*

**D10 — confirmation rights.**
Only a person confirms. CortexIQ has no `confirm_hypothesis` MCP tool; a person
confirms in the dashboard or with the CLI, and an agent that verified a belief
itself leaves it at `corroborated` and asks. The limit of this is in §2.
*Status: agreed (decided by Bo, 2026-12-18).*

**D11 — supersession.**
Gaia books supersession explicitly: `supersede()` rejects the older
contradicting statement with `verwerp_bron: 'consolidatie'` and a
`superseded_by_id` pointer — on a person's `confirm` or `correct`, and then even
from `confirmed`. CortexIQ has no supersession pointer; its rejection carries free
text, and its machine-reject path is evidence-contradiction (D12), a different
trigger for a different reason.
*Recommendation:* add a `superseded_by_id` equivalent to CortexIQ so the
winner is a link, not prose. *Status: open decision (owner: CortexIQ).*

**D12 — may the machine take an irreversible decision?**
No decision of the machine is irreversible. A contradicted `corroborated`
belief is demoted to `testing` on both sides. CortexIQ's consolidator may still
reject a `proposed` or `testing` belief, and a person can reopen any rejection
(D6). Gaia's machine does not reject at all: every rejection path in use starts
with a person (the reject route, a memory retraction, supersession on
`confirm`/`correct`). `hypothesisManager.js` has a machine reject gate
(`evaluateTransition` with `canReject`), but nothing in `gaia-api/src` calls it.
*Status: agreed (decided by Bo, 2026-12-18).*

## 5. Provenance pointer format

Every derived record points at the raw records it was derived from. Canonical
format:

```
"<system>:<table>:<id>"
```

| System | Examples |
|---|---|
| CortexIQ | `cortexiq:fact:42`, `cortexiq:episode:17` (`source_fact_ids`, `supported_by`) |
| Gaia | `foundation:observation:<id>` in `sources`; memory ids in `evidence_memory_ids` |

A hypothesis without provenance is not admitted: CortexIQ rejects a hypothesis
with no `source_fact_ids` on the spot; Gaia's derived records carry Foundation
observation ids. Both rejections are correct and stay.

## 6. The bridge loop — a PROPOSAL, not a built path

```
CortexIQ corroborated ──(surfaces as an answerable open question──▶ Gaia open question
        │                        only; Gaia's answerability rules apply)
        │
        ▼
   GaiaChat review surface ── person confirms ──▶ Cognition confirm (proposed→confirmed)
        │                                              │
        └──────────────────────────────────────────────┴──▶ CortexIQ confirm
                                                              (creates the Fact)
```

**Nothing on this diagram exists in code today.** No path in `gaia-api`
searches CortexIQ for "the matching claim", and CortexIQ has no listener for
Gaia confirmations. The loop is a design proposal, recorded here so it can be
decided like the other deltas. When built, the claim-coupling must be
explicit, not content-matched, with a key such as
`gaia:hypothesis:<bank>:<id>`. CortexIQ has an `external_key`, but **only on
episodes** (migration `00042`, `internal/brain/external.go`); a hypothesis
cannot carry one. The bridge needs either a new column on `hypotheses` or a
link table, and that schema change is part of building it.

- A CortexIQ `corroborated` hypothesis *may* be raised into Gaia's
  open-question selection — it is exactly "a claim that waits for the
  person's word". Gaia's answerability gate (`logos/answerable.js`) decides,
  unchanged.
- A person's confirm in Gaia flows down as the confirm verb into CortexIQ for
  the coupled claim, where it creates the Fact. This relies on D10 (the
  confirm verb is the human's) and needs D8 (the pair check at confirm time).
- **Never** does the machine confirm across the bridge in either direction.

## 7. Machine-readable contract + verification

The JSON block below is the source of truth for the verifier. It mirrors the
code exactly; if code and block disagree, the verifier fails — whichever of
the two is wrong.

```json contract-v1
{
  "contract": "hypothesis-contract",
  "version": 3,
  "canonical_statuses": ["proposed", "testing", "corroborated", "confirmed", "rejected", "lapsed"],
  "aliases": { "gaia": { "expired": "lapsed" } },
  "statuses": {
    "cortexiq": ["proposed", "testing", "corroborated", "confirmed", "rejected", "lapsed"],
    "gaia": ["proposed", "testing", "corroborated", "confirmed", "rejected", "expired"]
  },
  "transitions": {
    "cortexiq": {
      "proposed":     ["testing", "rejected", "lapsed"],
      "testing":      ["corroborated", "confirmed", "rejected", "proposed", "lapsed"],
      "corroborated": ["confirmed", "rejected", "testing", "proposed"],
      "confirmed":    [],
      "rejected":     [],
      "lapsed":       ["proposed", "rejected"]
    },
    "gaia": {
      "proposed":     ["testing", "confirmed", "rejected", "expired"],
      "testing":      ["corroborated", "confirmed", "rejected", "proposed"],
      "corroborated": ["confirmed", "rejected", "testing"],
      "confirmed":    [],
      "rejected":     [],
      "expired":      ["testing", "confirmed", "rejected", "proposed"]
    }
  },
  "edge_diffs": [
    { "from": "proposed",     "to": "confirmed",   "only": "gaia",     "delta": "D1" },
    { "from": "testing",      "to": "lapsed",      "only": "cortexiq", "delta": "D2" },
    { "from": "corroborated", "to": "proposed",    "only": "cortexiq", "delta": "D3" },
    { "from": "lapsed",       "to": "testing",     "only": "gaia",     "delta": "D4" },
    { "from": "lapsed",       "to": "confirmed",   "only": "gaia",     "delta": "D5" }
  ],
  "policy_checks": {
    "gaia_verwerp_bronnen": ["mens", "consolidatie", "verlopen"],
    "anchors": [
      { "repo": "gaia",     "file": "services/cognition/src/hypotheses.js",
        "contains": ["async function reopen", "async function retract",
                      "async function supersede", "async function correct",
                      "a counter-hypothesis is required before confirmation"] },
      { "repo": "cortexiq", "file": "internal/brain/hypothesis.go",
        "contains": ["can only refine from testing or corroborated",
                      "func (b *Brain) demoteHypothesis",
                      "func (b *Brain) ReopenHypothesis"] },
      { "repo": "cortexiq", "file": "cmd/cli/mcp_tools_reasoning.go",
        "contains": ["There is deliberately no confirm_hypothesis tool"] },
      { "repo": "cortexiq", "file": "internal/brain/consolidate_hypothesis.go",
        "contains": ["HypothesisAutoRejectThreshold"] },
      { "repo": "cortexiq", "file": "internal/models/models.go",
        "contains": ["ManualRevivalOnly", "counter_of"] },
      { "repo": "cortexiq", "file": "internal/db/migrations/00042_add_external_key_refs.sql",
        "contains": ["ALTER TABLE episodes ADD COLUMN external_key"] },
      { "repo": "gaia",     "file": "services/gaia-api/src/cognitionRoutes.js",
        "contains": ["cognition.supersedeHypothesis"] },
      { "repo": "cortexiq", "file": "cmd/cli/main.go",
        "contains": ["Filter by status: proposed, testing, corroborated, confirmed, rejected, lapsed"] }
    ]
  }
}
```

Run the verifier (needs both checkouts):

```bash
node verify-hypothesis-contract.js --gaia ../Gaia-Cloud --cortexiq ../cortexiq
```

**What it checks — and what it does not.** It machine-checks the *tables* —
status vocabularies against both code tables, every documented difference
against the computed edge diff in both directions — and the *name anchors*
above (that the functions, guards and literals the deltas cite still exist at
the cited locations). It does **not** test behaviour: whether
`ConfirmHypothesis` still lacks a pair check, or whether the contradict case
still rejects, is invisible to it until the anchor string moves. Behavioural
claims in this contract are cited to file and were verified by reading the
code on the date in the header; the anchors catch file-level drift, nothing
finer. A red build here means "contract or code drifted"; a green build does
not mean the behaviour paragraphs are still true.

**CI wiring — to be done when committed.** Until the verifier is wired into a
workflow, "fails the build" is a claim about the future, so it is stated as
one: in Gaia-Cloud, call it from the workflow that runs
`scripts/verify-architecture.js`; in CortexIQ, add a
`make verify-contract` target that shells out to the same script. Both
runners have Node available.

## 8. How this contract was corrected

v1 (2026-12-18) had six substantive errors, found in review and corrected
against code in v2: D3's demotion reading (corroborated→proposed is refine);
D9's claim that a contradiction demotes on both sides (CortexIQ rejects
definitively or only records — new D12); D8's "macro only" counter claim
(every Gaia confirm requires one); the unlisted Gaia exits from `confirmed`
(retract/supersede/correct); the "at most one of a pair" scope (machine path
only); and a D10/D11 cross-reference. The bridge loop is now labelled a
proposal with an explicit coupling key; the verifier's scope is stated
exactly; the "human only" rule is stated as convention. The pivotal open
decisions that change behaviour: D10 + D12, with D6 as their prerequisite on
the CortexIQ side.

A second review of v2 corrected three more: `supersede()` is started by a
person, not by consolidation, and Gaia's machine has no reject path in use;
`external_key` exists on episodes only, so the bridge needs a schema change; and
Gaia's refine goes around the table only from `corroborated`.

Version 3 (2026-12-18) records Bo's decisions on D6, D10 and D12 and follows the
CortexIQ code that implements them.
