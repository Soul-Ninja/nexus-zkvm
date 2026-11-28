use risc0_zkvm::guest::env;
use zk_core::{compute_journal, verify_record_compliance, DecisionRecord, JournalOutput, RiskPolicy};

fn main() {
    // Read private inputs
    let (policy, salt, records): (RiskPolicy, [u8; 32], Vec<DecisionRecord>) = env::read();

    // Verify every record compliance with policy
    for record in &records {
        if let Err(err) = verify_record_compliance(record, &policy) {
            panic!("Compliance check failed: {}", err);
        }
    }

    // Compute public journal
    let journal: JournalOutput = compute_journal(&records, &policy, &salt);

    // Commit journal to public output
    env::commit(&journal);
}
