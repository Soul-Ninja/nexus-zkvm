# Nexus-ZKVM

[![CI](https://github.com/Soul-Ninja/nexus-zkvm/actions/workflows/ci.yml/badge.svg)](https://github.com/Soul-Ninja/nexus-zkvm/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**A DeFi trading agent that proves, with a zero-knowledge proof, that every decision it made followed its risk policy, without revealing the policy.**

**[Live demo →](https://soul-ninja.github.io/nexus-zkvm/)** the backtest report, viewable on any device.

It finds arbitrage and liquidation opportunities on Arbitrum One and simulates each trade on a local fork of the chain. A deterministic risk gate approves or rejects each one. A [RISC Zero](https://risczero.com) zkVM proof then shows that every recorded decision obeyed a committed, salted policy. The system is **simulate-only**: it never signs or sends a real transaction.

![Backtest report](assets/report.png)

## Highlights

| | |
|---|---|
| **Backtest** | 278 historical candidate blocks replayed through the pipeline: 6 trades approved, **73.33 USDC simulated net profit**, re-runs identical (10/10 determinism check) |
| **Zero-knowledge proof** | 20-decision batch proven locally on CPU in ~15 min at 9.2 GB peak RAM; verification rejects any changed, flipped or dropped record |
| **Smart contracts** | Flash-loan liquidator (Aave V3) and two-pool arbitrage (Uniswap V3 / SushiSwap V3), tested on forks pinned to real Arbitrum blocks; AI-assisted audit found 0 findings, 7 low leads |
| **Honest ML** | A time-split evaluation found only 9 profitable examples, too few to train on, so the rule-based baseline was kept instead of shipping an overfit model |
| **Money handling** | All amounts are integers (raw token units); no floating point in any decision or report figure |

## How it works

```mermaid
flowchart LR
    A[Arbitrum One<br/>archive RPC] -->|read-only| B[Candidate scan<br/>pool prices & gaps]
    B --> C[Local fork simulation<br/>Anvil + TwoPoolArb]
    C --> D{Deterministic<br/>risk gate}
    D -->|ELIGIBLE / REJECTED| E[(Decision records<br/>SQLite)]
    E --> F[RISC Zero guest<br/>re-checks every decision]
    P[Policy + secret salt] -. private .-> F
    F --> G[Receipt<br/>public: C, R, counts]
    E --> H[Backtest report<br/>static HTML]
    G --> H
```

1. **Detect.** For each block, read Uniswap and SushiSwap WETH/USDC pool prices and measure the gap.
2. **Simulate.** Fork the chain at that block with Anvil, find the most profitable trade size, and run the real `TwoPoolArb` contract.
3. **Decide.** A deterministic gate checks staleness, allowlists, trade size, gas and minimum net profit after gas. Every decision is recorded with a reason.
4. **Prove.** A Rust guest program re-runs the same gate on every recorded decision inside the zkVM. The proof's public output is the policy commitment **C** = SHA-256(policy ‖ salt), the Merkle root **R** of the records, and summary counts. The policy values and the salt stay private inputs.
5. **Report.** A replay of all candidate blocks feeds one self-contained HTML report (inline SVG charts, no external requests).

## Tech stack

| Area | Tools |
|---|---|
| Smart contracts | Solidity 0.8.28, Foundry (forge, anvil), fork tests at pinned blocks |
| Agent and backtest | TypeScript on Node.js 24 (`node:sqlite`, `node:test`), viem |
| Zero-knowledge | Rust, RISC Zero zkVM 3.1.0 (local CPU proving) |
| ML evaluation | Python (time-split evaluation, leakage checks) |
| Chain | Arbitrum One: Aave V3, Uniswap V3, SushiSwap V3 |

## Repository layout

```
contracts/      Foundry project: FlashLiquidator, TwoPoolArb, fork tests
apps/indexer/   Read-only Aave V3 borrower indexer
apps/agent/     Decision pipeline, risk gate, backtest replay, report builder
ml/             Candidate dataset and ML-vs-baseline evaluation
zk/             RISC Zero workspace: core gate, guest, host prover/verifier, tests
assets/         README images
```

## Results

All figures come from `reports/generated/p7/backtest.json` (amounts in raw 6-decimal USDC). The candidate list is published in [`ml/data/dataset.csv`](ml/data/dataset.csv).

- **Blocks replayed:** `278 / 278` (blocks `515,946,220`–`521,801,955`)
- **Pipeline pair coverage (`uni_500`/`sushi_500`):** `236` in coverage, `42` out of coverage (including 3 dataset positives on other pool pairs: blocks `516267983`, `521208670`, `521208672`)
- **Verdicts:** `6 ELIGIBLE`, `272 REJECTED` (`NO_PROFITABLE_SIZE`: 184, `BELOW_MIN_PROFIT`: 54, `NO_GAP`: 33, `SIM_ERROR`: 1, block `521208682`, a local Anvil simulation failure, not retried)
- **Simulated net USDC (`ELIGIBLE` rows, `sim_profit_raw - gas_cost_usdc_raw`):** total `73.326583`, mean `12.221097`, min `1.372817`, max `59.450672`
- **Against the dataset labels:** `6` true positives, `3` positives on pool pairs the pipeline does not evaluate, `0` false positives, `269` true negatives
- **Determinism:** `10 / 10` re-runs identical across verdict, reason, size, profit, gas and block hash
- **Simulation latency:** median `39.7 s` per block (p95 `48.3 s`), almost all of it Anvil fork start-up; blocks rejected before simulation take ~`0.5 s`

### The proof

| Public output | Value |
|---|---|
| Image ID | `df5601e68f3eafd1cc4df892b822c260e455f98cb4bb8ad7ad56f508602de93a` |
| Policy commitment **C** | `0x7cefdb64ced76e1a5258af7bcaa0884a1c66b05a44e0a34180260e4572f818f1` |
| Batch Merkle root **R** | `0xbf9d2c0e363de39c2878202305d94a10937da3b1ca79f999965daa5495707c17` |
| Batch | 20 records: 6 ELIGIBLE, 12 `NO_GAP`, 2 `BELOW_MIN_PROFIT`; gate `p6-gate-1`, policy `p4-sim-1` |
| Proving cost | 15 min 18 s wall clock, 9.17 GB peak RSS, 563,524-byte receipt (real proof, `RISC0_DEV_MODE=0`) |

The receipt is committed at [`zk/data/receipt.bin`](zk/data/receipt.bin), so you can check it yourself (see below). Tests show that flipping a verdict, lowering a profit, malformed numbers, a wrong policy, a dropped record and a wrong image ID all fail verification.

## Getting started

**Prerequisites:** Node.js 24+, [Foundry](https://getfoundry.sh), Rust with the [RISC Zero toolchain](https://dev.risczero.com/api/zkvm/install) (`rzup`, version 3.1.0). Re-running the replay also needs an Arbitrum One archive RPC endpoint in the `ARBITRUM_RPC_URL` environment variable.

```bash
# 1. Agent unit tests (offline; D3/D6 additionally need ARBITRUM_RPC_URL)
cd apps/agent && npm ci && npm test

# 2. ZK tests (builds the guest; uses a fixed test salt)
cd zk && RISC0_DEV_MODE=0 cargo test --release -p zk-tests

# 3. Verify the committed proof receipt
cd zk && cargo run --release -p host -- verify \
  --expected-image-id df5601e68f3eafd1cc4df892b822c260e455f98cb4bb8ad7ad56f508602de93a \
  --expected-c 0x7cefdb64ced76e1a5258af7bcaa0884a1c66b05a44e0a34180260e4572f818f1 \
  --expected-r 0xbf9d2c0e363de39c2878202305d94a10937da3b1ca79f999965daa5495707c17

# 4. Replay the backtest and build the report (needs ARBITRUM_RPC_URL and anvil; ~3 h)
cd apps/agent
node src/cli.ts backtest run   --db data/backtest.sqlite
node src/cli.ts backtest check --db data/backtest.sqlite
env -u ARBITRUM_RPC_URL node src/cli.ts report build --db data/backtest.sqlite
# open reports/generated/p7/index.html
```

Proving a new batch (`cargo run --release -p host -- prove`) needs about 10 GB of RAM and reads a private 32-byte salt from `~/.nexus/p6.salt`.

## Limitations

These lists are part of the project's acceptance criteria and are reproduced word for word. Decision IDs (`D-0xx`) and `phase-6.md` refer to the project's internal planning records, which are not published.

**What the ZK proof does not prove:**

1. **Input authenticity.** The record fields (prices, simulated profit, gas) are the pipeline's claims; the proof does not re-derive them from chain data.
2. **Completeness.** A dishonest operator could leave records out of a batch. **R** only binds the records that were included.
3. **Runtime reasons** (`KILL_SWITCH`, `RPC_ERROR`, `REORG`, `INTENT_MISMATCH`, `SIM_ERROR`, `SIM_REVERTED`, `NOT_FINALIZED`, `DUPLICATE`) are accepted as recorded, not re-checked.
4. **Strategy secrecy.** Decisions reveal pools, sizes and blocks; only the policy thresholds are hidden. They can also partly be inferred from outcomes.
5. **No real trades exist** (D-039). This is an audit of simulated decisions.
6. **The `p4-sim-1` policy is public.** `apps/agent/policy/p4-sim.json` is on the public GitHub repository (commit `98797bf`). For this batch, C binds the proof to that exact policy, but its thresholds are not hidden. Hiding needs a policy that was never published (D-050).

**What the backtest results will and will not mean:**

1. **Simulated only.** Every profit figure is a local-fork simulation at historical state. No trade was sent, and real execution would face competition, latency and ordering the replay does not model (D-037).
2. **One pool pair.** The Phase 4 pipeline evaluates a single fixed Uniswap/SushiSwap WETH/USDC pair. For a Phase 5 candidate on another pair, the pipeline still evaluates only its own pair at that block, so the recorded verdict says nothing about the candidate's pair. The report counts these blocks as **out of coverage**, not as misses.
3. **Arbitrage only.** The liquidation path (Phase 2) is fork-tested but is not part of the pipeline, so it is not in the backtest.
4. **Latency is simulation latency.** Time from "decide" start to recorded verdict on this PC, including Anvil startup. It is not block-arrival-to-decision latency on a live node.
5. **ML.** Phase 5 found too few positives to train a model (D-044). The report restates that result; no new ML work.
6. **Proof scope.** The Phase 6 limitations (phase-6.md §1, items 1–6) apply, including the public `p4-sim-1` policy.

## Safety

This repository operates strictly in **read-only indexing, offline analysis, and local-fork simulation** mode. No live trading is performed, no contracts are deployed to any live network, no private keys or transaction broadcasting paths are enabled, and no profit claims are made. The only signing in the code uses Anvil's built-in test account against a local `127.0.0.1` fork.

## License

[MIT](LICENSE)
