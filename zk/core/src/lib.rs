use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

pub const GATE_VERSION: &str = "p6-gate-1";
pub const USDC_ADDRESS: &str = "0xaf88d065e77c8cc2239327c5edb3a432268e5831";
pub const WETH_ADDRESS: &str = "0x82af49447d8a07e3bd95bd0d56f35241523fbab1";

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct RiskPolicy {
    pub policy_version: String,
    pub chain_id: u64,
    pub execution_mode: String,
    pub allowed_strategies: Vec<String>,
    pub allowed_assets: Vec<String>,
    pub allowed_targets: Vec<String>,
    pub max_notional_per_trade: String,
    pub size_ladder: Vec<String>,
    pub min_gap_bps: u64,
    pub min_net_profit_raw: String,
    pub max_gas_cost_wei: String,
    pub max_state_age_blocks: u64,
    pub max_attempts_per_opportunity: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct DecisionRecord {
    pub opportunity_id: String,
    pub block_number: String,
    pub block_hash: String,
    pub head_block: String,
    pub policy_version: String,
    pub policy_hash: String,
    pub pool_buy: String,
    pub pool_sell: String,
    pub gap_bps: String,
    pub size_raw: String,
    pub calldata_hash: String,
    pub intent_hash: String,
    pub sim_profit_raw: String,
    pub l2_gas: String,
    pub l1_gas: String,
    pub gas_cost_wei: String,
    pub gas_cost_usdc_raw: String,
    pub verdict: String,
    pub reason: Option<String>,
    pub created_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct JournalOutput {
    pub policy_commitment: [u8; 32],
    pub batch_root: [u8; 32],
    pub total_records: u32,
    pub eligible_count: u32,
    pub rejected_counts: Vec<(String, u32)>,
    pub gate_version: String,
    pub policy_version: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum GateVerdict {
    Eligible,
    Rejected(String),
}

pub const RUNTIME_REASONS: &[&str] = &[
    "KILL_SWITCH",
    "RPC_ERROR",
    "REORG",
    "INTENT_MISMATCH",
    "SIM_ERROR",
    "DUPLICATE",
    "SIM_REVERTED",
    "NOT_FINALIZED",
];

pub fn canonical_policy_bytes(policy: &RiskPolicy) -> Vec<u8> {
    serde_json::to_vec(policy).expect("serialize policy")
}

pub fn compute_policy_commitment(policy: &RiskPolicy, salt: &[u8; 32]) -> [u8; 32] {
    let policy_bytes = canonical_policy_bytes(policy);
    let mut hasher = Sha256::new();
    hasher.update(&policy_bytes);
    hasher.update(salt);
    hasher.finalize().into()
}

#[derive(Serialize)]
struct CanonicalDecisionRecord<'a> {
    opportunity_id: &'a str,
    block_number: &'a str,
    block_hash: &'a str,
    head_block: &'a str,
    policy_version: &'a str,
    pool_buy: &'a str,
    pool_sell: &'a str,
    gap_bps: &'a str,
    size_raw: &'a str,
    calldata_hash: &'a str,
    intent_hash: &'a str,
    sim_profit_raw: &'a str,
    l2_gas: &'a str,
    l1_gas: &'a str,
    gas_cost_wei: &'a str,
    gas_cost_usdc_raw: &'a str,
    verdict: &'a str,
    reason: &'a Option<String>,
    created_at: &'a str,
}

pub fn canonical_record_bytes(record: &DecisionRecord) -> Vec<u8> {
    let canonical = CanonicalDecisionRecord {
        opportunity_id: &record.opportunity_id,
        block_number: &record.block_number,
        block_hash: &record.block_hash,
        head_block: &record.head_block,
        policy_version: &record.policy_version,
        pool_buy: &record.pool_buy,
        pool_sell: &record.pool_sell,
        gap_bps: &record.gap_bps,
        size_raw: &record.size_raw,
        calldata_hash: &record.calldata_hash,
        intent_hash: &record.intent_hash,
        sim_profit_raw: &record.sim_profit_raw,
        l2_gas: &record.l2_gas,
        l1_gas: &record.l1_gas,
        gas_cost_wei: &record.gas_cost_wei,
        gas_cost_usdc_raw: &record.gas_cost_usdc_raw,
        verdict: &record.verdict,
        reason: &record.reason,
        created_at: &record.created_at,
    };
    serde_json::to_vec(&canonical).expect("serialize canonical record")
}

pub fn record_leaf_hash(record: &DecisionRecord) -> [u8; 32] {
    let bytes = canonical_record_bytes(record);
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    hasher.finalize().into()
}

pub fn compute_batch_merkle_root(records: &[DecisionRecord]) -> [u8; 32] {
    if records.is_empty() {
        return [0u8; 32];
    }
    let mut current_level: Vec<[u8; 32]> = records.iter().map(record_leaf_hash).collect();

    while current_level.len() > 1 {
        let mut next_level = Vec::with_capacity((current_level.len() + 1) / 2);
        let mut i = 0;
        while i < current_level.len() {
            if i + 1 < current_level.len() {
                let mut hasher = Sha256::new();
                hasher.update(&current_level[i]);
                hasher.update(&current_level[i + 1]);
                next_level.push(hasher.finalize().into());
                i += 2;
            } else {
                // Odd leaf is promoted unchanged per §6.3
                next_level.push(current_level[i]);
                i += 1;
            }
        }
        current_level = next_level;
    }

    current_level[0]
}

pub fn evaluate_record_gate(record: &DecisionRecord, policy: &RiskPolicy) -> GateVerdict {
    // 1. Policy mode & strategies
    if policy.execution_mode != "simulate" || !policy.allowed_strategies.contains(&"arbitrage".to_string()) {
        return GateVerdict::Rejected("POLICY_INVALID".to_string());
    }

    // 2. Staleness check: head_block - block_number <= max_state_age_blocks
    let block_num: u64 = record.block_number.parse().expect("invalid block_number");
    let head_block: u64 = record.head_block.parse().expect("invalid head_block");
    if head_block.saturating_sub(block_num) > policy.max_state_age_blocks {
        return GateVerdict::Rejected("STALE_STATE".to_string());
    }

    // 3. Gap check: gap_bps >= min_gap_bps
    let gap_bps: u64 = record.gap_bps.parse().expect("invalid gap_bps");
    if gap_bps < policy.min_gap_bps {
        return GateVerdict::Rejected("NO_GAP".to_string());
    }

    // 4. Allowlists check: allowed_assets (USDC & WETH) and allowed_targets (pool_buy & pool_sell)
    let allowed_assets_lower: Vec<String> = policy.allowed_assets.iter().map(|a| a.to_lowercase()).collect();
    if !allowed_assets_lower.contains(&USDC_ADDRESS.to_string())
        || !allowed_assets_lower.contains(&WETH_ADDRESS.to_string())
    {
        return GateVerdict::Rejected("NOT_ALLOWED".to_string());
    }

    let buy_target = record.pool_buy.to_lowercase();
    let sell_target = record.pool_sell.to_lowercase();
    let allowed_targets_lower: Vec<String> = policy.allowed_targets.iter().map(|t| t.to_lowercase()).collect();
    if !allowed_targets_lower.contains(&buy_target) || !allowed_targets_lower.contains(&sell_target) {
        return GateVerdict::Rejected("NOT_ALLOWED".to_string());
    }

    // 5. Sizing / notional check
    let size_raw: u128 = record.size_raw.parse().expect("invalid size_raw");
    let max_notional: u128 = policy.max_notional_per_trade.parse().expect("invalid max_notional_per_trade");
    if size_raw == 0 {
        return GateVerdict::Rejected("NO_PROFITABLE_SIZE".to_string());
    }

    // 6. Final Risk Gate (Step 10, evaluateRiskGate):
    // Check 1: sim_profit_raw >= min_net_profit_raw + gas_cost_usdc_raw
    let sim_profit_raw: u128 = record.sim_profit_raw.parse().expect("invalid sim_profit_raw");
    let min_net_profit_raw: u128 = policy.min_net_profit_raw.parse().expect("invalid min_net_profit_raw");
    let gas_cost_usdc_raw: u128 = record.gas_cost_usdc_raw.parse().expect("invalid gas_cost_usdc_raw");
    let required_profit = min_net_profit_raw
        .checked_add(gas_cost_usdc_raw)
        .expect("profit threshold overflow");
    if sim_profit_raw < required_profit {
        return GateVerdict::Rejected("BELOW_MIN_PROFIT".to_string());
    }

    // Check 2: gas_cost_wei <= max_gas_cost_wei
    let gas_cost_wei: u128 = record.gas_cost_wei.parse().expect("invalid gas_cost_wei");
    let max_gas_cost_wei: u128 = policy.max_gas_cost_wei.parse().expect("invalid max_gas_cost_wei");
    if gas_cost_wei > max_gas_cost_wei {
        return GateVerdict::Rejected("GAS_TOO_HIGH".to_string());
    }

    // Check 3: size_raw <= max_notional_per_trade
    if size_raw > max_notional {
        return GateVerdict::Rejected("AMOUNT_TOO_HIGH".to_string());
    }

    GateVerdict::Eligible
}

pub fn verify_record_compliance(record: &DecisionRecord, policy: &RiskPolicy) -> Result<(), String> {
    if record.policy_version != policy.policy_version {
        panic!(
            "Record {} policy_version ({}) does not match committed policy_version ({})",
            record.block_number, record.policy_version, policy.policy_version
        );
    }

    if record.verdict == "ELIGIBLE" {
        let computed = evaluate_record_gate(record, policy);
        match computed {
            GateVerdict::Eligible => Ok(()),
            GateVerdict::Rejected(reason) => Err(format!(
                "Record {} claimed ELIGIBLE but failed policy with reason {}",
                record.block_number, reason
            )),
        }
    } else if record.verdict == "REJECTED" {
        let recorded_reason = record.reason.as_deref().unwrap_or("");
        // If recorded with runtime reason, accept as recorded per §1 item 3
        if RUNTIME_REASONS.contains(&recorded_reason) {
            return Ok(());
        }
        // Otherwise must match computed first failure
        let computed = evaluate_record_gate(record, policy);
        match computed {
            GateVerdict::Eligible => Err(format!(
                "Record {} claimed REJECTED ({}) but policy evaluation passed (ELIGIBLE)",
                record.block_number, recorded_reason
            )),
            GateVerdict::Rejected(computed_reason) => {
                if computed_reason == recorded_reason {
                    Ok(())
                } else {
                    Err(format!(
                        "Record {} claimed reason {} but recomputed reason is {}",
                        record.block_number, recorded_reason, computed_reason
                    ))
                }
            }
        }
    } else {
        Err(format!("Unknown verdict: {}", record.verdict))
    }
}

pub fn compute_journal(
    records: &[DecisionRecord],
    policy: &RiskPolicy,
    salt: &[u8; 32],
) -> JournalOutput {
    let policy_commitment = compute_policy_commitment(policy, salt);
    let batch_root = compute_batch_merkle_root(records);

    let mut eligible_count = 0u32;
    let mut reason_map: BTreeMap<String, u32> = BTreeMap::new();

    for r in records {
        if r.verdict == "ELIGIBLE" {
            eligible_count += 1;
        } else if r.verdict == "REJECTED" {
            let reason = r.reason.clone().unwrap_or_else(|| "UNKNOWN".to_string());
            *reason_map.entry(reason).or_insert(0) += 1;
        }
    }

    let rejected_counts: Vec<(String, u32)> = reason_map.into_iter().collect();

    JournalOutput {
        policy_commitment,
        batch_root,
        total_records: records.len() as u32,
        eligible_count,
        rejected_counts,
        gate_version: GATE_VERSION.to_string(),
        policy_version: policy.policy_version.clone(),
    }
}
