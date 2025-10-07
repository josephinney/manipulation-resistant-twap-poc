# Manipulation-Resistant TWAP Oracle on Solana (POC-4)

This repository contains a Solana program, built with the Anchor framework, that implements a Time-Weighted Average Price (TWAP) oracle designed to be highly resistant to recent price manipulation attacks.

The core of this Proof-of-Concept (POC) is to demonstrate how an exponential decay weighting algorithm can secure a TWAP calculation against malicious actors attempting to skew the price by executing a few large trades just before the TWAP is read.

The project includes a comprehensive test suite that simulates both a normal market scenario and a "dump attack" scenario on-chain to validate the effectiveness of the mechanism.

## Key Concepts & Optimizations

This program implements several key strategies crucial for efficient and secure Solana development:

#### 1. Exponential Decay for Manipulation Resistance
The TWAP is calculated using a weighted average where weights decay exponentially based on the age of the price. The formula `w = 2^(-t/17)` is applied, where `t` is the age of a price point (0 for the oldest, 511 for the newest). This ensures that the most recent (and most easily manipulated) prices have an exponentially smaller impact on the final TWAP, securing the oracle against flash attacks.

#### 2. CU Optimization: The Lookup Table
Solana instructions have a strict compute unit (CU) limit. Floating-point operations, especially exponentiation (`powf`), are extremely expensive. Calculating the exponential decay weight 512 times within a loop would exceed the CU budget and cause the transaction to fail.

To solve this, the 512 weights were pre-calculated off-chain and stored in a constant `WEIGHT_LOOKUP_TABLE` directly in the program. The on-chain calculation is thus reduced from a costly `powf` operation to a near-instantaneous array lookup, making the instruction highly efficient.

#### 3. Transaction Size Limit: Chunked Uploads
Solana transactions have a size limit of 1232 bytes. Uploading 512 price points at once would far exceed this limit. To work around this, the `upload_prices` instruction is designed to accept data in "chunks" (e.g., 64 prices at a time). The test script calls this instruction multiple times with an offset to fill the entire 512-slot price buffer on-chain.

## Program Structure

-   `/programs/twap-reclaim`: The Anchor program containing the on-chain logic.
-   `/tests`: The test suite that validates the program's functionality and security.
-   `/scripts`: Contains helper scripts, such as the `generate-weights.ts` script used to create the lookup table.
- `/utils`: Contains the helpers functions used in the tests

---

## Program Instructions

The on-chain program exposes three instructions:

### `initialize_pda`
-   **Description**: Creates a new Program Derived Address (PDA) account to store the price data. This account acts as a ring buffer for 512 price points. In our tests, we call this twice to create two independent accounts that simulate different on-chain states.
-   **Context**: `InitializePda`

### `upload_prices`
-   **Description**: Writes a "chunk" of prices into the ring buffer PDA. This instruction is designed to be called multiple times to build up the full price history without violating the transaction size limit.
-   **Parameters**:
    -   `offset`: The starting index in the 512-slot buffer to begin writing the chunk.
    -   `chunk`: A `Vec<u64>` of prices to write.
-   **Context**: `UploadPrices`

### `reclaim_twap`
-   **Description**: This is the core instruction. It reads the 512 prices from the specified ring buffer PDA, applies the pre-calculated exponential decay weights to each price, and calculates the final TWAP. The result is then printed to the program logs.
-   **Context**: `ReclaimTwap`

---

## Test Suite Explained

The test suite in `tests/twap-reclaim.ts` is designed to rigorously prove the effectiveness of the exponential decay mechanism. It does this by creating and funding two separate PDAs on-chain to simulate two parallel universes: one normal and one under attack.

#### Test: `Setup: Create PDA for normal scenario`
-   **Purpose**: Initializes the first PDA. This account will represent the "normal" state of the market, containing only randomly generated prices within a stable range ($3-5).

#### Test: `Setup: Upload normal prices to PDA`
-   **Purpose**: Populates the "normal" PDA with 512 stable prices using the chunking strategy.

#### Test: `Setup: Create PDA for attacked scenario`
-   **Purpose**: Initializes the second PDA. This account will simulate a market that has been manipulated.

#### Test: `Setup: Upload attacked prices to PDA`
-   **Purpose**: Populates the "attacked" PDA. The first 384 prices (75%) are stable, but the last 128 prices (25%)—the most recent ones—are maliciously "dumped" to a value of $0.10.

#### Test: `Calculate TWAP for normal prices`
-   **Purpose**: Calls the `reclaim_twap` instruction on the "normal" PDA. It fetches the transaction, parses the logs to extract the calculated TWAP, and verifies that it falls within the expected stable range.

#### Test: `Calculate TWAP for attacked prices and verify resistance`
-   **Purpose**: Calls `reclaim_twap` on the "attacked" PDA. It extracts the resulting TWAP and asserts that, despite 25% of the most recent prices being near-zero, the final TWAP has not deviated significantly from the normal range.

#### Test: `Compare TWAPs and demonstrate manipulation resistance`
-   **Purpose**: The final analysis. This test compares the TWAP from the normal scenario to the TWAP from the attacked scenario. It calculates the absolute and percentage difference, demonstrating with concrete on-chain data that the manipulation attempt had a minimal impact (e.g., <5% deviation). The test output explicitly concludes that the exponential decay weighting successfully protected the oracle.