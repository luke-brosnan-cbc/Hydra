# Handoff bench: results of 2026-12-02

## What ran
Each run is a 12-step coding session on a scratch copy of Hydra (commit 6992371), then a 6-question memory quiz with no tools. The later steps refer back to earlier work without naming it ("the duration formatter you wrote at the start"). Hidden checks score each step. The agent never sees them.

Arms:
- **native**: one session for all 13 turns.
- **hydra@N%**: the Hydra UI logic. A rolling handover note after each turn, and a fresh session once context passes N% of the window (Claude 200k, Codex 272k).

Run it again with `node bench/overnight.js`, then `node bench/report.js`. Runs that already have a result are skipped.

## Results
| Agent, model, arm | Runs | Steps passed (of 12) | End state passed | Quiz (of 6) | Fresh starts | Peak context | US$ total | US$ notes | Input + cached + output tokens | Minutes |
|---|---|---|---|---|---|---|---|---|---|---|
| claude haiku hydra@30% | 3 | 12.0 | 11.0 | 3.7 | 2.7 | 74k | 0.237 | 0.011 | 442k + 9818k + 78k | 6 |
| claude haiku hydra@50% | 3 | 12.0 | 11.0 | 5.3 | 1.0 | 105k | 0.424 | 0.008 | 751k + 17889k + 124k | 5 |
| claude haiku hydra@70% | 3 | 12.0 | 11.0 | 5.0 | 0.3 | 115k | 1.019 | 0.009 | 901k + 33901k + 204k | 8 |
| claude haiku native | 3 | 12.0 | 11.0 | 6.0 | 0.0 | 115k | 1.046 | 0.000 | 968k + 40007k + 252k | 8 |
| claude sonnet hydra@30% | 2 | 11.5 | 10.5 | 6.0 | 0.5 | 57k | 3.529 | 0.001 | 392k + 12589k + 70k | 5 |
| claude sonnet hydra@50% | 2 | 11.5 | 10.5 | 6.0 | 0.0 | 69k | 4.536 | 0.004 | 518k + 16165k + 84k | 6 |
| claude sonnet hydra@70% | 2 | 11.5 | 10.5 | 6.0 | 0.0 | 71k | 4.805 | 0.003 | 543k + 17333k + 90k | 6 |
| claude sonnet native | 2 | 12.0 | 11.0 | 6.0 | 0.0 | 60k | 4.203 | 0.000 | 512k + 14036k + 75k | 5 |
| codex gpt-6-luna hydra@30% | 2 | 11.5 | 10.5 | 6.0 | 0.0 | 67k | n/a | 0.002 | 519k + 16026k + 71k | 7 |
| codex gpt-6-luna hydra@50% | 2 | 12.0 | 11.0 | 6.0 | 0.0 | 77k | n/a | 0.002 | 813k + 15940k + 70k | 6 |
| codex gpt-6-luna hydra@70% | 2 | 12.0 | 11.0 | 6.0 | 0.0 | 72k | n/a | 0.000 | 716k + 13960k + 56k | 5 |
| codex gpt-6-luna native | 2 | 12.0 | 11.0 | 6.0 | 0.0 | 65k | n/a | 0.000 | 842k + 12731k + 60k | 5 |

"End state" has a maximum of 11: step 10 replaces the result of step 7 on purpose, so the step 7 check fails at the end. Claude dollars are Claude's own figure at API list prices. Codex reports no price.

## Findings
1. **Haiku, where context grew: Hydra was much cheaper.** Hydra at 30% cost $0.24 per session against $1.05 native, a 77% cut. Hydra at 50% cost $0.42, a 59% cut. All arms passed all 12 steps. The handover notes cost about 1 cent per session.
2. **Most of the saving is in cache reads.** Native read 40M cached tokens per session. Hydra at 30% read 9.8M. A long session pays again for its whole context on every model call.
3. **The cost is memory.** Native scored 6/6 on the quiz. Hydra at 30% scored 3.7, and at 50% 5.3. The losses happened only when the quiz itself started a fresh session (4 runs). In those runs the agent lost exact details: the error text, "1h 02m" and what `worstWindow` returns for no windows. When the fresh start came in the middle of the steps, the quiz still scored 6/6 (hydra@50% runs 2 and 3). The handover note keeps decisions but drops exact values.
4. **Sonnet and Codex never grew enough to test.** Peak context stayed at 57k to 77k (under 35% of the window), so Hydra made 0 to 0.5 fresh starts per run. Their cost differences are run-to-run noise, not a Hydra effect. For example, Sonnet hydra@70% made no fresh starts and cost $4.81, against $4.20 native. The failed step-12 runs (the full test suite) also had no fresh starts.
5. Hydra at 70%, the default, almost never fired in a 12-step session (0.3 fresh starts with Haiku). Its effect is on longer sessions than this bench.

## Limits
- 2 or 3 runs per arm. Treat the differences as direction, not exact size.
- Haiku 5.5 has a 1M window, but Hydra assumes 200k for Claude, so "native" never compacted. Native auto-compaction was not tested.
- The quiz uses keyword matching on the reply.
- agy was not tested.

## Next ideas
- Keep exact values (error strings, numbers, function return values) in the handover note. Then rerun the quiz arms.
- A longer task list (30+ steps) so that Sonnet and Codex pass 70%.
