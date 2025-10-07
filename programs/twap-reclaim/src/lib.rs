#![allow(unexpected_cfgs)]
#![allow(deprecated)]

use anchor_lang::prelude::*;
use bytemuck::{Pod, Zeroable};
pub mod constants;
use crate::constants::*;

declare_id!("59c47KEbfRe4t4DUVVRUd5qe3ZMgom4VFQHgL6cvY6xK");

#[program]
pub mod twap_reclaim {
    use super::*;

    // Creates the PDA that will hold the price ring.
    pub fn initialize_pda(_ctx: Context<InitializePda>) -> Result<()> {
        Ok(())
    }

    // Writes a chunk of prices into the ring buffer.
    // Call this several times (offset = 0, 64, 128, ...) until the ring is full.  
    // This avoids the 1 232 B transaction limit.
    // Prices are stored in `PricePoint` format with fake sequential slots.
    pub fn upload_prices(
        ctx: Context<UploadPrices>, 
        offset: u16,        // where to start writing inside the ring
        chunk: Vec<u64>     // prices to write (≤ CHUNK_SIZE)
    ) -> Result<()> {
        // Ensure we never exceed the hard-coded chunk size (64 items).
        require!(
            chunk.len() <= CHUNK_SIZE, 
            ErrorCode::ChunkTooBig
        );
        // Ensure the chunk does not overflow the 512-slot ring.
        require!(
            (offset as usize) + chunk.len() <= RING_BUFFER_SIZE,
            ErrorCode::OffsetOutOfRange
        );

        // 1. Skip discriminator and cast to PriceRing.
        let data = &mut ctx.accounts.price_ring.try_borrow_mut_data()?;
        let ring_bytes = &mut data[8..8 + std::mem::size_of::<PriceRing>()];
        let ring: &mut PriceRing = bytemuck::from_bytes_mut(ring_bytes);

        let curr_slot = Clock::get()?.slot;

         // Write the chunk.
        for (i, &p) in chunk.iter().enumerate() {
            let idx = offset as usize + i;
            ring.points[idx] = PricePoint {
                slot: curr_slot.saturating_add(idx as u64),
                price: p,
            };
        }

        // Mark ring as full only when the last chunk lands.
        if (offset as usize) + chunk.len() == RING_BUFFER_SIZE {
            ring.head = RING_BUFFER_SIZE as u16;
        }
        Ok(())

    }

    // Computes the exponentially-decayed TWAP over the 512 stored prices and logs it with 12-decimal precision.
    pub fn reclaim_twap(ctx: Context<ReclaimTwap>) -> Result<()> {
        // 1. Deserialize the RingBuffer that contains the spot prices saved after every swap in Issue 3
        let data = &ctx.accounts.price_ring.try_borrow_data()?;
        let ring_bytes = &data[8..8 + std::mem::size_of::<PriceRing>()];
        let ring: &PriceRing = bytemuck::from_bytes(ring_bytes);

        let mut weighted_sum = 0_u128;
        let mut weight_sum   = 0_u128;

        // 2. Calculate start position (oldest entry in chronological order)
        let start = (ring.head as usize + 1) % RING_BUFFER_SIZE;

        // 3. Walk from oldest to newest
        for i in 0..RING_BUFFER_SIZE {
            let idx = (start + i) % RING_BUFFER_SIZE;
            let entry: PricePoint = ring.points[idx];

            // Skip empty entries (slot == 0 means not written yet)
            if entry.slot == 0 {
                continue;
            }

            
            // Old approach (consumed 200000 CUs)
            // let t = i as f64;
            // let exponent = -t / HALF_LIFE_IDX as f64;
            // let weight_f64 = 2_f64.powf(exponent);
            // let weight = (weight_f64 * DECIMALS as f64) as u128;
            //

            // --- OPTIMIZATION: Fetch pre-calculated weight from the lookup table ---
            // Instead of calculating `w = 2^(-t/17)` on-chain, which is very expensive due to
            // floating-point exponentiation (powf), we look up the result from a constant array.
            // The loop index `i` represents the age 't' of the price point (from 0=oldest to 511=newest),
            // mapping directly to the index in our pre-calculated `WEIGHT_LOOKUP_TABLE`.
            // This is extremely efficient in terms of compute units.
            let weight = WEIGHT_LOOKUP_TABLE[i];

            // Accumulate weighted price and total weight
            let price_u128 = entry.price as u128;
            weighted_sum += price_u128 * weight;
            weight_sum += weight;
        }

        // 4. Calculate final TWAP with 12 decimals of precision
        let twap_12dec = if weight_sum == 0 {
            0
        } else {
            // We multiply by 1e6 to take the 6 decimals of price to 12
            ((weighted_sum * 1_000_000) / weight_sum) as u64
        };

        msg!("POC-4 TWAP (12 dec) = {}", twap_12dec);
        Ok(())
    }
}


#[derive(Accounts)]
pub struct InitializePda<'info> {
    /// Mint used to derive the PDA seeds.
    /// CHECK: only used for seeds
    pub mint: UncheckedAccount<'info>,
    
    /// CHECK: PDA that will hold the ring buffer.
    #[account(
        init,
        payer = payer,
        space = 8 + std::mem::size_of::<PriceRing>(),
        seeds = [b"price-ring", mint.key().as_ref()],
        bump
    )]
    pub price_ring: AccountInfo<'info>,
    
    #[account(mut)]
    pub payer: Signer<'info>,
    
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct UploadPrices<'info> {
    /// The ring buffer to be filled.
    /// CHECK: PDA that will hold the ring buffer.
    #[account(
        mut,
        seeds = [b"price-ring", mint.key().as_ref()],
        bump
    )]
    pub price_ring: AccountInfo<'info>,
    
    /// Mint used to derive the PDA seeds.
    /// CHECK: only used for seeds
    pub mint: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct ReclaimTwap<'info> {
    /// The mint that was used in POC-3 to derive the ring.
    /// CHECK: only used for seeds
    pub mint: UncheckedAccount<'info>,

    /// The ring account created by POC-3 program.
    /// We are not the owner – we just read it.
    /// CHECK: manual deserialization
    #[account(
        seeds = [b"price-ring", mint.key().as_ref()],
        bump, 
    )]
    pub price_ring: UncheckedAccount<'info>,
}


#[derive(Copy, Clone, Debug, Zeroable, Pod)]
#[repr(C)]
pub struct PricePoint {
    pub slot: u64,
    pub price: u64, // 6 decimals
}


#[derive(Copy, Clone, Debug, Zeroable, Pod)]
#[repr(C)]
pub struct PriceRing {
    pub head: u16,
    pub bump: u8,
    pub _pad: [u8; 5],
    pub points: [PricePoint; RING_BUFFER_SIZE],
}


// Constants
const RING_BUFFER_SIZE: usize = 512;
const _HALF_LIFE_IDX: usize = 17;                // 3.33 % of 512 => Same ratio as 24/720 which i used in my pdf file
const _DECIMALS: u128 = 1_000_000_000_000;       // 1e12 => 12 decimals of precision (because minimum weight will be w=0.0000000008583 when t=511 for the freshest price)
const CHUNK_SIZE: usize = 64;                   // max items per chunk (64 × 8 B = 512 B)

// Errors
#[error_code]
pub enum ErrorCode {
    #[msg("Expected exactly 512 prices")]
    WrongLength,
    #[msg("Chunk larger than allowed")]
    ChunkTooBig,
    #[msg("Offset + chunk exceeds ring size")]
    OffsetOutOfRange,
}