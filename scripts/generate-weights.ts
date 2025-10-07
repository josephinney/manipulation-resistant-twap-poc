/**
 * This script generates the pre-calculated weight lookup table for the Rust program.
 * It calculates the exponential decay weights w = 2^(-t/17) and converts them
 * to a u128 fixed-point representation with 12 decimals of precision.
 */

const RING_BUFFER_SIZE: number = 512;
const HALF_LIFE_IDX: number = 17;
const DECIMALS: bigint = BigInt("1000000000000"); // 1e12 as BigInt for precision

function generateWeights(): string {
  const weights: bigint[] = [];

  for (let t = 0; t < RING_BUFFER_SIZE; t++) {
    const exponent = -t / HALF_LIFE_IDX;
    const weightFloat = Math.pow(2, exponent);
    
    // Use BigInt for precise multiplication with the large DECIMALS value
    const weightU128 = BigInt(Math.floor(weightFloat * Number(DECIMALS)));
    weights.push(weightU128);
  }

  // Format the output for Rust
  let rustCode = "pub const WEIGHT_LOOKUP_TABLE: [u128; 512] = [\n    ";
  for (let i = 0; i < weights.length; i++) {
    rustCode += `${weights[i]}_u128, `;
    if ((i + 1) % 8 === 0) { // Add a newline every 8 items for readability
      rustCode += "\n    ";
    }
  }
  
  // Clean up the trailing comma and space
  rustCode = rustCode.trim().slice(0, -1);
  rustCode += "\n];";

  return rustCode;
}

// Run the generator and print the output
const rustArray = generateWeights();
console.log(rustArray);