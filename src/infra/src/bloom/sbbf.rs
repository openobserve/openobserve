// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

//! Split-Block Bloom Filter (SBBF) — minimal in-house implementation.
//!
//! The Parquet bloom-filter crate ships an `Sbbf` type whose only public
//! check path requires materializing the full bitset in memory. For a
//! single-point check that the spec only needs **32 bytes** for, that
//! pulls in megabytes of bitmap per query. We therefore re-implement the
//! spec — it's small and stable — so a point check runs over **just one
//! 32-byte block** ([`check_block`]) without ever loading the rest of the
//! bitmap. (In the transposed `.bf` layout the reader range-reads one row
//! of blocks per group and then runs this 32-byte check per file.)
//!
//! Self-consistent: writer and reader use the same `SALT` constants,
//! the same `gxhash64(seed=0)` from `config::utils::hash`, the same
//! fastmap block-index function. The on-disk body is just
//! `num_blocks × 32` raw little-endian bytes — no thrift header, no
//! framing.
//!
//! **Hash choice note**: we deviate from the Parquet spec on hash
//! function (Parquet specifies XxHash64). We don't interop with any
//! external SBBF reader — only our own writer/reader pair — so the only
//! requirement is that the same hash runs on both sides of the binary,
//! which `gxhash` satisfies. We reuse the codebase's existing
//! `config::utils::hash` rather than pulling in a separate xxhash crate.
//!
//! Reference: Apache Parquet bloom-filter spec (block layout only)
//! <https://github.com/apache/parquet-format/blob/master/BloomFilter.md>.

/// One SBBF block is 8 × u32 words = 32 bytes.
pub const BLOCK_BYTES: usize = 32;

/// Eight magic 32-bit primes from the Parquet bloom-filter spec. Each one
/// drives a separate "which bit within the block to set" calculation, so
/// every value sets 8 bits per block.
pub const SALT: [u32; 8] = [
    0x47b6137b, 0x44974d91, 0x8824ad5b, 0xa2b7289d, 0x705495c7, 0x2df1424b, 0x9efc4947, 0x5c6bfb31,
];

/// Builder-side SBBF owning the bitset (`insert` + `check`); readers use [`check_block`].
#[derive(Debug, Clone)]
pub struct Sbbf {
    blocks: Vec<[u32; 8]>,
}

impl Sbbf {
    /// Allocate an empty SBBF sized for `ndv` items at `fpp`.
    pub fn new_with_ndv_fpp(ndv: u64, fpp: f64) -> Self {
        Self::new_with_num_blocks(num_blocks_for(ndv, fpp))
    }

    /// Allocate an empty SBBF with an explicit block count so a value maps to the same block index.
    pub fn new_with_num_blocks(num_blocks: u32) -> Self {
        Self {
            blocks: vec![[0u32; 8]; num_blocks.max(1) as usize],
        }
    }

    /// Number of 32-byte blocks held.
    pub fn num_blocks(&self) -> u32 {
        self.blocks.len() as u32
    }

    /// Set the 8 bits for `value` in the chosen block.
    pub fn insert(&mut self, value: &[u8]) {
        let h = hash_value(value);
        let idx = block_index(h, self.num_blocks()) as usize;
        if let Some(block) = self.blocks.get_mut(idx) {
            insert_block(block, h);
        }
    }

    /// Membership test. False = definitely absent, true = maybe present.
    pub fn check(&self, value: &[u8]) -> bool {
        let h = hash_value(value);
        let idx = block_index(h, self.num_blocks()) as usize;
        let Some(block) = self.blocks.get(idx) else {
            return false;
        };
        let mask = mask_from_hash(h);
        block_matches_mask(block, &mask)
    }

    /// Serialize the bitset to little-endian bytes (`num_blocks * 32`, no header or framing).
    pub fn to_bytes(&self) -> Vec<u8> {
        #[cfg(target_endian = "little")]
        {
            // Fixed-size chunk copy collapses to a single memcpy on little-endian targets.
            let mut out = vec![0u8; self.blocks.len() * BLOCK_BYTES];
            let (out_blocks, _) = out.as_chunks_mut::<BLOCK_BYTES>();
            for (dst, block) in out_blocks.iter_mut().zip(&self.blocks) {
                let (dst_words, _) = dst.as_chunks_mut::<4>();
                for (dst_word, &word) in dst_words.iter_mut().zip(block) {
                    *dst_word = word.to_le_bytes();
                }
            }
            out
        }
        #[cfg(not(target_endian = "little"))]
        {
            let mut out = Vec::with_capacity(self.blocks.len() * BLOCK_BYTES);
            for block in &self.blocks {
                for word in block {
                    out.extend_from_slice(&word.to_le_bytes());
                }
            }
            out
        }
    }

    /// Parse from bytes produced by `to_bytes` (tests only; readers use [`check_block`]).
    #[cfg(test)]
    pub fn from_bytes(bytes: &[u8]) -> Result<Self, &'static str> {
        if bytes.is_empty() || !bytes.len().is_multiple_of(BLOCK_BYTES) {
            return Err("SBBF bytes must be a non-zero multiple of 32");
        }
        let (chunks, _) = bytes.as_chunks::<BLOCK_BYTES>();
        let blocks = chunks.iter().map(block_from_bytes).collect();
        Ok(Self { blocks })
    }
}

/// 64-bit hash used by both writer and reader via `config::utils::hash`.
#[inline]
pub fn hash_value(value: &[u8]) -> u64 {
    config::utils::hash::sum64_bytes(value)
}

/// Map a hash to a block index via fastmap: `((hash >> 32) * num_blocks) >> 32`.
#[inline]
pub fn block_index(hash: u64, num_blocks: u32) -> u32 {
    let high = hash >> 32;
    ((high * num_blocks as u64) >> 32) as u32
}

/// 8 single-bit masks computed from the lower 32 bits of `hash`, one per word.
#[inline]
pub fn mask_from_hash(hash: u64) -> [u32; 8] {
    let key = hash as u32;
    [
        1u32 << (key.wrapping_mul(SALT[0]) >> 27),
        1u32 << (key.wrapping_mul(SALT[1]) >> 27),
        1u32 << (key.wrapping_mul(SALT[2]) >> 27),
        1u32 << (key.wrapping_mul(SALT[3]) >> 27),
        1u32 << (key.wrapping_mul(SALT[4]) >> 27),
        1u32 << (key.wrapping_mul(SALT[5]) >> 27),
        1u32 << (key.wrapping_mul(SALT[6]) >> 27),
        1u32 << (key.wrapping_mul(SALT[7]) >> 27),
    ]
}

/// Single-block point check against a precomputed mask from [`mask_from_hash`].
#[inline]
pub fn check_block_with_mask(block_bytes: &[u8; BLOCK_BYTES], mask: &[u32; 8]) -> bool {
    let block = block_from_bytes(block_bytes);
    block_matches_mask(&block, mask)
}

/// Single-block point check against one 32-byte block and its hash.
#[inline]
pub fn check_block(block_bytes: &[u8; BLOCK_BYTES], hash: u64) -> bool {
    check_block_with_mask(block_bytes, &mask_from_hash(hash))
}

/// Returns the power-of-two number of 32-byte SBBF blocks for `ndv` items at `fpp`.
pub fn num_blocks_for(ndv: u64, fpp: f64) -> u32 {
    // Follows Parquet's sizing convention so on-disk layout matches legacy writers.
    let ndv = ndv.max(1) as f64;
    let fpp = fpp.clamp(1e-12, 0.5);
    let bits = (-ndv * fpp.ln() / (std::f64::consts::LN_2 * std::f64::consts::LN_2)).ceil();
    let blocks_f = (bits / 256.0).ceil().max(1.0);
    let mut blocks = blocks_f as u64;
    blocks = blocks.next_power_of_two();
    blocks.min(u32::MAX as u64) as u32
}

#[inline]
fn block_from_bytes(bytes: &[u8; BLOCK_BYTES]) -> [u32; 8] {
    [
        u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]),
        u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]),
        u32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]),
        u32::from_le_bytes([bytes[12], bytes[13], bytes[14], bytes[15]]),
        u32::from_le_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]),
        u32::from_le_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]),
        u32::from_le_bytes([bytes[24], bytes[25], bytes[26], bytes[27]]),
        u32::from_le_bytes([bytes[28], bytes[29], bytes[30], bytes[31]]),
    ]
}

#[inline]
fn block_matches_mask(block: &[u32; 8], mask: &[u32; 8]) -> bool {
    let missing = (mask[0] & !block[0])
        | (mask[1] & !block[1])
        | (mask[2] & !block[2])
        | (mask[3] & !block[3])
        | (mask[4] & !block[4])
        | (mask[5] & !block[5])
        | (mask[6] & !block[6])
        | (mask[7] & !block[7]);
    missing == 0
}

#[inline]
fn insert_block(block: &mut [u32; 8], hash: u64) {
    let mask = mask_from_hash(hash);
    *block = [
        block[0] | mask[0],
        block[1] | mask[1],
        block[2] | mask[2],
        block[3] | mask[3],
        block[4] | mask[4],
        block[5] | mask[5],
        block[6] | mask[6],
        block[7] | mask[7],
    ];
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn num_blocks_matches_parquet_sizing() {
        // 1.69M items at 0.01 FPR → 65536 blocks = 2 MB body (matches the
        // user's data-bloom fixture, which the parquet-based writer produced).
        assert_eq!(num_blocks_for(1_687_010, 0.01), 65536);
    }

    #[test]
    fn num_blocks_minimum_is_one() {
        assert_eq!(num_blocks_for(0, 0.01), 1);
        assert_eq!(num_blocks_for(1, 0.01), 1);
    }

    #[test]
    fn insert_then_check_round_trips() {
        let mut s = Sbbf::new_with_ndv_fpp(10_000, 0.01);
        for i in 0..1000u32 {
            s.insert(format!("trace-{i}").as_bytes());
        }
        for i in 0..1000u32 {
            assert!(
                s.check(format!("trace-{i}").as_bytes()),
                "inserted value missing: trace-{i}"
            );
        }
    }

    #[test]
    fn check_block_agrees_with_check() {
        let mut s = Sbbf::new_with_ndv_fpp(10_000, 0.01);
        let values: Vec<String> = (0..500).map(|i| format!("v-{i}")).collect();
        for v in &values {
            s.insert(v.as_bytes());
        }
        let bytes = s.to_bytes();
        let num_blocks = s.num_blocks();
        // Every inserted value must agree between full `check` and the
        // single-block path that the reader uses.
        for v in &values {
            let h = hash_value(v.as_bytes());
            let bi = block_index(h, num_blocks) as usize;
            let off = bi * BLOCK_BYTES;
            let block: &[u8; BLOCK_BYTES] = bytes[off..off + BLOCK_BYTES].try_into().unwrap();
            assert!(check_block(block, h), "single-block check missed {v}");
            assert!(s.check(v.as_bytes()));
        }
    }

    #[test]
    fn check_block_false_for_random_misses_at_fpr() {
        let mut s = Sbbf::new_with_ndv_fpp(10_000, 0.01);
        for i in 0..10_000u32 {
            s.insert(format!("in-{i}").as_bytes());
        }
        let bytes = s.to_bytes();
        let num_blocks = s.num_blocks();
        let total = 5000;
        let mut false_positives = 0;
        for i in 0..total {
            let v = format!("miss-{i}");
            let h = hash_value(v.as_bytes());
            let bi = block_index(h, num_blocks) as usize;
            let off = bi * BLOCK_BYTES;
            let block: &[u8; BLOCK_BYTES] = bytes[off..off + BLOCK_BYTES].try_into().unwrap();
            if check_block(block, h) {
                false_positives += 1;
            }
        }
        // SBBF FPR at the configured 0.01 is loose; allow 3× headroom on
        // the small sample.
        assert!(
            false_positives < total / 30,
            "too many false positives: {false_positives}/{total}"
        );
    }

    #[test]
    fn to_from_bytes_round_trips() {
        let mut s = Sbbf::new_with_ndv_fpp(1024, 0.01);
        s.insert(b"abc");
        s.insert(b"def");
        let bytes = s.to_bytes();
        let s2 = Sbbf::from_bytes(&bytes).unwrap();
        assert!(s2.check(b"abc"));
        assert!(s2.check(b"def"));
    }

    #[test]
    fn from_bytes_rejects_bad_length() {
        assert!(Sbbf::from_bytes(&[0u8; 31]).is_err());
        assert!(Sbbf::from_bytes(&[]).is_err());
    }

    #[test]
    fn to_bytes_and_insert_match_reference_sbbf_layout() {
        let num_blocks = 13u32;
        let mut sbbf = Sbbf::new_with_num_blocks(num_blocks);
        let mut ref_blocks = vec![[0u32; 8]; num_blocks as usize];

        let samples: Vec<Vec<u8>> = (0..256u32)
            .map(|i| format!("key-{i:04x}-payload").into_bytes())
            .chain(std::iter::once(Vec::new()))
            .collect();

        for val in &samples {
            sbbf.insert(val);
            let h = hash_value(val);
            let idx = (((h >> 32) * num_blocks as u64) >> 32) as usize;
            let key = h as u32;
            for (lane, &salt) in SALT.iter().enumerate() {
                ref_blocks[idx][lane] |= 1u32 << (key.wrapping_mul(salt) >> 27);
            }
        }

        let mut expected_bytes = Vec::with_capacity(num_blocks as usize * BLOCK_BYTES);
        for block in &ref_blocks {
            for word in block {
                expected_bytes.extend_from_slice(&word.to_le_bytes());
            }
        }

        let got_bytes = sbbf.to_bytes();
        assert_eq!(got_bytes, expected_bytes);

        for val in &samples {
            assert!(sbbf.check(val));
            let h = hash_value(val);
            let off = block_index(h, num_blocks) as usize * BLOCK_BYTES;
            let block: &[u8; BLOCK_BYTES] = got_bytes[off..off + BLOCK_BYTES].try_into().unwrap();
            assert!(check_block(block, h));
        }

        // Flip one required bit in block 0 of an inserted key and confirm check_block rejects it.
        let probe = b"key-0000-payload";
        let h = hash_value(probe);
        let off = block_index(h, num_blocks) as usize * BLOCK_BYTES;
        let mut corrupted: [u8; BLOCK_BYTES] =
            got_bytes[off..off + BLOCK_BYTES].try_into().unwrap();
        let mask = mask_from_hash(h);
        let w7 = u32::from_le_bytes(corrupted[28..32].try_into().unwrap()) & !mask[7];
        corrupted[28..32].copy_from_slice(&w7.to_le_bytes());
        assert!(!check_block(&corrupted, h));
    }
}
