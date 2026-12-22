# ProofShift Morning Report

Run ID: `ps-19b9ef78` | Status: **COMPLETED** | Target: `C:\Users\Intelliyash\.gemini\antigravity\scratch\proofshift\target-repo`

## Executive KPIs

| Metric | Value |
| --- | --- |
| SonarQube Quality Gate | OK |
| Coverage Delta | 96.35% -> 96.35% (+0.00%) |
| Mutants Killed | 3/3 (100.0%) |
| Weak AI Tests Caught & Rejected | 0 |
| Unattended Runtime | 6h 30m 2s |
| Crash/Restart Recoveries | 0 |
| SHA-256 Audit Chain | VERIFIED (105 entries, head 3532cbef) |

## Table 1: Ready-to-Merge Branches

| Branch | Target File | Tests Added | Mutants Killed | Exact Mutant Caught | Diff Stats | Merge Command |
| --- | --- | --- | --- | --- | --- | --- |
| `proofshift/harden-is` | `src/is.ts` | 1 | 3/3 | line 2: === -> !== (typeof payload === 'undefined'; -> typeof payload !== 'undefined';) | 1 file changed, 80 insertions(+) | `git merge proofshift/harden-is` |

## Table 2: Safely Rejected / Needs Human Review

| Target File | Outcome | Mutants Killed | Reason |
| --- | --- | --- | --- |
| `src/plainer.ts` | SKIPPED_COMPILE_FAIL | 0/0 | SKIPPED_COMPILE_FAIL after 3 attempts: Passed=5, Failed=1 FAIL " applyValueAnnotations throws error on error": expected [Function] to throw an error |
| `src/transformer.ts` | SKIPPED_COMPILE_FAIL | 0/0 | SKIPPED_COMPILE_FAIL after 3 attempts: Passed=0, Failed=5 FAIL " transformValue should transform a registered class": Cannot read properties of undefined (reading 'size') FAIL " transformValue should transform a bigint": Cannot read properties of undefined (reading 'size') FAIL |
| `src/util.ts` | SKIPPED_COMPILE_FAIL | 0/0 | SKIPPED_COMPILE_FAIL after 3 attempts: Passed=11, Failed=1 FAIL " copy should shallow copy an object": expected false to be true // Object.is equality |
| `src/accessDeep.ts` | SKIPPED_COMPILE_FAIL | 0/0 | SKIPPED_COMPILE_FAIL after 3 attempts: Passed=1, Failed=5 FAIL " getDeep retrieves value from nested Map": expected Map{} to be 'value' // Object.is equality FAIL " walkDeep returns parent and remaining path from nested Map": expected Map{} to be 'value' // Object.is equality FA |

## Pull-the-Plug Recovery Timeline

- No mid-run crashes or SIGINT restarts recorded in this run.

## SonarQube Security Hotspots

- 0 unresolved `TO_REVIEW` security hotspots returned.
