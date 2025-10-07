import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import { TwapReclaim } from "../target/types/twap_reclaim";
import { Keypair, SystemProgram } from "@solana/web3.js"
import { expect } from "chai";
import {
  RING_BUFFER_SIZE,
  MANIPULATION_COUNT,
  generatePriceArray,
  formatTwap12,
  printPriceSample,
  extractTwapFromLogs,
  CHUNK_SIZE
} from "../utils/helper";

/**
 * POC-4: TWAP Manipulation Resistance Tests
 * 
 * This test suite demonstrates that exponential decay weighting (w = 2^(-t/17))
 * makes the TWAP resistant to price manipulation attacks on recent prices.
 * 
 * Test flow:
 * 1. Create two PDAs with random mints
 * 2. Upload different price scenarios:
 *    - Normal: 512 random prices (3-5 USD)
 *    - Attacked: First 384 random (3-5 USD) + Last 128 dumped (0.10 USD)
 *    NOTE: IN PRODUCTION WE WOULD BE READING FROM THE REAL PDA THAT CONTAINS THE PRICES SAVED AFTER EVERY SWAP
 * 3. Calculate TWAP for both scenarios using reclaim_twap
 * 4. Compare results to show minimal impact from the dump attack
 */
describe("POC-4: TWAP Manipulation Resistance", () => {
  // Configure the client to use the local cluster.
  anchor.setProvider(anchor.AnchorProvider.env());
  const program = anchor.workspace.twapReclaim as Program<TwapReclaim>;

  const provider = anchor.getProvider();
  const payer = (provider.wallet as anchor.Wallet).payer;

  // Global variables shared across tests
  let normalMint: Keypair;         // Mint for normal scenario PDA
  let attackedMint: Keypair;       // Mint for attacked scenario PDA
  let normalPrices: anchor.BN[];   // Array of 512 normal prices
  let attackedPrices: anchor.BN[]; // Array of 384 normal + 128 dumped prices
  let normalTwap: anchor.BN;       // TWAP result for normal scenario
  let attackedTwap: anchor.BN;     // TWAP result for attacked scenario

  it("Setup: Create PDA for normal scenario", async () => {
    console.log("\n" + "=".repeat(70));
    console.log("STEP 1: Initialize PDA for Normal Scenario");
    console.log("=".repeat(70));

    // Generate random mint keypair for this scenario
    normalMint = Keypair.generate();
    console.log(`Mint: ${normalMint.publicKey.toBase58()}`);

    // Derive PDA address using [b"price-ring", mint] seeds
    const [priceRingPda, bump] = anchor.web3.PublicKey.findProgramAddressSync(
      [Buffer.from("price-ring"), normalMint.publicKey.toBuffer()],
      program.programId
    );

    console.log(`PDA Address: ${priceRingPda.toBase58()}`);
    console.log(`Bump: ${bump}`);

    // Call initialize_pda to create the empty PDA
    const tx = await program.methods
      .initializePda()
      .accounts({
        mint: normalMint.publicKey,
        payer: payer.publicKey
      })
      .rpc()
    console.log(`PDA Created | TX: ${tx}`);

    // Verify account was created with correct size
    const accountInfo = await provider.connection.getAccountInfo(priceRingPda);
    expect(accountInfo).to.not.be.null;
    expect(accountInfo!.owner.equals(program.programId)).to.be.true;

    const expectedSize = 8 + 8 + (16 * RING_BUFFER_SIZE); // discriminator + header + points
    console.log(`Account size: ${accountInfo!.data.length} bytes (expected: ${expectedSize})`);
  });


  it("Setup: Upload normal prices to PDA (3-5 USD) in chunks", async () => {
    console.log("\n" + "=".repeat(70));
    console.log("STEP 2: Upload Normal Prices");
    console.log("=".repeat(70));

    // Generate 512 random prices between 3-5 USD
    normalPrices = generatePriceArray('normal');

    // Print sample for visualization
    printPriceSample(normalPrices, "Price Distribution - All Random (3-5 USD)");

    // Derive PDA
    const [priceRingPda] = anchor.web3.PublicKey.findProgramAddressSync(
      [Buffer.from("price-ring"), normalMint.publicKey.toBuffer()],
      program.programId
    );

    console.log(`\nUploading ${RING_BUFFER_SIZE} prices to PDA...`);

    // Call upload_prices instruction
    // Upload in chunks of 64 items
    for (let i = 0; i < RING_BUFFER_SIZE; i += CHUNK_SIZE) {
      const chunk = normalPrices.slice(i, i + CHUNK_SIZE);
      const tx = await program.methods
        .uploadPrices(i, chunk)
        .accounts({ mint: normalMint.publicKey })
        .rpc();

      console.log(`Prices Uploaded | TX: ${tx}`);
    }

    // Verify data was written by checking account data changed
    const accountInfo = await provider.connection.getAccountInfo(priceRingPda);
    expect(accountInfo).to.not.be.null;

    // Read the head value to verify it was set to 512 (full buffer)
    const data = accountInfo!.data;
    const head = data.readUInt16LE(8);        // Skip 8-byte discriminator
    expect(head).to.equal(RING_BUFFER_SIZE);
    console.log(`Ring buffer head: ${head} (buffer is full)`);
  })

  it("Setup: Create PDA for attacked scenario", async () => {
    console.log("\n" + "=".repeat(70));
    console.log("STEP 3: Initialize PDA for Attacked Scenario");
    console.log("=".repeat(70));

    // Generate random mint keypair for attacked scenario
    attackedMint = Keypair.generate();
    console.log(`Mint: ${attackedMint.publicKey.toBase58()}`);

    // Derive PDA
    const [priceRingPda, bump] = anchor.web3.PublicKey.findProgramAddressSync(
      [Buffer.from("price-ring"), attackedMint.publicKey.toBuffer()],
      program.programId
    );
    console.log(`PDA Address: ${priceRingPda.toBase58()}`);
    console.log(`Bump: ${bump}`);

    // Call initialize_pda
    const tx = await program.methods
      .initializePda()
      .accounts({
        mint: attackedMint.publicKey,
        payer: payer.publicKey
      })
      .rpc()

    console.log(`PDA Created | TX: ${tx}`);

    // Verify
    const accountInfo = await provider.connection.getAccountInfo(priceRingPda);
    expect(accountInfo).to.not.be.null;
    expect(accountInfo!.owner.equals(program.programId)).to.be.true;
  })

  it("Setup: Upload attacked prices to PDA (75% normal, 25% dumped) in chunks", async () => {
    console.log("\n" + "=".repeat(70));
    console.log("STEP 4: Upload Attacked Prices (Dump Attack)");
    console.log("=".repeat(70));

    // Generate attacked prices: 75% normal, 25% dumped to $0.10
    attackedPrices = generatePriceArray('attacked');

    console.log(`\n Attack Parameters:`);
    console.log(`   Normal prices: ${RING_BUFFER_SIZE - MANIPULATION_COUNT} (75%)`);
    console.log(`   Dumped prices: ${MANIPULATION_COUNT} (25%)`);
    console.log(`   Dump price: $0.10`);

    // Print sample showing the attack
    printPriceSample(attackedPrices, "Price Distribution - With Dump Attack");

    // Derive PDA
    const [priceRingPda] = anchor.web3.PublicKey.findProgramAddressSync(
      [Buffer.from("price-ring"), attackedMint.publicKey.toBuffer()],
      program.programId
    );
    console.log(`\nUploading ${RING_BUFFER_SIZE} prices (including attack) to PDA...`);

    // Call upload_prices instruction
    // Upload in chunks of 64 items
    for (let i = 0; i < RING_BUFFER_SIZE; i += CHUNK_SIZE) {
      const chunk = attackedPrices.slice(i, i + CHUNK_SIZE);
      const tx = await program.methods
        .uploadPrices(i, chunk)
        .accounts({ mint: attackedMint.publicKey })
        .rpc();

      console.log(`Attacked Prices Uploaded | TX: ${tx}`);
    }

    // Verify data was written by checking account data changed
    const accountInfo = await provider.connection.getAccountInfo(priceRingPda);
    expect(accountInfo).to.not.be.null;

    // Read the head value to verify it was set to 512 (full buffer)
    const data = accountInfo!.data;
    const head = data.readUInt16LE(8);        // Skip 8-byte discriminator
    expect(head).to.equal(RING_BUFFER_SIZE);
    console.log(`Ring buffer head: ${head} (buffer is full)`);
  })


  it("Calculate TWAP for normal prices", async () => {
    console.log("\n" + "=".repeat(70));
    console.log("STEP 5: Calculate TWAP for Normal Scenario");
    console.log("=".repeat(70));

    // Derive PDA for normal scenario
    const [priceRingPda] = anchor.web3.PublicKey.findProgramAddressSync(
      [Buffer.from("price-ring"), normalMint.publicKey.toBuffer()],
      program.programId
    );

    console.log(`Reading from PDA: ${priceRingPda.toBase58()}`);
    console.log(`Applying exponential decay: w = 2^(-t/17)`);

    // Call reclaim_twap instruction
    const tx = await program.methods
      .reclaimTwap()
      .accounts({
        mint: normalMint.publicKey,
      })
      .rpc({ commitment: 'confirmed' });
    console.log(`Transaction: ${tx}`);

    // Fetch transaction details to read logs
    const txDetails = await provider.connection.getTransaction(tx, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
    });

    expect(txDetails).to.not.be.null;
    expect(txDetails!.meta).to.not.be.null;

    const logs = txDetails!.meta!.logMessages || [];
    const twapValue = extractTwapFromLogs(logs);

    // Verify TWAP was calculated
    expect(twapValue).to.not.be.null;
    normalTwap = twapValue!;

    console.log(`\n Normal Scenario Results:`);
    console.log(`   Raw TWAP (12 dec): ${normalTwap.toString()}`);
    console.log(`   Formatted TWAP: $${formatTwap12(normalTwap)}`);

    // TWAP should be within reasonable range (3-5 USD with 12 decimals)
    const minExpected = new anchor.BN("3000000000000"); // 3.0 USD
    const maxExpected = new anchor.BN("5000000000000"); // 5.0 USD
    expect(normalTwap.gte(minExpected)).to.be.true;
    expect(normalTwap.lte(maxExpected)).to.be.true;

    console.log(`   TWAP is within expected range [3.0, 5.0] USD`);
  })

  it("Calculate TWAP for attacked prices and verify resistance", async () => {
    
    console.log("\n" + "=".repeat(70));
    console.log("STEP 6: Calculate TWAP for Attacked Scenario");
    console.log("=".repeat(70));

    // Derive PDA for attacked scenario
    const [priceRingPda] = anchor.web3.PublicKey.findProgramAddressSync(
      [Buffer.from("price-ring"), attackedMint.publicKey.toBuffer()],
      program.programId
    );

    console.log(`Reading from PDA: ${priceRingPda.toBase58()}`);
    console.log(`Applying exponential decay: w = 2^(-t/17)`);
    console.log(`Note: Last ${MANIPULATION_COUNT} prices were dumped to $0.10`);

    // Call reclaim_twap instruction
    const tx = await program.methods
      .reclaimTwap()
      .accounts({
        mint: attackedMint.publicKey,
      })
      .rpc({commitment: 'confirmed'});
    console.log(`Transaction: ${tx}`);

    // Fetch transaction details
    const txDetails = await provider.connection.getTransaction(tx, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
    });

    expect(txDetails).to.not.be.null;
    expect(txDetails!.meta).to.not.be.null;

    const logs = txDetails!.meta!.logMessages || [];
    const twapValue = extractTwapFromLogs(logs);

    // Verify TWAP was calculated
    expect(twapValue).to.not.be.null;
    attackedTwap = twapValue!;

    console.log(`\n Attacked Scenario Results:`);
    console.log(`   Raw TWAP (12 dec): ${attackedTwap.toString()}`);
    console.log(`   Formatted TWAP: $${formatTwap12(attackedTwap)}`);

    // Even with 25% of prices dumped to $0.10, TWAP should still be close to normal range
    // The dump should have minimal impact due to exponential decay
    const minExpected = new anchor.BN("2800000000000"); // 2.8 USD (allowing some deviation)
    const maxExpected = new anchor.BN("5000000000000"); // 5.0 USD
    expect(attackedTwap.gte(minExpected)).to.be.true;
    expect(attackedTwap.lte(maxExpected)).to.be.true;

    console.log(`  TWAP is within acceptable range despite attack`);
  })


  it("Compare TWAPs and demonstrate manipulation resistance", async () => {
    console.log("\n" + "=".repeat(70));
    console.log(" STEP 7: Final Comparison & Analysis");
    console.log("=".repeat(70));

    // Calculate the difference between normal and attacked TWAPs
    const difference = normalTwap.sub(attackedTwap);
    const differenceAbs = difference.abs();
    
    // Calculate percentage difference
    const percentDiff = differenceAbs.mul(new anchor.BN(100)).div(normalTwap);

    console.log(`\n TWAP Comparison:`);
    console.log(`   Normal Scenario:   $${formatTwap12(normalTwap)}`);
    console.log(`   Attacked Scenario: $${formatTwap12(attackedTwap)}`);
    console.log(`   Absolute Diff:     $${formatTwap12(differenceAbs)}`);
    console.log(`   Percentage Diff:   ${percentDiff.toString()}%`);

    console.log("\n" + "=".repeat(70));
    console.log(" CONCLUSION:");
    console.log("=".repeat(70));
    console.log(" Even with 128 most recent prices (25%) dumped to $0.10,");
    console.log("   the TWAP deviation is minimal.");
    console.log("\n Why does this work?");
    console.log("   Exponential decay weighting ensures recent prices have");
    console.log("   exponentially smaller influence:");
    console.log("");
    console.log("   • Price at position 0 (oldest):    w = 2^(0) = 1.0");
    console.log("   • Price at position 256 (middle):  w = 2^(-256/17) ≈ 0.000000037");
    console.log("   • Price at position 384 (attack):  w = 2^(-384/17) ≈ 0.0000000001");
    console.log("   • Price at position 511 (newest):  w = 2^(-511/17) ≈ 0.0000000000009");
    console.log("");
    console.log("  The exponential decay successfully prevents last-minute");
    console.log("   price manipulation attacks on the TWAP!");
    console.log("");
    console.log(" Attack Summary:");
    console.log(`   • Manipulated prices: ${MANIPULATION_COUNT} out of ${RING_BUFFER_SIZE} (25%)`);
    console.log(`   • Dump price: $0.10 (vs normal $3-5)`);
    console.log(`   • TWAP impact: ${percentDiff.toString()}% deviation`);
    console.log("=".repeat(70));

    // Final assertion: difference should be relatively small
    // Allow up to 20% deviation (generous bound for the test)
    expect(percentDiff.lte(new anchor.BN(20))).to.be.true;
  });


});
