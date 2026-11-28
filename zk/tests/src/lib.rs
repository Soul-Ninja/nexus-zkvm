#[cfg(test)]
mod tests {
    use methods::{GATE_ELF, GATE_ID, TRIVIAL_ELF, TRIVIAL_ID};
    use risc0_zkvm::{default_executor, ExecutorEnv, LocalProver, Prover};
    use std::fs;
    use zk_core::{
        compute_batch_merkle_root, compute_policy_commitment, evaluate_record_gate,
        DecisionRecord, GateVerdict, JournalOutput, RiskPolicy, RUNTIME_REASONS,
    };

    const TEST_SALT: [u8; 32] = [42u8; 32];

    fn find_file(paths: &[&str]) -> String {
        for p in paths {
            if let Ok(c) = fs::read_to_string(p) {
                return c;
            }
        }
        panic!("Could not find file in any candidate path: {:?}", paths);
    }

    fn load_test_policy() -> RiskPolicy {
        let content = find_file(&[
            "../../apps/agent/policy/p4-sim.json",
            "../apps/agent/policy/p4-sim.json",
            "apps/agent/policy/p4-sim.json",
        ]);
        serde_json::from_str(&content).expect("parse policy json")
    }

    fn load_test_batch() -> Vec<DecisionRecord> {
        let content = find_file(&[
            "fixtures/batch.json",
            "tests/fixtures/batch.json",
            "zk/tests/fixtures/batch.json",
        ]);
        serde_json::from_str(&content).expect("parse batch json")
    }

    /// G1: Native gate (`zk/core`) vs every recorded decision in the batch.
    /// Expected: 20/20 identical verdicts and reasons.
    #[test]
    fn test_g1_native_gate_matches_batch() {
        let policy = load_test_policy();
        let batch = load_test_batch();
        assert_eq!(batch.len(), 20, "Batch must contain 20 records");

        for record in &batch {
            let verdict = evaluate_record_gate(record, &policy);
            if record.verdict == "ELIGIBLE" {
                assert_eq!(
                    verdict,
                    GateVerdict::Eligible,
                    "Record for block {} should be ELIGIBLE",
                    record.block_number
                );
            } else if record.verdict == "REJECTED" {
                let recorded_reason = record.reason.as_deref().unwrap_or("");
                if !RUNTIME_REASONS.contains(&recorded_reason) {
                    match verdict {
                        GateVerdict::Rejected(reason) => {
                            assert_eq!(
                                reason, recorded_reason,
                                "Record for block {} reason mismatch",
                                record.block_number
                            );
                        }
                        GateVerdict::Eligible => {
                            panic!(
                                "Record for block {} recomputed as ELIGIBLE but recorded as REJECTED ({})",
                                record.block_number, recorded_reason
                            );
                        }
                    }
                }
            }
        }
    }

    /// M1: Flip one ELIGIBLE to REJECTED (or vice versa).
    /// Expected: Guest panics; execution fails.
    #[test]
    fn test_m1_mutation_flip_verdict() {
        let policy = load_test_policy();
        let mut batch = load_test_batch();

        let rec = batch.iter_mut().find(|r| r.verdict == "ELIGIBLE").unwrap();
        rec.verdict = "REJECTED".to_string();
        rec.reason = Some("BELOW_MIN_PROFIT".to_string());

        let env = ExecutorEnv::builder()
            .write(&(policy, TEST_SALT, batch))
            .unwrap()
            .build()
            .unwrap();

        let result = default_executor().execute(env, GATE_ELF);
        assert!(result.is_err(), "Guest execution must fail on mutated verdict");
    }

    /// M2: Lower one ELIGIBLE record's profit below min_net_profit + gas.
    /// Expected: Guest panics; execution fails.
    #[test]
    fn test_m2_mutation_lower_profit() {
        let policy = load_test_policy();
        let mut batch = load_test_batch();

        let rec = batch.iter_mut().find(|r| r.verdict == "ELIGIBLE").unwrap();
        rec.sim_profit_raw = "0".to_string();

        let env = ExecutorEnv::builder()
            .write(&(policy, TEST_SALT, batch))
            .unwrap()
            .build()
            .unwrap();

        let result = default_executor().execute(env, GATE_ELF);
        assert!(result.is_err(), "Guest execution must fail when profit lowered below threshold");
    }

    /// M3: Prove/execute with a different policy value (unused by gate) and assert journal C != original C
    /// and host's expected-C comparison fails.
    #[test]
    fn test_m3_mutation_wrong_policy_commitment() {
        let policy = load_test_policy();
        let batch = load_test_batch();

        let original_c = compute_policy_commitment(&policy, &TEST_SALT);

        let mut mutated_policy = policy.clone();
        mutated_policy.max_attempts_per_opportunity += 1;

        let mutated_c = compute_policy_commitment(&mutated_policy, &TEST_SALT);
        assert_ne!(original_c, mutated_c, "Commitment must change with policy");

        let env = ExecutorEnv::builder()
            .write(&(mutated_policy, TEST_SALT, batch))
            .unwrap()
            .build()
            .unwrap();

        let session = default_executor()
            .execute(env, GATE_ELF)
            .expect("execution must succeed when mutating unused policy field");
        let journal: JournalOutput = session.journal.decode().unwrap();

        assert_ne!(journal.policy_commitment, original_c, "Journal C must not equal original C");

        // Replicate host expected-C verification comparison
        let verify_matches = journal.policy_commitment == original_c;
        assert!(!verify_matches, "Host expected-C comparison must fail");
    }

    /// M4 (H1): ELIGIBLE record with malformed gas_cost_wei = "abc" makes guest execution fail.
    #[test]
    fn test_m4_malformed_gas_cost_wei_fails() {
        let policy = load_test_policy();
        let mut batch = load_test_batch();

        let rec = batch.iter_mut().find(|r| r.verdict == "ELIGIBLE").unwrap();
        rec.gas_cost_wei = "abc".to_string();

        let env = ExecutorEnv::builder()
            .write(&(policy, TEST_SALT, batch))
            .unwrap()
            .build()
            .unwrap();

        let result = default_executor().execute(env, GATE_ELF);
        assert!(result.is_err(), "Guest execution must fail on malformed gas_cost_wei");
    }

    /// M5 (H1): ELIGIBLE record with gas_cost_usdc_raw = u128::MAX overflows and makes guest execution fail.
    #[test]
    fn test_m5_overflow_gas_cost_usdc_fails() {
        let policy = load_test_policy();
        let mut batch = load_test_batch();

        let rec = batch.iter_mut().find(|r| r.verdict == "ELIGIBLE").unwrap();
        rec.gas_cost_usdc_raw = u128::MAX.to_string();

        let env = ExecutorEnv::builder()
            .write(&(policy, TEST_SALT, batch))
            .unwrap()
            .build()
            .unwrap();

        let result = default_executor().execute(env, GATE_ELF);
        assert!(result.is_err(), "Guest execution must fail on gas_cost_usdc_raw overflow");
    }

    /// M6 (H2): Policy without WETH in allowed_assets makes execution fail for the real batch.
    #[test]
    fn test_m6_missing_weth_in_allowed_assets_fails() {
        let mut policy = load_test_policy();
        let batch = load_test_batch();

        policy.allowed_assets.retain(|a| a.to_lowercase() != zk_core::WETH_ADDRESS);

        let env = ExecutorEnv::builder()
            .write(&(policy, TEST_SALT, batch))
            .unwrap()
            .build()
            .unwrap();

        let result = default_executor().execute(env, GATE_ELF);
        assert!(result.is_err(), "Guest execution must fail when WETH is missing from allowed_assets");
    }

    /// O1: Drop one record and prove/execute.
    /// Expected: Execution succeeds, but journal R != published R and count is 19.
    #[test]
    fn test_o1_omission_drop_record() {
        let policy = load_test_policy();
        let batch = load_test_batch();
        let original_r = compute_batch_merkle_root(&batch);

        let mut truncated_batch = batch.clone();
        truncated_batch.pop();
        assert_eq!(truncated_batch.len(), 19);

        let truncated_r = compute_batch_merkle_root(&truncated_batch);
        assert_ne!(original_r, truncated_r, "Merkle root must change when record omitted");

        let env = ExecutorEnv::builder()
            .write(&(policy, TEST_SALT, truncated_batch.clone()))
            .unwrap()
            .build()
            .unwrap();

        let session = default_executor().execute(env, GATE_ELF).expect("executes for valid 19 records");
        let journal: JournalOutput = session.journal.decode().unwrap();

        assert_eq!(journal.total_records, 19);
        assert_eq!(journal.batch_root, truncated_r);
        assert_ne!(journal.batch_root, original_r, "Journal R must not match original published R");
    }

    /// W1: Verify with a wrong image ID.
    /// Expected: Fails.
    #[test]
    fn test_w1_wrong_image_id() {
        let input: u32 = 99;
        let env = ExecutorEnv::builder()
            .write(&input)
            .unwrap()
            .build()
            .unwrap();

        let prover = LocalProver::new("local");
        let prove_info = prover.prove(env, TRIVIAL_ELF).expect("prover succeeded");
        let receipt = prove_info.receipt;

        // Valid verify against TRIVIAL_ID succeeds
        receipt.verify(TRIVIAL_ID).expect("valid verify succeeds");

        // Wrong verify against GATE_ID must fail
        let result = receipt.verify(GATE_ID);
        assert!(result.is_err(), "Verification with wrong image ID must fail");
    }

    /// D1: Execute the same batch twice.
    /// Expected: Identical journals.
    #[test]
    fn test_d1_determinism() {
        let policy = load_test_policy();
        let batch = load_test_batch();

        let env1 = ExecutorEnv::builder()
            .write(&(policy.clone(), TEST_SALT, batch.clone()))
            .unwrap()
            .build()
            .unwrap();
        let session1 = default_executor().execute(env1, GATE_ELF).unwrap();
        let journal1: JournalOutput = session1.journal.decode().unwrap();

        let env2 = ExecutorEnv::builder()
            .write(&(policy, TEST_SALT, batch))
            .unwrap()
            .build()
            .unwrap();
        let session2 = default_executor().execute(env2, GATE_ELF).unwrap();
        let journal2: JournalOutput = session2.journal.decode().unwrap();

        assert_eq!(journal1, journal2, "Journals from two runs must be identical");
    }
}
