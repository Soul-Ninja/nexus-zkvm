use clap::{Parser, Subcommand};
use methods::{GATE_ELF, GATE_ID, TRIVIAL_ELF, TRIVIAL_ID};
use risc0_zkvm::{ExecutorEnv, LocalProver, Prover, Receipt};
use std::fs;
use std::path::{Path, PathBuf};
use zk_core::{
    compute_batch_merkle_root, compute_policy_commitment, DecisionRecord, JournalOutput,
    RiskPolicy,
};

#[derive(Parser, Debug)]
#[command(author, version, about = "Nexus-ZKVM Policy Compliance Prover & Verifier", long_about = None)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand, Debug)]
enum Commands {
    /// Prove batch compliance with policy
    Prove {
        #[arg(long, default_value = "data/batch.json")]
        batch: PathBuf,

        #[arg(long, default_value = "../apps/agent/policy/p4-sim.json")]
        policy: PathBuf,

        #[arg(long)]
        salt_file: Option<PathBuf>,

        #[arg(long, default_value = "data/receipt.bin")]
        receipt_out: PathBuf,

        #[arg(long, default_value = "data/journal.json")]
        journal_out: PathBuf,

        #[arg(long)]
        segment_po2: Option<u32>,
    },

    /// Verify receipt against image ID and commitments
    Verify {
        #[arg(long, default_value = "data/receipt.bin")]
        receipt: PathBuf,

        #[arg(long)]
        expected_image_id: Option<String>,

        #[arg(long)]
        expected_c: Option<String>,

        #[arg(long)]
        expected_r: Option<String>,
    },

    /// Run spike benchmark on trivial or gate guest (§6.1)
    Spike {
        #[arg(long, default_value = "gate")]
        guest: String,

        #[arg(long, default_value = "data/batch.json")]
        batch: PathBuf,

        #[arg(long, default_value = "../apps/agent/policy/p4-sim.json")]
        policy: PathBuf,

        #[arg(long)]
        segment_po2: Option<u32>,
    },
}

fn load_salt(override_path: Option<&Path>) -> [u8; 32] {
    let path = if let Some(p) = override_path {
        p.to_path_buf()
    } else {
        let home = std::env::var("HOME").expect("HOME not set");
        Path::new(&home).join(".nexus").join("p6.salt")
    };

    let bytes = fs::read(&path).unwrap_or_else(|e| panic!("Failed to read salt file at {:?}: {}", path, e));
    if bytes.len() != 32 {
        panic!("Salt at {:?} must be exactly 32 bytes, got {}", path, bytes.len());
    }
    let mut salt = [0u8; 32];
    salt.copy_from_slice(&bytes);
    salt
}

fn image_id_to_hex(id: [u32; 8]) -> String {
    id.iter().map(|w| format!("{:08x}", w.to_be())).collect::<Vec<_>>().join("")
}

fn main() {
    let cli = Cli::parse();

    match cli.command {
        Commands::Prove {
            batch,
            policy,
            salt_file,
            receipt_out,
            journal_out,
            segment_po2,
        } => {
            let batch_content = fs::read_to_string(&batch)
                .unwrap_or_else(|e| panic!("Failed to read batch file {:?}: {}", batch, e));
            let records: Vec<DecisionRecord> = serde_json::from_str(&batch_content)
                .unwrap_or_else(|e| panic!("Failed to parse batch JSON: {}", e));

            let policy_content = fs::read_to_string(&policy)
                .unwrap_or_else(|e| panic!("Failed to read policy file {:?}: {}", policy, e));
            let parsed_policy: RiskPolicy = serde_json::from_str(&policy_content)
                .unwrap_or_else(|e| panic!("Failed to parse policy JSON: {}", e));

            let salt = load_salt(salt_file.as_deref());

            let mut env_builder = ExecutorEnv::builder();
            env_builder.write(&(parsed_policy.clone(), salt, records.clone())).unwrap();
            if let Some(po2) = segment_po2 {
                env_builder.segment_limit_po2(po2);
            }
            let env = env_builder.build().unwrap();

            let prover = LocalProver::new("local");
            let prove_info = prover.prove(env, GATE_ELF).expect("failed to prove gate guest");
            let receipt = prove_info.receipt;

            // Verify receipt
            receipt.verify(GATE_ID).expect("receipt verification against GATE_ID failed");

            // Extract public journal
            let journal: JournalOutput = receipt.journal.decode().expect("failed to decode journal");

            // Sanity check journal against host-computed values
            let expected_c = compute_policy_commitment(&parsed_policy, &salt);
            let expected_r = compute_batch_merkle_root(&records);
            assert_eq!(journal.policy_commitment, expected_c, "Journal C mismatch");
            assert_eq!(journal.batch_root, expected_r, "Journal R mismatch");

            // Write outputs
            if let Some(parent) = receipt_out.parent() {
                fs::create_dir_all(parent).ok();
            }
            let receipt_bytes = bincode::serialize(&receipt).expect("serialize receipt");
            fs::write(&receipt_out, &receipt_bytes)
                .unwrap_or_else(|e| panic!("Failed to write receipt to {:?}: {}", receipt_out, e));

            if let Some(parent) = journal_out.parent() {
                fs::create_dir_all(parent).ok();
            }
            let image_id_hex = image_id_to_hex(GATE_ID);
            let journal_json = serde_json::json!({
                "image_id": image_id_hex,
                "policy_commitment": format!("0x{}", hex::encode(journal.policy_commitment)),
                "batch_root": format!("0x{}", hex::encode(journal.batch_root)),
                "total_records": journal.total_records,
                "eligible_count": journal.eligible_count,
                "rejected_counts": journal.rejected_counts,
                "gate_version": journal.gate_version,
                "policy_version": journal.policy_version,
            });
            fs::write(&journal_out, serde_json::to_string_pretty(&journal_json).unwrap() + "\n")
                .unwrap_or_else(|e| panic!("Failed to write journal to {:?}: {}", journal_out, e));

            println!("=== ZK Proof Generated and Verified Successfully ===");
            println!("Image ID: {}", image_id_hex);
            println!("Policy Commitment (C): 0x{}", hex::encode(journal.policy_commitment));
            println!("Batch Merkle Root (R): 0x{}", hex::encode(journal.batch_root));
            println!("Total Records: {}", journal.total_records);
            println!("ELIGIBLE Count: {}", journal.eligible_count);
            println!("REJECTED Counts: {:?}", journal.rejected_counts);
            println!("Gate Version: {}", journal.gate_version);
            println!("Policy Version: {}", journal.policy_version);
            println!("Receipt size: {} bytes", receipt_bytes.len());
            println!("Saved receipt to: {:?}", receipt_out);
            println!("Saved journal to: {:?}", journal_out);
        }

        Commands::Verify {
            receipt,
            expected_image_id,
            expected_c,
            expected_r,
        } => {
            let receipt_bytes = fs::read(&receipt)
                .unwrap_or_else(|e| panic!("Failed to read receipt file {:?}: {}", receipt, e));
            let receipt: Receipt = bincode::deserialize(&receipt_bytes)
                .unwrap_or_else(|e| panic!("Failed to deserialize receipt: {}", e));

            // Verify seal against image ID
            receipt.verify(GATE_ID).expect("receipt verification failed");

            let journal: JournalOutput = receipt.journal.decode().expect("failed to decode journal");
            let image_id_hex = image_id_to_hex(GATE_ID);

            if let Some(expected_id) = expected_image_id {
                let cleaned = expected_id.trim_start_matches("0x").to_lowercase();
                assert_eq!(image_id_hex.to_lowercase(), cleaned, "Image ID mismatch");
            }
            if let Some(c) = expected_c {
                let cleaned = c.trim_start_matches("0x").to_lowercase();
                let actual = hex::encode(journal.policy_commitment).to_lowercase();
                assert_eq!(actual, cleaned, "Policy commitment C mismatch");
            }
            if let Some(r) = expected_r {
                let cleaned = r.trim_start_matches("0x").to_lowercase();
                let actual = hex::encode(journal.batch_root).to_lowercase();
                assert_eq!(actual, cleaned, "Batch Merkle root R mismatch");
            }

            println!("=== Receipt Verification Passed ===");
            println!("Image ID: {}", image_id_hex);
            println!("Policy Commitment (C): 0x{}", hex::encode(journal.policy_commitment));
            println!("Batch Merkle Root (R): 0x{}", hex::encode(journal.batch_root));
            println!("Total Records: {}", journal.total_records);
            println!("ELIGIBLE Count: {}", journal.eligible_count);
            println!("REJECTED Counts: {:?}", journal.rejected_counts);
            println!("Gate Version: {}", journal.gate_version);
            println!("Policy Version: {}", journal.policy_version);
        }

        Commands::Spike {
            guest,
            batch,
            policy,
            segment_po2,
        } => {
            let prover = LocalProver::new("local");
            if guest == "trivial" {
                println!("Running spike for TRIVIAL guest (segment_po2: {:?})...", segment_po2);
                let input: u32 = 42;
                let mut env_builder = ExecutorEnv::builder();
                env_builder.write(&input).unwrap();
                if let Some(po2) = segment_po2 {
                    env_builder.segment_limit_po2(po2);
                }
                let env = env_builder.build().unwrap();

                let prove_info = prover.prove(env, TRIVIAL_ELF).expect("failed to prove trivial guest");
                let receipt = prove_info.receipt;
                receipt.verify(TRIVIAL_ID).expect("receipt verification failed");
                let receipt_bytes = bincode::serialize(&receipt).expect("serialize receipt");
                println!("Trivial guest proof succeeded! Receipt size: {} bytes", receipt_bytes.len());
            } else if guest == "gate" {
                println!("Running spike for GATE guest (segment_po2: {:?})...", segment_po2);
                let batch_content = fs::read_to_string(&batch)
                    .unwrap_or_else(|e| panic!("Failed to read batch file {:?}: {}", batch, e));
                let records: Vec<DecisionRecord> = serde_json::from_str(&batch_content)
                    .unwrap_or_else(|e| panic!("Failed to parse batch JSON: {}", e));

                let policy_content = fs::read_to_string(&policy)
                    .unwrap_or_else(|e| panic!("Failed to read policy file {:?}: {}", policy, e));
                let parsed_policy: RiskPolicy = serde_json::from_str(&policy_content)
                    .unwrap_or_else(|e| panic!("Failed to parse policy JSON: {}", e));

                // For spike test, create a deterministic test salt
                let test_salt = [7u8; 32];

                let mut env_builder = ExecutorEnv::builder();
                env_builder.write(&(parsed_policy.clone(), test_salt, records.clone())).unwrap();
                if let Some(po2) = segment_po2 {
                    env_builder.segment_limit_po2(po2);
                }
                let env = env_builder.build().unwrap();

                let prove_info = prover.prove(env, GATE_ELF).expect("failed to prove gate guest");
                let receipt = prove_info.receipt;
                receipt.verify(GATE_ID).expect("receipt verification failed");
                let receipt_bytes = bincode::serialize(&receipt).expect("serialize receipt");
                let journal: JournalOutput = receipt.journal.decode().expect("failed to decode journal");
                println!("Gate guest proof succeeded! Receipt size: {} bytes", receipt_bytes.len());
                println!("Journal records: {}, eligible: {}", journal.total_records, journal.eligible_count);
            } else {
                panic!("Unknown guest: {}", guest);
            }
        }
    }
}
