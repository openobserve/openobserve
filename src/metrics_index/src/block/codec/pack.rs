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

//! Bit and byte primitives shared by the encodings, including SparsePack.

use anyhow::{Context, Result, ensure};

use crate::block::compact::{get_u64, take};

const CHUNK: usize = 64;
const SPARSE: u8 = 0x80;

/// LSB-first bit sink that flushes whole bytes into a byte vector.
pub(super) struct BitWriter<'a> {
    out: &'a mut Vec<u8>,
    acc: u128,
    pending: u32,
}

impl<'a> BitWriter<'a> {
    pub(super) fn new(out: &'a mut Vec<u8>) -> Self {
        Self {
            out,
            acc: 0,
            pending: 0,
        }
    }

    /// `value` must fit in `width` bits, and `width` is at most 64.
    #[inline]
    pub(super) fn put(&mut self, value: u64, width: u32) {
        self.acc |= u128::from(value) << self.pending;
        self.pending += width;
        if self.pending >= 64 {
            self.out.extend_from_slice(&(self.acc as u64).to_le_bytes());
            self.acc >>= 64;
            self.pending -= 64;
        }
    }

    pub(super) fn finish(self) {
        let bytes = self.pending.div_ceil(8) as usize;
        self.out
            .extend_from_slice(&(self.acc as u64).to_le_bytes()[..bytes]);
    }
}

/// LSB-first bit source over one byte slice.
pub(super) struct BitReader<'a> {
    bytes: &'a [u8],
    bit: usize,
}

impl<'a> BitReader<'a> {
    pub(super) fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, bit: 0 }
    }

    /// `width` is between 1 and 64.
    #[inline]
    pub(super) fn read(&mut self, width: u32) -> Result<u64> {
        let end = self.bit + width as usize;
        ensure!(end <= self.bytes.len() * 8, "truncated bitstream");
        let value = read_bits(self.bytes, self.bit, width as usize);
        self.bit = end;
        Ok(value)
    }

    pub(super) fn consumed_bytes(&self) -> usize {
        self.bit.div_ceil(8)
    }
}

/// Packs unsigned values in 64-value chunks, each dense or a nonzero bitmap plus nonzero values.
pub(super) fn put_sparse(values: impl Iterator<Item = u64>, out: &mut Vec<u8>) {
    let mut chunk = [0u64; CHUNK];
    let mut len = 0;
    for value in values {
        chunk[len] = value;
        len += 1;
        if len == CHUNK {
            put_chunk(&chunk, out);
            len = 0;
        }
    }
    if len > 0 {
        put_chunk(&chunk[..len], out);
    }
}

/// Replaces `out` with `len` values written by [`put_sparse`].
pub(super) fn get_sparse(
    body: &[u8],
    pos: &mut usize,
    len: usize,
    out: &mut Vec<u64>,
) -> Result<()> {
    out.clear();
    out.reserve(len);
    let mut left = len;
    while left > 0 {
        let chunk = left.min(CHUNK);
        get_chunk(body, pos, chunk, out)?;
        left -= chunk;
    }
    Ok(())
}

fn put_chunk(chunk: &[u64], out: &mut Vec<u8>) {
    let width = 64 - chunk.iter().fold(0, |acc, v| acc | v).leading_zeros();
    let nonzero = chunk.iter().filter(|v| **v != 0).count();
    let w = width as usize;
    if width > 0 && 64 + nonzero * w < chunk.len() * w {
        let mask = chunk
            .iter()
            .enumerate()
            .fold(0u64, |mask, (i, v)| mask | (u64::from(*v != 0) << i));
        out.push(SPARSE | width as u8);
        out.extend_from_slice(&mask.to_le_bytes());
        put_bits(chunk.iter().copied().filter(|v| *v != 0), width, out);
    } else {
        out.push(width as u8);
        if width > 0 {
            put_bits(chunk.iter().copied(), width, out);
        }
    }
}

fn put_bits(values: impl Iterator<Item = u64>, width: u32, out: &mut Vec<u8>) {
    let mut writer = BitWriter::new(out);
    for value in values {
        writer.put(value, width);
    }
    writer.finish();
}

fn get_chunk(body: &[u8], pos: &mut usize, len: usize, out: &mut Vec<u64>) -> Result<()> {
    let head = *body.get(*pos).context("truncated packed chunk")?;
    *pos += 1;
    let width = usize::from(head & !SPARSE);
    if head & SPARSE == 0 {
        ensure!(width <= 64, "invalid packed width");
        let data = take(body, pos, (len * width).div_ceil(8))?;
        let start = out.len();
        out.resize(start + len, 0);
        if width > 0 {
            unpack_bits(data, width, &mut out[start..start + len]);
        }
        return Ok(());
    }
    ensure!((1..=64).contains(&width), "invalid sparse width");
    let mask = get_u64(body, pos)?;
    ensure!(
        len == CHUNK || mask >> len == 0,
        "sparse bitmap outside chunk"
    );
    let count = mask.count_ones() as usize;
    let data = take(body, pos, (count * width).div_ceil(8))?;
    let start = out.len();
    out.resize(start + len, 0);
    let mut values = [0u64; CHUNK];
    unpack_bits(data, width, &mut values[..count]);
    let dst = &mut out[start..start + len];
    let mut rest = mask;
    for &value in &values[..count] {
        dst[rest.trailing_zeros() as usize] = value;
        rest &= rest - 1;
    }
    Ok(())
}

/// Callers guarantee `1 <= width <= 64` and `data.len() == (dst.len() * width).div_ceil(8)`.
fn unpack_bits(data: &[u8], width: usize, dst: &mut [u64]) {
    match width {
        1 => unpack_w1(data, dst),
        2 => unpack_w2(data, dst),
        4 => unpack_w4(data, dst),
        8 => {
            for (slot, &b) in dst.iter_mut().zip(data) {
                *slot = u64::from(b);
            }
        }
        16 => {
            let (chunks, _) = data.as_chunks::<2>();
            for (slot, chunk) in dst.iter_mut().zip(chunks) {
                *slot = u64::from(u16::from_le_bytes(*chunk));
            }
        }
        32 => {
            let (chunks, _) = data.as_chunks::<4>();
            for (slot, chunk) in dst.iter_mut().zip(chunks) {
                *slot = u64::from(u32::from_le_bytes(*chunk));
            }
        }
        64 => {
            let (chunks, _) = data.as_chunks::<8>();
            for (slot, chunk) in dst.iter_mut().zip(chunks) {
                *slot = u64::from_le_bytes(*chunk);
            }
        }
        _ => unpack_general(data, width, dst),
    }
}

fn unpack_w1(data: &[u8], dst: &mut [u64]) {
    let len = dst.len();
    let (chunks, rem) = dst.as_chunks_mut::<8>();
    for (chunk, &b) in chunks.iter_mut().zip(data) {
        for (bit, slot) in chunk.iter_mut().enumerate() {
            *slot = u64::from((b >> bit) & 1);
        }
    }
    if !rem.is_empty() {
        let b = data[len / 8];
        for (bit, slot) in rem.iter_mut().enumerate() {
            *slot = u64::from((b >> bit) & 1);
        }
    }
}

fn unpack_w2(data: &[u8], dst: &mut [u64]) {
    let len = dst.len();
    let (chunks, rem) = dst.as_chunks_mut::<4>();
    for (chunk, &b) in chunks.iter_mut().zip(data) {
        chunk[0] = u64::from(b & 0x3);
        chunk[1] = u64::from((b >> 2) & 0x3);
        chunk[2] = u64::from((b >> 4) & 0x3);
        chunk[3] = u64::from(b >> 6);
    }
    if !rem.is_empty() {
        let b = data[len / 4];
        for (i, slot) in rem.iter_mut().enumerate() {
            *slot = u64::from((b >> (i * 2)) & 0x3);
        }
    }
}

fn unpack_w4(data: &[u8], dst: &mut [u64]) {
    let len = dst.len();
    let (chunks, rem) = dst.as_chunks_mut::<2>();
    for (chunk, &b) in chunks.iter_mut().zip(data) {
        chunk[0] = u64::from(b & 0xf);
        chunk[1] = u64::from(b >> 4);
    }
    if let Some(last) = rem.first_mut() {
        *last = u64::from(data[len / 2] & 0xf);
    }
}

/// Streams 8-byte words into a 128-bit accumulator; `width` is in `1..=63`.
fn unpack_general(data: &[u8], width: usize, dst: &mut [u64]) {
    let mask = (1u64 << width) - 1;
    let width_u32 = width as u32;
    let mut acc = 0u128;
    let mut avail = 0u32;
    let mut rest = data;
    for slot in dst {
        if avail < width_u32 {
            if let Some((head, tail)) = rest.split_first_chunk::<8>() {
                acc |= u128::from(u64::from_le_bytes(*head)) << avail;
                avail += 64;
                rest = tail;
            } else {
                for &b in rest {
                    acc |= u128::from(b) << avail;
                    avail += 8;
                }
                rest = &[];
            }
        }
        *slot = (acc as u64) & mask;
        acc >>= width_u32;
        avail -= width_u32;
    }
}

/// Callers guarantee `bit + width <= data.len() * 8` and `1 <= width <= 64`.
#[inline]
fn read_bits(data: &[u8], bit: usize, width: usize) -> u64 {
    let byte = bit >> 3;
    let shift = bit & 7;
    let value = if shift + width <= 64 {
        if let Some(window) = data.get(byte..byte + 8) {
            u64::from_le_bytes(window.try_into().expect("8-byte window")) >> shift
        } else {
            let mut acc = 0u64;
            for (i, &b) in data[byte..].iter().enumerate() {
                acc |= u64::from(b) << (i * 8);
            }
            acc >> shift
        }
    } else if let Some(window) = data.get(byte..byte + 16) {
        (u128::from_le_bytes(window.try_into().expect("16-byte window")) >> shift) as u64
    } else {
        let mut acc = 0u128;
        for (i, &b) in data[byte..].iter().enumerate() {
            acc |= u128::from(b) << (i * 8);
        }
        (acc >> shift) as u64
    };
    if width == 64 {
        value
    } else {
        value & ((1u64 << width) - 1)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sparse_pack_widths_boundaries_and_bitmap_bounds() {
        let sequences: Vec<Vec<u64>> = vec![
            vec![0; 64],
            vec![1; 64],
            vec![u64::MAX >> 1; 64],
            vec![u64::MAX; 64],
            (0..100).map(|i| i * 3).collect(),
            (0..130)
                .map(|i| if i % 50 == 0 { u64::MAX } else { 0 })
                .collect(),
        ];
        let mut decoded = Vec::new();
        for values in &sequences {
            let mut out = Vec::new();
            put_sparse(values.iter().copied(), &mut out);
            let mut pos = 0;
            get_sparse(&out, &mut pos, values.len(), &mut decoded).unwrap();
            assert_eq!((&decoded, pos), (values, out.len()));
        }
        let head = |nonzero: usize| {
            let values: Vec<u64> = (0..64).map(|i| if i < nonzero { 255 } else { 0 }).collect();
            let mut out = Vec::new();
            put_sparse(values.into_iter(), &mut out);
            out[0]
        };
        assert_eq!(head(55), SPARSE | 8);
        assert_eq!(head(56), 8);
        let mut out = Vec::new();
        put_sparse(std::iter::repeat_n(0, 64), &mut out);
        assert_eq!(out, [0]);
        for bad in [
            vec![65],
            vec![SPARSE],
            vec![SPARSE | 65],
            [&[SPARSE | 1][..], &(1u64 << 10).to_le_bytes(), &[1]].concat(),
        ] {
            assert!(get_sparse(&bad, &mut 0, 10, &mut decoded).is_err());
        }
        let valid = [&[SPARSE | 1][..], &(1u64 << 9).to_le_bytes(), &[1]].concat();
        get_sparse(&valid, &mut 0, 10, &mut decoded).unwrap();
        assert_eq!(decoded[9], 1);
    }

    #[test]
    fn sparse_pack_all_bit_widths_and_short_tails() {
        let mut decoded = Vec::new();
        let mut encoded = Vec::new();

        // Empty sequence round-trips without consuming bytes.
        put_sparse(std::iter::empty(), &mut encoded);
        assert!(encoded.is_empty());
        let mut pos = 0;
        get_sparse(&encoded, &mut pos, 0, &mut decoded).unwrap();
        assert!(decoded.is_empty());
        assert_eq!(pos, 0);

        let lengths: Vec<usize> = (1..=17).chain([31, 32, 33, 63, 64, 65, 130]).collect();
        for width in 0u32..=64 {
            let mask = if width == 0 {
                0
            } else if width == 64 {
                u64::MAX
            } else {
                (1u64 << width) - 1
            };
            let high_bit = if width == 0 { 0 } else { 1u64 << (width - 1) };
            for &len in &lengths {
                // Dense chunk with exact target bit width (element 0 guarantees the width).
                let dense: Vec<u64> = (0..len)
                    .map(|i| {
                        if i == 0 {
                            mask
                        } else if i.is_multiple_of(3) {
                            high_bit
                        } else {
                            ((i as u64).wrapping_mul(0x9e37_79b9_7f4a_7c15)) & mask
                        }
                    })
                    .collect();
                encoded.clear();
                put_sparse(dense.iter().copied(), &mut encoded);
                pos = 0;
                get_sparse(&encoded, &mut pos, len, &mut decoded).unwrap();
                assert_eq!(
                    (&decoded, pos),
                    (&dense, encoded.len()),
                    "dense width={width} len={len}"
                );

                // Sparse chunk (mostly zeros) exercising the bitmap scatter path.
                let sparse: Vec<u64> = (0..len)
                    .map(|i| {
                        if i == 0 || i == len - 1 || i.is_multiple_of(19) {
                            mask ^ ((i as u64) & (mask >> 1))
                        } else {
                            0
                        }
                    })
                    .collect();
                encoded.clear();
                put_sparse(sparse.iter().copied(), &mut encoded);
                pos = 0;
                get_sparse(&encoded, &mut pos, len, &mut decoded).unwrap();
                assert_eq!(
                    (&decoded, pos),
                    (&sparse, encoded.len()),
                    "sparse width={width} len={len}"
                );
            }
        }
    }
}
