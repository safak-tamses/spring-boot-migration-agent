# Gate contract v2

The system analysis (§9) found five gates whose evaluator behaviour differed from the runbook and the gate tests.
Before the wizard could present gate results as enforced, each difference was reconciled under one contract.
The core exports `GATE_CONTRACT_VERSION = 2`; `sbu wizard` refuses to run against an older contract.

| Gate | Runbook | Previous evaluator | Contract v2 (evaluator = test = runbook) | Regression tests |
|---|---|---|---|---|
| G1.2 | verify green, failures+errors = 0, tests ≥ baseline | only timeout failed (`verifyVerdict`) | timeout, non-zero exit/`BUILD FAILURE`, any failure/error and a test count below baseline **fail** | `core/test/gates/contract-v2.test.ts` |
| G2.2 | same, with the target JDK | same helper, timeout only | same strict `verifyVerdict` | same |
| G3.1 | dry-run patch == run | step status only, never failed | `patchEqual !== true` **fails**. Equality is by content: identical patch text, or base file + dry-run patch == file after the run for every file either side touched (two diff tools may align the same edit differently, e.g. repeated `<dependency>` lines). The only other tolerance is line-ending normalisation (`gateContract.normalizeLineEndings`, default `true`, Windows/CRLF). A result recorded with text comparison is re-checked by content when the phase resumes in Fixing | same + `report-patch.test.ts` |
| G4.1 | D1–D6 zero violations | counted but passed | any violation **fails**. Narrow, opt-in tolerance (`gateContract.intermediateEnterpriseTolerance`, default `false`): only D2/D5, only coordinates of `enterprise.groups`, only on a non-final jump of an enterprise-parent project; tolerated items are listed in the gate result and the report risks | same |
| G6.1 | clean verify, failures/errors = 0, reruns visible | failures counted but passed | strict `verifyVerdict`; tests that passed on rerun (flaky) are allowed but surfaced as `tolerated` and as report risks (G6.6) | same |

Other rules that hold for every evaluator:

- Evaluators read only `GateFacts` (measured evidence, plan, POM snapshots, commits, approvals). They never prompt, call a model or change the tree.
- `stepData()` returns data only for a `Passed` step: a missing, blocked or failed step can never make a gate pass.
- Evaluators are deterministic and do not mutate their facts (tested for all 37).
- R7: the first failing attempt puts a mutating phase into `Fixing`; developer changes left in the tree are committed as `manual` on resume and steps flagged `remeasure` run again. A second failure STOPs: attempted changes are kept on `<work-branch>-failed-<phase>-<n>`, evidence is archived, and the work branch is reset to the phase start. F0 gate failures STOP immediately (baseline is read-only).
