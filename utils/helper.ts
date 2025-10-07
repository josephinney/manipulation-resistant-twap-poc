// utils/helper.ts
import * as anchor from "@coral-xyz/anchor";

// Constants matching the Rust program
export const RING_BUFFER_SIZE = 512;
export const HALF_LIFE_IDX = 17;
export const MANIPULATION_PERCENTAGE = 0.25; // Last 25% of prices will be dumped
export const MANIPULATION_COUNT = Math.floor(RING_BUFFER_SIZE * MANIPULATION_PERCENTAGE); // 128 prices
const MAX_U64 = new anchor.BN("18446744073709551615"); // 2^64 - 1
export const CHUNK_SIZE = 64; // max items per chunk (64 × 8 B = 512 B) - avoids Solana tx size limit


/**
 * Generates a random price between min and max with 6 decimals precision
 * @param min Minimum price in USD (e.g., 3.0)
 * @param max Maximum price in USD (e.g., 5.0)
 * @returns BN with 6 decimals (e.g., 3.5 USD = 3_500_000)
 */
export function generateRandomPrice(min: number, max: number): anchor.BN {
  const price = Math.random() * (max - min) + min;
  const raw = Math.floor(price * 1_000_000); // 6 dec
  const bn = new anchor.BN(raw);
  // Asegura que entre en u64
  return bn.gt(MAX_U64) ? MAX_U64 : bn;
}

/**
 * Creates a PricePoint buffer (slot + price)
 * @param slot The Solana slot number
 * @param price The price as BN (6 decimals)
 * @returns 16-byte buffer containing the PricePoint struct
 */
export function createPricePoint(slot: number, price: anchor.BN): Buffer {
  const buffer = Buffer.alloc(16);
  buffer.writeBigUInt64LE(BigInt(slot), 0);        // u64 slot at offset 0
  buffer.writeBigUInt64LE(BigInt(price.toString()), 8); // u64 price at offset 8
  return buffer;
}

/**
 * Builds the complete PriceRing buffer matching the Rust struct layout
 * Struct layout:
 * - head: u16 (2 bytes)
 * - bump: u8 (1 byte)
 * - _pad: [u8; 5] (5 bytes)
 * - points: [PricePoint; 512] (8192 bytes)
 * Total: 8200 bytes
 * 
 * @param prices Array of 512 prices
 * @param head Current head position (where next write would occur)
 * @param bump PDA bump seed
 * @returns Complete buffer ready to be written to the PDA
 */
export function buildPriceRingBuffer(
  prices: anchor.BN[],
  head: number,
  bump: number
): Buffer {
  const headerSize = 8; // head (2) + bump (1) + _pad (5)
  const pointSize = 16; // PricePoint: slot (8) + price (8)
  const totalSize = headerSize + (RING_BUFFER_SIZE * pointSize);
  
  const buffer = Buffer.alloc(totalSize);
  
  // Write header
  buffer.writeUInt16LE(head, 0);  // head at offset 0
  buffer.writeUInt8(bump, 2);     // bump at offset 2
  // _pad[5] is already zeros (Buffer.alloc initializes to 0)
  
  // Write price points starting at offset 8
  let offset = headerSize;
  for (let i = 0; i < RING_BUFFER_SIZE; i++) {
    const slot = 1000 + i; // Simulate sequential slots (starting from slot 1000)
    const price = prices[i] || new anchor.BN(0);
    
    const point = createPricePoint(slot, price);
    point.copy(buffer, offset);
    offset += pointSize;
  }
  
  return buffer;
}

/**
 * Formats a TWAP value with 12 decimals for human-readable display
 * @param twap TWAP value as BN (12 decimals)
 * @returns Formatted string like "3.450000123456"
 */
export function formatTwap12(twap: anchor.BN): string {
  const twapStr = twap.toString().padStart(13, '0');
  const integer = twapStr.slice(0, -12) || '0';
  const decimal = twapStr.slice(-12);
  return `${integer}.${decimal}`;
}

/**
 * Formats a price with 6 decimals for human-readable display
 * @param price Price value as BN (6 decimals)
 * @returns Formatted string like "3.450000"
 */
export function formatPrice6(price: anchor.BN): string {
  const priceNum = price.toNumber() / 1_000_000;
  return priceNum.toFixed(6);
}

/**
 * Generates an array of prices for testing scenarios
 * @param scenario 'normal' or 'attacked'
 * @returns Array of 512 prices
 */
export function generatePriceArray(scenario: 'normal' | 'attacked'): anchor.BN[] {
  const prices: anchor.BN[] = [];
  
  if (scenario === 'normal') {
    // All prices random between 3-5 USD
    for (let i = 0; i < RING_BUFFER_SIZE; i++) {
      prices.push(generateRandomPrice(3.0, 5.0));
    }
  } else {
    // First 75% normal, last 25% dumped to 0.10 USD
    const normalCount = RING_BUFFER_SIZE - MANIPULATION_COUNT;
    const dumpPrice = new anchor.BN(100_000); // 0.10 USD with 6 decimals
    
    for (let i = 0; i < RING_BUFFER_SIZE; i++) {
      if (i < normalCount) {
        prices.push(generateRandomPrice(3.0, 5.0));
      } else {
        prices.push(dumpPrice);
      }
    }
  }
  
  return prices;
}

/**
 * Prints a sample of prices for debugging/logging
 * @param prices Array of prices
 * @param label Description label
 * @param showFirst Number of first prices to show
 * @param showLast Number of last prices to show
 */
export function printPriceSample(
  prices: anchor.BN[],
  label: string,
  showFirst: number = 5,
  showLast: number = 5
): void {
  console.log(`\n${label}`);
  console.log(`First ${showFirst} prices (oldest, highest weight):`);
  
  for (let i = 0; i < showFirst; i++) {
    console.log(`  Price ${i}: $${formatPrice6(prices[i])}`);
  }
  
  console.log(`\nLast ${showLast} prices (newest, lowest weight):`);
  for (let i = RING_BUFFER_SIZE - showLast; i < RING_BUFFER_SIZE; i++) {
    const isDumped = prices[i].toNumber() === 100_000;
    const marker = isDumped ? ' ⚠️  DUMPED' : '';
    console.log(`  Price ${i}: $${formatPrice6(prices[i])}${marker}`);
  }
}

/**
 * Extracts TWAP value from transaction logs
 * @param logs Array of log messages from transaction
 * @returns TWAP value as BN or null if not found
 */
export function extractTwapFromLogs(logs: string[]): anchor.BN | null {
  // El prefijo EXACTO y COMPLETO que esperamos. Cero ambigüedad.
  const twapLogPrefix = "Program log: POC-4 TWAP (12 dec) = ";

  // 1. Busca una línea que COMIENCE EXACTAMENTE con nuestro prefijo.
  const twapLog = logs.find(log => log.startsWith(twapLogPrefix));

  if (!twapLog) {
    return null;
  }

  // 2. Si la encuentra, el resto de la cadena ES el número. No hay que adivinar.
  const valueStr = twapLog.substring(twapLogPrefix.length);
  return new anchor.BN(valueStr);
}