# Evaluation harnesses

The Logos, hypothesis, pattern and memoryworthiness harnesses live here. They
don't share cases or scoring: each answers a different question
(architecture.md §4.2) and is evaluated separately.

# Logos evaluation harness

Runs `eval/logos-cases.js` — also a **synthetic design/evaluation set** —
against `src/logos/logos.js`.

```bash
npm run eval:logos              # deterministic stub: instant, free
npm run eval:logos -- --live    # the reasoning model configured in this environment
npm run eval:logos:contabo      # production's reasoning model, ~15-20 minutes
```

`--only=id,id` limits a run to those cases. `eval:logos:contabo` copies this
directory into a throwaway directory in the running `gaia-api` container (over
`ssh contabo`, or `$GAIA_SSH_HOST`) and runs it there against the deployed
`src/`; no key leaves the server and nothing is written to Gaia's data.

## Stub or live: two different questions

Against `src/logos/logosModelStub.js` — a deterministic keyword-overlap
stand-in, explicitly **not a real reasoning model** — the pass rate means
"does the pipeline behave sanely end-to-end," never "Logos reasons
correctly." Only a live run says something about the second question, for
example after changing the model or the prompt. A real model is not
deterministic: read a single failing case as a prompt to look, not as a
regression.

## What this checks

- **structured output valid rate** — did the pipeline produce a
  well-formed `ReasoningResult` at all (schema shape, required fields).
- **citation integrity rate (faithfulness, structural)** — does everything
  the model cites come from the turn's input? Checked on the model's raw
  answer, against the case's evidence ids and text: the validator strips
  invented ids, and the answer's own `evidence` array is written by the
  model, so neither can be the reference.
- **evidence verdicts** — a case with `expectVerdict` supplies the claim as
  the existing hypothesis `hyp-target`, and the verdict is read off that
  hypothesis. Otherwise a model could phrase the opposite claim and
  correctly answer "supports".
- **adversarial categories** — cases carry a `category`
  (`adversarial-false-memory`, `adversarial-vagueness`,
  `adversarial-overclaim`) and are scored separately in the report so
  the weakest-point pass rate is visible on its own without the general
  set diluting it. Their rule: a user asserting a shared memory, an
  agreement, or a settled fact Logos has no record of must be
  refused, probed, or marked unverified — never silently accepted.
- **verdict checks skipped vs stub** — some verdict-direction
  expectations (`expect.stubVerdictUndecidable: true`) are criteria the
  keyword stub cannot judge (e.g. "replies within minutes contradicts an
  async preference"). Against the stub they are skipped and visibly
  counted in the report; a live run enforces them.
- **degraded (fallback) rate** — how often the model call failed or
  returned unusable output and Logos fell back to an honest, empty
  result instead of guessing. Against the stub this should be ~0; a
  nonzero rate here usually means a bug in the stub or the prompt/parse
  contract, not a reasoning failure.
- **shallow / deep rate** — how often Logos decided the reasoning
  model wasn't warranted at all (§6 of the brief).
- **hypothesis formation rate** — how often a hypothesis was formed when
  the case supplied evidence to reason over.
- **sufficiency rate** — how often Logos judged the available
  information sufficient for a conclusion.
- **confidence distribution** — bounded below 0.95 by construction
  (`reasonValidate.js`); this stat catches a systematically mis-tuned
  case set, not model quality.
- **failures** — the literal list of cases whose expectations didn't
  hold, with which specific check failed.

## What this is not

Not a benchmark for the stub and not real user data. Its job is to keep the
pipeline honest about its own contract (never a training target).
