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

use std::hash::Hasher;

use super::Sum64;

pub struct GxHash {}

pub fn new() -> GxHash {
    GxHash {}
}

pub fn new_hasher() -> impl Hasher {
    #[cfg(feature = "gxhash")]
    {
        gxhash::GxHasher::default()
    }
    #[cfg(not(feature = "gxhash"))]
    {
        ahash::AHasher::default()
    }
}

impl Sum64 for GxHash {
    fn sum64(&mut self, key: &str) -> u64 {
        sum64_bytes(key.as_bytes())
    }
}

/// Hash arbitrary bytes — same algorithm as [`GxHash::sum64`] but
/// without forcing a `&str` round-trip. Used by callers that hold raw
/// `&[u8]` (e.g. SBBF point checks where the value comes from a
/// tantivy term dictionary and isn't necessarily valid UTF-8).
#[inline]
pub fn sum64_bytes(bytes: &[u8]) -> u64 {
    #[cfg(feature = "gxhash")]
    let n = gxhash::gxhash64(bytes, 0);
    #[cfg(not(feature = "gxhash"))]
    let n = {
        use std::hash::{DefaultHasher, Hasher};
        let mut h = DefaultHasher::new();
        h.write(bytes);
        h.finish()
    };
    n
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(feature = "gxhash")]
    #[test]
    fn test_gxhash_sum64() {
        let mut h = new();
        for key in &[
            "hello", "world", "foo", "bar", "test", "test1", "test2", "test3",
        ] {
            let sum = h.sum64(key);
            println!("{key}: {sum}");
        }
        assert_eq!(h.sum64("hello"), 17199510979973968020);
        assert_eq!(h.sum64("world"), 16083628800851799373);
        assert_eq!(h.sum64("foo"), 12351526755496507957);
        assert_eq!(h.sum64("bar"), 2492955946775841796);
        assert_eq!(h.sum64("test"), 687545438460047850);
        assert_eq!(h.sum64("test1"), 13065486829486102133);
        assert_eq!(h.sum64("test2"), 16870625056057693394);
        assert_eq!(h.sum64("test3"), 14341735574462002086);
    }

    #[cfg(not(feature = "gxhash"))]
    #[test]
    fn test_gxhash_sum64() {
        let mut h = new();
        for key in &[
            "hello", "world", "foo", "bar", "test", "test1", "test2", "test3",
        ] {
            let sum = h.sum64(key);
            println!("{key}: {sum}");
        }
        assert_eq!(h.sum64("hello"), 16350172494705860510);
        assert_eq!(h.sum64("world"), 17970961829702799988);
        assert_eq!(h.sum64("foo"), 7664243301495174138);
        assert_eq!(h.sum64("bar"), 15647602356402206823);
        assert_eq!(h.sum64("test"), 16183295663280961421);
        assert_eq!(h.sum64("test1"), 17623087596200270265);
        assert_eq!(h.sum64("test2"), 2079727570557907492);
        assert_eq!(h.sum64("test3"), 3631677894875752354);
    }

    #[test]
    fn test_gxhash_new_hasher_produces_nonzero_hash() {
        use std::hash::Hasher;
        let mut hasher = new_hasher();
        hasher.write(b"hello");
        let hash = hasher.finish();
        assert_ne!(hash, 0);
    }

    #[test]
    fn test_gxhash_empty_string_deterministic() {
        let mut h = new();
        let hash1 = h.sum64("");
        let hash2 = h.sum64("");
        assert_eq!(hash1, hash2);
    }
}
