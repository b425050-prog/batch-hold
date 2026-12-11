# Batch Hold

Code Relay 5.0 Round 1 prototype for Tech-Overflow, Web2 Agentic AI × TrueFoundry, Data & Decision Automation.

[Download the 2:05 live demo MP4](https://raw.githubusercontent.com/b425050-prog/batch-hold/main/demo/batch-hold-demo.mp4) · [Pitch deck](docs/pitch-deck.pdf) · [Agent Card](docs/AgentCard_Tech-Overflow.pdf)

Team Tech-Overflow, IIIT Bhubaneswar. Garvit Pahuja is the team lead and Satyam Dhal is the team member.

A batch of defective pushbuttons reaches an electronics kit line. A relabeling event creates competing explanations for which tray used the suspect lot. Batch Hold reads the supplier's plain-text alert, generates feasible assignments from the ledger, ranks available evidence sources, and asks an operator to authorize the exact hold before TrueForge's approval gate and the mock queue write.

In the recorded scenario, archive evidence reduces the hold from 6 kits to 4 and resolves all 4 initially uncertain decisions. The fixture benchmark covers 40 cases and 502 kits, with 20 successful recoveries in 20 cases with a valid alternative. Across the suite, the verifier cleared zero defective kits. Unauthorized and duplicate queue writes both stayed at zero.

| Path | Contents |
| --- | --- |
| `src/` and `agent/` | Verifier, operator authorization, MCP server, and TrueForge agent instructions |
| `data/` and `public/` | Synthetic records and the interactive investigation console |
| `scripts/` and `test/` | Setup, live verification, benchmark runner and regression tests |
| `evaluation/` | Per-case Windows and Ubuntu WSL benchmark results |
| `demo/` and `docs/` | Recorded approval, presentation, Agent Card, and demo script |

## Start the demo on Windows

1. Install Node.js 22.14 or newer. Extract the ZIP and open PowerShell in the extracted Batch Hold folder.
2. Run `npm ci`.
3. Run `.\scripts\setup-local-model.ps1`. This fetches the pinned llama.cpp Windows build and the Qwen3 4B Q4_K_M model, about 2.50 GB. The setup checks the model checksum before using the download.
4. Run `npm run demo`. Wait for “TrueForge is ready.” Keep the terminal open while you demo. The launcher starts the model, MCP connector, and TrueForge on loopback and configures the agent.
5. Open the [judge console](http://127.0.0.1:8792/demo). Pick a scenario, compare **Before evidence** and **Evidence preview**, and use **Copy TrueForge prompt**. The preview uses the same verifier and leaves the live queue unchanged.
6. Click **Open TrueForge**, paste the prompt into a fresh chat, and switch back to **Refresh** the live queue as needed.

If the workspace already has the model files, the launcher can reuse a sibling `batch-hold-model` directory. To use another tool-capable OpenAI-compatible endpoint, set `BATCH_HOLD_MODEL_BASE_URL` to its `/v1` URL and `BATCH_HOLD_MODEL_ID` to its model name before starting the demo. Set `BATCH_HOLD_MODEL_KEY` only if that endpoint needs a key. For a different on-device model location, use `BATCH_HOLD_MODEL_DIR`. Keep credentials out of file fixtures and submissions.

On Linux, install a C++ compiler, `make` and Python before `npm ci` so TrueForge's SQLite module can build. Use a native Linux `llama-server` and the same GGUF model, or supply `BATCH_HOLD_MODEL_BASE_URL` for a tool-capable endpoint.

## Run the recorded case

1. In a second terminal run `npm run reset -- archived-y` if you have already run this case. This resets the synthetic queue, stored evidence and memory for the named case. Start a fresh TrueForge chat after a reset.
2. Paste **Investigate archived-y and prepare a shipment hold for operator review.**
3. Expand the tool cards. The agent reads `SUP-017`, extracts `B17`, and generates two histories. The opening case is **2 confirmed, 4 possible and 6 cleared**. The floor scan (score 2.55) fails its checksum, so the remaining archive (1.73) ranks first. The archive confirms Tray Y, leaving **4 confirmed, 0 possible and 8 cleared**.
4. After the prepared response, click **Refresh** in the console. Review **K01, K02, K05, K06**, with all 12 rows still READY. Off-screen, copy the local operator key from the file printed by the launcher. With default paths, run `Get-Content .batch-hold/operator-key | Set-Clipboard` in PowerShell. Paste it into **Local operator key** and click **Authorize this plan**.
5. Click **Copy approval prompt** and paste it into the same TrueForge chat. TrueForge pauses at `commit_hold`. Review the same four IDs, choose **Allow** for this call, and show the returned report and updated queue. The four listed IDs should now be HELD, with eight others READY.
6. To rehearse denial, reset the case, repeat operator review and choose **Deny** at the native card. All 12 rows should stay READY. The short-lived ticket is scoped to your synthetic case. Keep it and the operator key off-screen during a public recording.

In a three-minute recording, show the before state, the failed and recovered lookups, the live approval, and the final queue. Let the tool cards carry the evidence.

| Alternative case | Expected proposal |
| --- | --- |
| `archived-x` | The archive points to X. Hold K01, K02, K03, K04. |
| `no-evidence` | Both checks fail. Propose a temporary hold on K01–K06 and request a physical scan. |
| `conflicting` | Archive entries disagree. Propose a temporary hold on K01–K06 and escalate to the station lead. |
| `expanded` | Three feasible histories. The catalog offers the material audit ledger after floor failure. Tray Z yields K01, K02, K07, K08. |
| `follow-up-y` | After reading a verified archive in `archived-y`, a fresh case on the same lineage can reuse the verified tray fact. |

The same prompt works with any scenario. Reset `archived-y` before recording to show the failed scan. Run `follow-up-y` before resetting `archived-y` to demonstrate reuse across cases.

## How the prototype works

- The `data/` fixtures contain the supplier messages, the two- and three-tray ledgers, the shipping manifest, the available evidence, and the source catalog.
- `src/case.mjs` generates tray assignments from the lot-count constraints. A kit is confirmed when every feasible history affects it, possible when only some do, and cleared when none do. If enumeration crosses 128 histories or its search-work budget, or evidence permits zero feasible histories, every unresolved tray kit stays in the proposed hold. Direct clear records still clear their own kits.
- Evidence checks are ranked by expected uncertain kits resolved × reliability ÷ (effort + latency in seconds / 10). Expected gain uses equal weights on the feasible histories. Reliability is the estimated probability that a lookup returns usable evidence. The verifier separately validates every returned evidence record. The catalog is limited to registered, case-relevant sources.
- The model follows `agent/INSTRUCTIONS.md`. It reads the alert, identifies the lot, and chooses from the updated evidence rankings. The SQLite store records verified provenance with the lineage, assembly run and lot. A later case on that lineage can reuse the evidence, with independent mock queue rows.
- The console authenticates a separate local operator key and issues a five-minute ticket for the reviewed case, plan, kit IDs, evidence version and queue revision. Only the ticket digest is stored in SQLite. TrueForge independently pauses the exact `commit_hold` call. Before writing, the service checks the ticket and all binding values in one SQLite transaction. The plan ID and exact ticket identify a retry, which returns the original receipt without changing queue rows.
- The prototype trusts the local operator, the workspace and the TrueForge runtime. The MCP token cannot issue an operator ticket or write by itself. Production would use authenticated operators and a trusted service boundary. The short-lived ticket is shared with TrueForge so the operator can review the write there.

Run `npm test` for recovery, search-boundary, connector authorization, stale-queue and retry checks. Run `npm run benchmark` to reproduce the 40 seeded cases. The benchmark times the verifier and SQLite investigation path and counts scenario outcomes against independent synthetic ground truth. It excludes model and operator wait. Pass an output path after `--` to save per-case results. `evaluation/benchmark-windows.json` contains the submission run.

When the demo is running with a fresh synthetic case, `node scripts/verify-trueforge.mjs archived-y allow` uses the local operator test key and TrueForge API to exercise both gates. Use `deny` for the negative path or `pause` to leave the real approval card open for inspection. Keep these scripted decisions in the synthetic fixture environment.

The source data is synthetic. The prototype marks rows in a local mock shipping queue. Keep `.batch-hold/`, runtime logs, model weights and dependency folders out of the public repo.

References include [Code Relay track and submission rules](https://code-relay-5.0.webnd-iitbbs.in/event), [Oracle product genealogy](https://docs.oracle.com/en/cloud/saas/supply-chain-and-manufacturing/25d/faumf/overview-of-tracing-product-genealogy.html), [TrueForge tool approval](https://trueforge.dev/create-agent/overview#tool-approval), and [Qwen3 4B weights](https://huggingface.co/Qwen/Qwen3-4B-GGUF).
