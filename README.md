# Nexus-ZKVM

A simulate-only research and demonstration system on Arbitrum One that pairs a deterministic, local-fork arbitrage decision pipeline with a RISC Zero zero-knowledge proof of risk-policy compliance and an offline backtest report.

## Architecture

- **`apps/indexer/`** — Read-only Arbitrum One Aave V3 borrower indexer and health-factor snapshotter.
- **`contracts/`** — Fork-tested Foundry smart contracts (`FlashLiquidator` for Aave V3 liquidations, `TwoPoolArb` for Uniswap V3 / SushiSwap V3 WETH/USDC arbitrage); nothing is deployed to any live network.
- **`apps/agent/`** — Simulate-only decision pipeline (`pipeline.ts`, `policy.ts`, `sim.ts` with an in-process loopback RPC relay), dataset builder (`dataset.ts`), backtest replay (`backtest.ts`), and offline report generator (`report.ts`).
- **`ml/`** — Offline candidate dataset (`ml/data/dataset.csv`, 278 rows across blocks `515,946,220`–`521,801,955`) and ML evaluation (9 positives found — below the 100-positive threshold, so rule baseline retained).
- **`zk/`** — RISC Zero workspace (`zk/core`, `zk/methods`, `zk/host`, `zk/tests`) proving that every decision in a committed batch obeys the deterministic risk gate under a salted policy commitment.
- **`reports/generated/p7/`** — Offline backtest output (`backtest.json` and self-contained `index.html`, git-ignored).

## Backtest Results (2026-11-29)

Replayed across all 278 candidate blocks from `ml/data/dataset.csv` (`515,946,220`–`521,801,955`) using:

```bash
cd apps/agent
node src/cli.ts backtest run --db data/backtest.sqlite
node src/cli.ts backtest check --db data/backtest.sqlite
env -u ARBITRUM_RPC_URL node src/cli.ts report build --db data/backtest.sqlite
```

The candidate list (`ml/data/dataset.csv`) and the project's planning documents are not published in this repository, so the replay cannot be re-run from a clone alone.

Key numbers from `reports/generated/p7/backtest.json` (amounts in raw 6-decimal USDC integers):

- **Blocks replayed:** `278 / 278`
- **Pipeline pair coverage (`uni_500`/`sushi_500`):** `236` in coverage, `42` out of coverage (including 3 dataset positives on other pool pairs: blocks `516267983`, `521208670`, `521208672`)
- **Verdicts:** `6 ELIGIBLE`, `272 REJECTED` (`NO_PROFITABLE_SIZE`: 184, `BELOW_MIN_PROFIT`: 54, `NO_GAP`: 33, `SIM_ERROR`: 1 — block `521208682`, a local Anvil simulation failure, not retried)
- **Simulated Net USDC (`ELIGIBLE` rows, `sim_profit_raw - gas_cost_usdc_raw`):**
  - Total: `73326583` (`73.326583 USDC`)
  - Mean (integer division): `12221097` (`12.221097 USDC`)
  - Min: `1372817` (`1.372817 USDC`) | Max: `59450672` (`59.450672 USDC`)
- **2×2 Comparison vs Dataset (`y = 1` vs `ELIGIBLE`):** `6` true positives, `3` out-of-coverage dataset positives (`REJECTED`), `0` false positives, `269` true negatives
- **Determinism check (`backtest check`):** `10 / 10` identical across `verdict`, `reason`, `size_raw`, `sim_profit_raw`, `gas_cost_usdc_raw`, and `block_hash`
- **Simulation latency:** Overall median `39,654 ms` (p95 `48,341 ms`); Anvil used (245 blocks): median `40,025 ms` (p95 `48,450 ms`); Pre-filter only (33 blocks): median `504 ms` (p95 `942 ms`)

## ZK Proof of Policy Compliance

A RISC Zero guest (`zk/methods/gate`) proves that every decision in batch **R** (a binary SHA-256 Merkle root over canonical records) agrees with the deterministic risk gate applied under a policy whose salted SHA-256 commitment is **C**, and that every `ELIGIBLE` decision satisfies every policy threshold.

- **Image ID:** `df5601e68f3eafd1cc4df892b822c260e455f98cb4bb8ad7ad56f508602de93a`
- **Policy Commitment (`C`):** `0x7cefdb64ced76e1a5258af7bcaa0884a1c66b05a44e0a34180260e4572f818f1`
- **Batch Merkle Root (`R`):** `0xbf9d2c0e363de39c2878202305d94a10937da3b1ca79f999965daa5495707c17`
- **Batch summary:** `20` records (`6 ELIGIBLE`, `14 REJECTED`: `NO_GAP`: 12, `BELOW_MIN_PROFIT`: 2), Gate `p6-gate-1`, Policy `p4-sim-1`
- **Local proving:** `15m 18.42s` wall clock, `9,611,152 KB` (~9.17 GB) peak RSS, `563,524 byte` receipt (`RISC0_DEV_MODE=0`)

To verify a local receipt against the expected image ID and commitments:

```bash
cd zk
cargo run --release -p host -- verify \
  --expected-image-id df5601e68f3eafd1cc4df892b822c260e455f98cb4bb8ad7ad56f508602de93a \
  --expected-c 0x7cefdb64ced76e1a5258af7bcaa0884a1c66b05a44e0a34180260e4572f818f1 \
  --expected-r 0xbf9d2c0e363de39c2878202305d94a10937da3b1ca79f999965daa5495707c17
```

**Explicitly not proven:**

1. **Input authenticity.** The record fields (prices, simulated profit, gas) are the pipeline's claims; the proof does not re-derive them from chain data.
2. **Completeness.** A dishonest operator could leave records out of a batch. **R** only binds the records that were included.
3. **Runtime reasons** (`KILL_SWITCH`, `RPC_ERROR`, `REORG`, `INTENT_MISMATCH`, `SIM_ERROR`, `SIM_REVERTED`, `NOT_FINALIZED`, `DUPLICATE`) are accepted as recorded, not re-checked.
4. **Strategy secrecy.** Decisions reveal pools, sizes and blocks; only the policy thresholds are hidden. They can also partly be inferred from outcomes.
5. **No real trades exist** (D-039). This is an audit of simulated decisions.
6. **The `p4-sim-1` policy is public.** `apps/agent/policy/p4-sim.json` is on the public GitHub repository (commit `98797bf`). For this batch, C binds the proof to that exact policy, but its thresholds are not hidden. Hiding needs a policy that was never published (D-050).

## Quickstart

- **Agent unit tests** (set `ARBITRUM_RPC_URL` in your environment for RPC-backed dataset tests `D3`/`D6`; unit tests `U1`–`U9` and `T1`–`T8` run without live transactions):
  ```bash
  cd apps/agent && npm test
  ```
- **ZK test suite** (runs locally against `zk/tests/fixtures/batch.json` using a test salt):
  ```bash
  cd zk && RISC0_DEV_MODE=0 cargo test --release -p zk-tests
  ```
- **Offline report build** (requires no `ARBITRUM_RPC_URL` once `data/backtest.sqlite` exists):
  ```bash
  cd apps/agent && env -u ARBITRUM_RPC_URL node src/cli.ts report build --db data/backtest.sqlite
  ```

## What the results will and will not mean

1. **Simulated only.** Every profit figure is a local-fork simulation at historical state. No trade was sent, and real execution would face competition, latency and ordering the replay does not model (D-037).
2. **One pool pair.** The Phase 4 pipeline evaluates a single fixed Uniswap/SushiSwap WETH/USDC pair. For a Phase 5 candidate on another pair, the pipeline still evaluates only its own pair at that block, so the recorded verdict says nothing about the candidate's pair. The report counts these blocks as **out of coverage**, not as misses.
3. **Arbitrage only.** The liquidation path (Phase 2) is fork-tested but is not part of the pipeline, so it is not in the backtest.
4. **Latency is simulation latency.** Time from "decide" start to recorded verdict on this PC, including Anvil startup. It is not block-arrival-to-decision latency on a live node.
5. **ML.** Phase 5 found too few positives to train a model (D-044). The report restates that result; no new ML work.
6. **Proof scope.** The Phase 6 limitations (phase-6.md §1, items 1–6) apply, including the public `p4-sim-1` policy.

## Safety Statement

This repository operates strictly in **read-only indexing, offline analysis, and local-fork simulation** mode. No live trading is performed, no contracts are deployed to any live network, no private keys or transaction broadcasting paths are enabled, and no profit claims are made.
