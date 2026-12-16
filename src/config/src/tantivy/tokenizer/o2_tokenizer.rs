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

use tantivy::tokenizer::{Token, TokenStream, Tokenizer};

const CLASS_ASCII_DELIM: u8 = 0;
const CLASS_ASCII_ALNUM: u8 = 1;
const CLASS_NON_ASCII: u8 = 2;

const ASCII_CLASS: [u8; 256] = {
    let mut table = [CLASS_ASCII_DELIM; 256];
    let mut i = 0;
    while i < 256 {
        table[i] = if i >= 0x80 {
            CLASS_NON_ASCII
        } else if (i as u8).is_ascii_alphanumeric() {
            CLASS_ASCII_ALNUM
        } else {
            CLASS_ASCII_DELIM
        };
        i += 1;
    }
    table
};

#[derive(Default, Clone)]
pub enum CollectType {
    #[default]
    Ingest,
    Search,
}

/// Tokenize the text by splitting on whitespaces and punctuation.
#[derive(Clone, Default)]
pub struct O2Tokenizer {
    token: Token,
    buffer: Vec<(usize, usize)>,
    collect_type: CollectType,
}

impl O2Tokenizer {
    pub fn new(collect_type: CollectType) -> Self {
        Self {
            collect_type,
            ..Default::default()
        }
    }
}

impl Tokenizer for O2Tokenizer {
    type TokenStream<'a> = O2TokenStream<'a>;
    fn token_stream<'a>(&'a mut self, text: &'a str) -> O2TokenStream<'a> {
        self.token.reset();
        self.buffer.clear();
        O2TokenStream {
            text,
            pos: 0,
            token: &mut self.token,
            buffer: &mut self.buffer,
            buffer_pos: 0,
            collect_type: &self.collect_type,
        }
    }
}

/// TokenStream produced by the `O2Tokenizer`.
pub struct O2TokenStream<'a> {
    text: &'a str,
    pos: usize,
    token: &'a mut Token,
    buffer: &'a mut Vec<(usize, usize)>,
    buffer_pos: usize,
    collect_type: &'a CollectType,
}

impl O2TokenStream<'_> {
    fn get_buffer_token(&mut self) -> bool {
        let Some(&(from, to)) = self.buffer.get(self.buffer_pos) else {
            return false;
        };
        self.buffer_pos += 1;
        self.token.offset_from = from;
        self.token.offset_to = to;
        self.token.text.push_str(&self.text[from..to]);
        if self.buffer_pos >= self.buffer.len() {
            self.buffer.clear();
            self.buffer_pos = 0;
        }
        true
    }
}

impl TokenStream for O2TokenStream<'_> {
    fn advance(&mut self) -> bool {
        self.token.text.clear();
        self.token.position = self.token.position.wrapping_add(1);

        if self.get_buffer_token() {
            return true;
        }

        let bytes = self.text.as_bytes();
        let mut pos = self.pos;

        while pos < bytes.len() {
            while pos < bytes.len() && ASCII_CLASS[bytes[pos] as usize] == CLASS_ASCII_DELIM {
                pos += 1;
            }
            if pos >= bytes.len() {
                break;
            }

            if bytes[pos] < 0x80 {
                let offset_from = pos;
                pos += 1;
                while pos < bytes.len() && ASCII_CLASS[bytes[pos] as usize] == CLASS_ASCII_ALNUM {
                    pos += 1;
                }
                let offset_to = pos;
                if matches!(self.collect_type, CollectType::Ingest) {
                    push_camel_splits(&bytes[offset_from..offset_to], offset_from, self.buffer);
                }

                // Match legacy tokenizer: consume a trailing non-ASCII char and emit it next.
                if pos < bytes.len() && bytes[pos] >= 0x80 {
                    if let Some(stop_c) = self.text[pos..].chars().next() {
                        let stop_end = pos + stop_c.len_utf8();
                        self.buffer.push((pos, stop_end));
                        self.pos = stop_end;
                    } else {
                        self.pos = pos;
                    }
                } else if pos < bytes.len() {
                    self.pos = pos + 1;
                } else {
                    self.pos = pos;
                }

                self.token.offset_from = offset_from;
                self.token.offset_to = offset_to;
                self.token.text.push_str(&self.text[offset_from..offset_to]);
                return true;
            }

            let Some(c) = self.text[pos..].chars().next() else {
                break;
            };
            let offset_from = pos;
            pos += c.len_utf8();
            if c.is_alphanumeric() {
                self.pos = pos;
                self.token.offset_from = offset_from;
                self.token.offset_to = pos;
                self.token.text.push(c);
                return true;
            }
        }

        self.pos = pos;
        false
    }

    fn token(&self) -> &Token {
        self.token
    }

    fn token_mut(&mut self) -> &mut Token {
        self.token
    }
}

/// Push camelCase sub-token byte ranges into `out` without allocating when no split exists.
fn push_camel_splits(bytes: &[u8], base_offset: usize, out: &mut Vec<(usize, usize)>) {
    // Tokens longer than MAX_TOKEN_LENGTH are treated as base64-like and left unsplit.
    if bytes.len() <= 1 || bytes.len() > super::MAX_TOKEN_LENGTH {
        return;
    }

    let mut start = 0;
    let mut prev_was_upper = bytes[0].is_ascii_uppercase();
    for (i, &b) in bytes.iter().enumerate().skip(1) {
        if b.is_ascii_uppercase() {
            if !prev_was_upper || (i + 1 < bytes.len() && bytes[i + 1].is_ascii_lowercase()) {
                out.push((base_offset + start, base_offset + i));
                start = i;
            }
            prev_was_upper = true;
        } else {
            prev_was_upper = false;
        }
    }

    if start > 0 {
        out.push((base_offset + start, base_offset + bytes.len()));
    }
}

#[cfg(test)]
mod tests {
    use tantivy::tokenizer::{TextAnalyzer, Token};

    use super::*;

    /// This is a function that can be used in tests and doc tests
    /// to assert a token's correctness.
    fn assert_token(token: &Token, position: usize, text: &str, from: usize, to: usize) {
        assert_eq!(
            token.position, position,
            "expected position {position} but {token:?}"
        );
        assert_eq!(token.text, text, "expected text {text} but {token:?}");
        assert_eq!(
            token.offset_from, from,
            "expected offset_from {from} but {token:?}"
        );
        assert_eq!(token.offset_to, to, "expected offset_to {to} but {token:?}");
    }

    fn token_stream_helper(text: &str, collect_type: CollectType) -> Vec<Token> {
        let mut a = TextAnalyzer::from(O2Tokenizer::new(collect_type));
        let mut token_stream = a.token_stream(text);
        let mut tokens: Vec<Token> = vec![];
        let mut add_token = |token: &Token| {
            tokens.push(token.clone());
        };
        token_stream.process(&mut add_token);
        tokens
    }

    #[test]
    fn test_o2_tokenizer() {
        let tokens = token_stream_helper(
            "Hello, happy tax payer!민족어대사전中文的ErrorExceptionAndHTTPResponse",
            CollectType::Ingest,
        );
        assert_eq!(tokens.len(), 19);
        assert_token(&tokens[0], 0, "Hello", 0, 5);
        assert_token(&tokens[1], 1, "happy", 7, 12);
        assert_token(&tokens[2], 2, "tax", 13, 16);
        assert_token(&tokens[3], 3, "payer", 17, 22);
        assert_token(&tokens[4], 4, "민", 23, 26);
        assert_token(&tokens[5], 5, "족", 26, 29);
        assert_token(&tokens[6], 6, "어", 29, 32);
        assert_token(&tokens[7], 7, "대", 32, 35);
        assert_token(&tokens[8], 8, "사", 35, 38);
        assert_token(&tokens[9], 9, "전", 38, 41);
        assert_token(&tokens[10], 10, "中", 41, 44);
        assert_token(&tokens[11], 11, "文", 44, 47);
        assert_token(&tokens[12], 12, "的", 47, 50);
        assert_token(&tokens[13], 13, "ErrorExceptionAndHTTPResponse", 50, 79); // Root token
        assert_token(&tokens[14], 14, "Error", 50, 55);
        assert_token(&tokens[15], 15, "Exception", 55, 64);
        assert_token(&tokens[16], 16, "And", 64, 67);
        assert_token(&tokens[17], 17, "HTTP", 67, 71);
        assert_token(&tokens[18], 18, "Response", 71, 79);
    }

    #[test]
    fn test_o2_tokenizer_search() {
        // Search mode - only root token for camelCase, splits are dropped
        let tokens = token_stream_helper(
            "Hello, happy tax payer!민족어대사전中文的ErrorExceptionAndHTTPResponse",
            CollectType::Search,
        );
        assert_eq!(tokens.len(), 14); // Only root token for ErrorExceptionAndHTTPResponse
        assert_token(&tokens[0], 0, "Hello", 0, 5);
        assert_token(&tokens[1], 1, "happy", 7, 12);
        assert_token(&tokens[2], 2, "tax", 13, 16);
        assert_token(&tokens[3], 3, "payer", 17, 22);
        assert_token(&tokens[4], 4, "민", 23, 26);
        assert_token(&tokens[5], 5, "족", 26, 29);
        assert_token(&tokens[6], 6, "어", 29, 32);
        assert_token(&tokens[7], 7, "대", 32, 35);
        assert_token(&tokens[8], 8, "사", 35, 38);
        assert_token(&tokens[9], 9, "전", 38, 41);
        assert_token(&tokens[10], 10, "中", 41, 44);
        assert_token(&tokens[11], 11, "文", 44, 47);
        assert_token(&tokens[12], 12, "的", 47, 50);
        // Only root token - splits are dropped
        assert_token(&tokens[13], 13, "ErrorExceptionAndHTTPResponse", 50, 79);
    }

    #[test]
    fn test_o2_tokenizer_camel_case() {
        let tokens = token_stream_helper("CamelCase", CollectType::Ingest);
        assert_eq!(tokens.len(), 3);
        assert_token(&tokens[0], 0, "CamelCase", 0, 9); // Root token first
        assert_token(&tokens[1], 1, "Camel", 0, 5); // Then split tokens
        assert_token(&tokens[2], 2, "Case", 5, 9);
    }

    #[test]
    fn test_o2_tokenizer_camel_case_search() {
        let tokens = token_stream_helper("CamelCase", CollectType::Search);
        assert_eq!(tokens.len(), 1); // Only root token in search mode
        assert_token(&tokens[0], 0, "CamelCase", 0, 9);
    }

    #[test]
    fn test_o2_tokenizer_camel_case_with_base64() {
        let body = "2025-03-13 INFO Current Users : Ly8gQWRkIHRoaXMgaGVscGVyIGZ1bmN0aW9uIHRvIGRldGVjd+O2gQWRkIHRoaXMgaGVscGVyIGZ1bmN0aW9uIHRvIGRldGVjdCBiYXNlNjQtbGlrZSBzdHJpbmdzCmZuIGxvb2tzX2xpa2VfYmFzZTY0KHM6ICZzdHIpIC0xIGJvb2wgewogICAgLy8gQmFzZTY0IGNoYXJhY3RlcmlzdGljczoKICAgIC8vIDEuIExlbmd0aCBzaG91bGQgYmUgbXVsdGlwbGUgb2YgNCAoZXhjZXB0IGZvciBwYWRkZWQgc3RyaW5ncykKICAgIC8vIDIuIE9ubHkgY29udGFpbnMgW0EtWmEtejAtOSsvPV0KICAgIC8vIDMuIFNob3VsZCBiZSByZWFzb25hYmx5IGxvbmcgKHRvIGF2b2lkIGZhbHNlIHBvc2l0aXZlcykKICAgIGNvbnN0IE1JTl9CQVNFNjRfTEVOR1RIOiB1c2l6ZSA9IgPCBNSU5fQkFTRTY0X0xF==";
        let tokens = token_stream_helper(body, CollectType::Ingest);
        assert_eq!(tokens.len(), 28);
        assert_token(&tokens[0], 0, "2025", 0, 4);
        assert_token(&tokens[1], 1, "03", 5, 7);
        assert_token(&tokens[2], 2, "13", 8, 10);
        assert_token(&tokens[3], 3, "INFO", 11, 15);
        assert_token(&tokens[4], 4, "Current", 16, 23);
        assert_token(&tokens[5], 5, "Users", 24, 29);
    }

    #[test]
    fn test_o2_tokenizer_all_caps() {
        // All caps words should NOT be split
        let tokens = token_stream_helper("HTTP API REST JSON XML", CollectType::Ingest);
        assert_eq!(tokens.len(), 5);
        assert_token(&tokens[0], 0, "HTTP", 0, 4);
        assert_token(&tokens[1], 1, "API", 5, 8);
        assert_token(&tokens[2], 2, "REST", 9, 13);
        assert_token(&tokens[3], 3, "JSON", 14, 18);
        assert_token(&tokens[4], 4, "XML", 19, 22);
    }

    #[test]
    fn test_o2_tokenizer_acronym_with_word() {
        // "HTTPSConnection" should emit root + splits: "HTTPS", "Connection"
        let tokens = token_stream_helper("HTTPSConnection", CollectType::Ingest);
        assert_eq!(tokens.len(), 3);
        assert_token(&tokens[0], 0, "HTTPSConnection", 0, 15); // Root token
        assert_token(&tokens[1], 1, "HTTPS", 0, 5);
        assert_token(&tokens[2], 2, "Connection", 5, 15);
    }

    #[test]
    fn test_o2_tokenizer_acronym_with_word_search() {
        // "HTTPSConnection" in search mode - only root token
        let tokens = token_stream_helper("HTTPSConnection", CollectType::Search);
        assert_eq!(tokens.len(), 1); // Only root token
        assert_token(&tokens[0], 0, "HTTPSConnection", 0, 15);
    }

    #[test]
    fn test_o2_tokenizer_numbers_in_camel_case() {
        // "base64String" has 'S', so it's camelCase: root + "base64", "String"
        // "utf8Encode" has 'E', so it's camelCase: root + "utf8", "Encode"
        let tokens = token_stream_helper("base64String utf8Encode", CollectType::Ingest);
        assert_eq!(tokens.len(), 6);
        assert_token(&tokens[0], 0, "base64String", 0, 12); // Root
        assert_token(&tokens[1], 1, "base64", 0, 6);
        assert_token(&tokens[2], 2, "String", 6, 12);
        assert_token(&tokens[3], 3, "utf8Encode", 13, 23); // Root
        assert_token(&tokens[4], 4, "utf8", 13, 17);
        assert_token(&tokens[5], 5, "Encode", 17, 23);
    }

    #[test]
    fn test_o2_tokenizer_numbers_in_camel_case_search() {
        // Search mode - only root tokens
        let tokens = token_stream_helper("base64String utf8Encode", CollectType::Search);
        assert_eq!(tokens.len(), 2); // Only root tokens
        assert_token(&tokens[0], 0, "base64String", 0, 12);
        assert_token(&tokens[1], 1, "utf8Encode", 13, 23);
    }

    #[test]
    fn test_o2_tokenizer_single_uppercase_first_char() {
        // Single uppercase first character should NOT trigger camelCase
        let tokens = token_stream_helper("Hello World Welcome", CollectType::Ingest);
        assert_eq!(tokens.len(), 3);
        assert_token(&tokens[0], 0, "Hello", 0, 5);
        assert_token(&tokens[1], 1, "World", 6, 11);
        assert_token(&tokens[2], 2, "Welcome", 12, 19);
    }

    #[test]
    fn test_o2_tokenizer_consecutive_uppercase() {
        // "XMLHttpRequest" -> root + splits: "XML", "Http", "Request"
        let tokens = token_stream_helper("XMLHttpRequest", CollectType::Ingest);
        assert_eq!(tokens.len(), 4);
        assert_token(&tokens[0], 0, "XMLHttpRequest", 0, 14); // Root
        assert_token(&tokens[1], 1, "XML", 0, 3);
        assert_token(&tokens[2], 2, "Http", 3, 7);
        assert_token(&tokens[3], 3, "Request", 7, 14);
    }

    #[test]
    fn test_o2_tokenizer_consecutive_uppercase_search() {
        // Search mode - only root token
        let tokens = token_stream_helper("XMLHttpRequest", CollectType::Search);
        assert_eq!(tokens.len(), 1); // Only root token
        assert_token(&tokens[0], 0, "XMLHttpRequest", 0, 14);
    }

    #[test]
    fn test_o2_tokenizer_mixed_scripts() {
        // Mixed Latin, Chinese, Japanese, Korean - each CJK character is a separate token
        let tokens = token_stream_helper("Hello世界こんにちは안녕하세요", CollectType::Ingest);
        assert_eq!(tokens.len(), 13);
        assert_token(&tokens[0], 0, "Hello", 0, 5);
        assert_token(&tokens[1], 1, "世", 5, 8);
        assert_token(&tokens[2], 2, "界", 8, 11);
        assert_token(&tokens[3], 3, "こ", 11, 14);
        assert_token(&tokens[4], 4, "ん", 14, 17);
        assert_token(&tokens[5], 5, "に", 17, 20);
        assert_token(&tokens[6], 6, "ち", 20, 23);
        assert_token(&tokens[7], 7, "は", 23, 26);
        assert_token(&tokens[8], 8, "안", 26, 29);
        assert_token(&tokens[9], 9, "녕", 29, 32);
        assert_token(&tokens[10], 10, "하", 32, 35);
        assert_token(&tokens[11], 11, "세", 35, 38);
        assert_token(&tokens[12], 12, "요", 38, 41);
    }

    #[test]
    fn test_o2_tokenizer_empty_and_punctuation() {
        // Empty string should produce no tokens
        let tokens = token_stream_helper("", CollectType::Ingest);
        assert_eq!(tokens.len(), 0);

        // Only punctuation should produce no tokens
        let tokens = token_stream_helper("!@#$%^&*()", CollectType::Ingest);
        assert_eq!(tokens.len(), 0);

        // Only whitespace should produce no tokens
        let tokens = token_stream_helper("   \t\n  ", CollectType::Ingest);
        assert_eq!(tokens.len(), 0);
    }

    #[test]
    fn test_o2_tokenizer_multiple_camel_case_sequence() {
        // Multiple camelCase words in sequence
        let tokens = token_stream_helper("getUserName getEmailAddress", CollectType::Ingest);
        assert_eq!(tokens.len(), 8);
        // getUserName: root + get, User, Name
        assert_token(&tokens[0], 0, "getUserName", 0, 11);
        assert_token(&tokens[1], 1, "get", 0, 3);
        assert_token(&tokens[2], 2, "User", 3, 7);
        assert_token(&tokens[3], 3, "Name", 7, 11);
        // getEmailAddress: root + get, Email, Address
        assert_token(&tokens[4], 4, "getEmailAddress", 12, 27);
        assert_token(&tokens[5], 5, "get", 12, 15);
        assert_token(&tokens[6], 6, "Email", 15, 20);
        assert_token(&tokens[7], 7, "Address", 20, 27);
    }

    #[test]
    fn test_o2_tokenizer_multiple_camel_case_sequence_search() {
        // Search mode - only root tokens
        let tokens = token_stream_helper("getUserName getEmailAddress", CollectType::Search);
        assert_eq!(tokens.len(), 2); // Only root tokens
        assert_token(&tokens[0], 0, "getUserName", 0, 11);
        assert_token(&tokens[1], 1, "getEmailAddress", 12, 27);
    }

    #[test]
    fn test_o2_tokenizer_numbers_only() {
        let tokens = token_stream_helper("123 456 789", CollectType::Ingest);
        assert_eq!(tokens.len(), 3);
        assert_token(&tokens[0], 0, "123", 0, 3);
        assert_token(&tokens[1], 1, "456", 4, 7);
        assert_token(&tokens[2], 2, "789", 8, 11);
    }

    #[test]
    fn test_o2_tokenizer_alphanumeric_mix() {
        // Mix of letters and numbers without camelCase
        let tokens = token_stream_helper("test123 data456abc", CollectType::Ingest);
        assert_eq!(tokens.len(), 2);
        assert_token(&tokens[0], 0, "test123", 0, 7);
        assert_token(&tokens[1], 1, "data456abc", 8, 18);
    }

    #[test]
    fn test_o2_tokenizer_single_char_tokens() {
        let tokens = token_stream_helper("a b c", CollectType::Ingest);
        assert_eq!(tokens.len(), 3);
        assert_token(&tokens[0], 0, "a", 0, 1);
        assert_token(&tokens[1], 1, "b", 2, 3);
        assert_token(&tokens[2], 2, "c", 4, 5);
    }

    #[test]
    fn test_o2_tokenizer_special_camel_cases() {
        // "iPhone" should emit root + splits: "i", "Phone"
        let tokens = token_stream_helper("iPhone", CollectType::Ingest);
        assert_eq!(tokens.len(), 3);
        assert_token(&tokens[0], 0, "iPhone", 0, 6); // Root
        assert_token(&tokens[1], 1, "i", 0, 1);
        assert_token(&tokens[2], 2, "Phone", 1, 6);

        // "eBay" should emit root + splits: "e", "Bay"
        let tokens = token_stream_helper("eBay", CollectType::Ingest);
        assert_eq!(tokens.len(), 3);
        assert_token(&tokens[0], 0, "eBay", 0, 4); // Root
        assert_token(&tokens[1], 1, "e", 0, 1);
        assert_token(&tokens[2], 2, "Bay", 1, 4);
    }

    #[test]
    fn test_o2_tokenizer_special_camel_cases_search() {
        // Search mode - only root tokens
        let tokens = token_stream_helper("iPhone", CollectType::Search);
        assert_eq!(tokens.len(), 1); // Only root
        assert_token(&tokens[0], 0, "iPhone", 0, 6);

        let tokens = token_stream_helper("eBay", CollectType::Search);
        assert_eq!(tokens.len(), 1); // Only root
        assert_token(&tokens[0], 0, "eBay", 0, 4);
    }

    #[test]
    fn test_o2_tokenizer_camel_case_short() {
        let body = "U8iI34Vi";
        let tokens = token_stream_helper(body, CollectType::Ingest);
        assert_eq!(tokens.len(), 4);
        assert_token(&tokens[0], 0, "U8iI34Vi", 0, 8);
        assert_token(&tokens[1], 1, "U8i", 0, 3);
        assert_token(&tokens[2], 2, "I34", 3, 6);
        assert_token(&tokens[3], 3, "Vi", 6, 8);
    }

    #[test]
    fn test_o2_tokenizer_camel_case_short_search() {
        let body = "U8iI34Vi";
        let tokens = token_stream_helper(body, CollectType::Search);
        assert_eq!(tokens.len(), 1); // Only root token
        assert_token(&tokens[0], 0, "U8iI34Vi", 0, 8);
    }

    #[test]
    fn test_o2_tokenizer_camel_case_then_non_ascii() {
        // camelCase token directly followed by a non-ASCII delimiter:
        // emits root + splits + the non-ASCII char, then continues with the next char.
        let tokens = token_stream_helper("CamelCase中文", CollectType::Ingest);
        assert_eq!(tokens.len(), 5);
        assert_token(&tokens[0], 0, "CamelCase", 0, 9);
        assert_token(&tokens[1], 1, "Camel", 0, 5);
        assert_token(&tokens[2], 2, "Case", 5, 9);
        assert_token(&tokens[3], 3, "中", 9, 12);
        assert_token(&tokens[4], 4, "文", 12, 15);
    }

    #[test]
    fn test_o2_tokenizer_camel_case_then_non_ascii_search() {
        // Search mode drops the splits but still flushes the buffered non-ASCII delimiter
        // with the correct offset (buffer_offset is set to offset_to of the root token).
        let tokens = token_stream_helper("CamelCase中文", CollectType::Search);
        assert_eq!(tokens.len(), 3);
        assert_token(&tokens[0], 0, "CamelCase", 0, 9);
        assert_token(&tokens[1], 1, "中", 9, 12);
        assert_token(&tokens[2], 2, "文", 12, 15);
    }

    #[test]
    fn test_o2_tokenizer_acronym_then_non_ascii() {
        // Acronym-style camelCase followed by non-ASCII, then more ASCII text.
        let tokens = token_stream_helper("HTTPSConnection中Foo", CollectType::Ingest);
        assert_eq!(tokens.len(), 5);
        assert_token(&tokens[0], 0, "HTTPSConnection", 0, 15);
        assert_token(&tokens[1], 1, "HTTPS", 0, 5);
        assert_token(&tokens[2], 2, "Connection", 5, 15);
        assert_token(&tokens[3], 3, "中", 15, 18);
        assert_token(&tokens[4], 4, "Foo", 18, 21);
    }

    #[test]
    fn test_o2_tokenizer_acronym_then_non_ascii_search() {
        let tokens = token_stream_helper("HTTPSConnection中Foo", CollectType::Search);
        assert_eq!(tokens.len(), 3);
        assert_token(&tokens[0], 0, "HTTPSConnection", 0, 15);
        assert_token(&tokens[1], 1, "中", 15, 18);
        assert_token(&tokens[2], 2, "Foo", 18, 21);
    }

    #[test]
    fn test_o2_tokenizer_acronym_then_non_ascii_then_camel_case() {
        // Acronym-style camelCase, non-ASCII delimiter, then another camelCase token:
        // both camelCase tokens emit root + splits.
        let tokens = token_stream_helper("HTTPSConnection中FooBar", CollectType::Ingest);
        assert_eq!(tokens.len(), 7);
        assert_token(&tokens[0], 0, "HTTPSConnection", 0, 15);
        assert_token(&tokens[1], 1, "HTTPS", 0, 5);
        assert_token(&tokens[2], 2, "Connection", 5, 15);
        assert_token(&tokens[3], 3, "中", 15, 18);
        assert_token(&tokens[4], 4, "FooBar", 18, 24);
        assert_token(&tokens[5], 5, "Foo", 18, 21);
        assert_token(&tokens[6], 6, "Bar", 21, 24);
    }

    #[test]
    fn test_o2_tokenizer_acronym_then_non_ascii_then_camel_case_search() {
        // Search mode drops splits for both camelCase tokens, keeps the non-ASCII delimiter.
        let tokens = token_stream_helper("HTTPSConnection中FooBar", CollectType::Search);
        assert_eq!(tokens.len(), 3);
        assert_token(&tokens[0], 0, "HTTPSConnection", 0, 15);
        assert_token(&tokens[1], 1, "中", 15, 18);
        assert_token(&tokens[2], 2, "FooBar", 18, 24);
    }

    #[test]
    fn test_o2_tokenizer_camel_case_ip() {
        let body = "192.168.1.80";
        let tokens = token_stream_helper(body, CollectType::Ingest);
        assert_eq!(tokens.len(), 4);
        assert_token(&tokens[0], 0, "192", 0, 3);
        assert_token(&tokens[1], 1, "168", 4, 7);
        assert_token(&tokens[2], 2, "1", 8, 9);
        assert_token(&tokens[3], 3, "80", 10, 12);
    }

    #[test]
    fn test_o2_tokenizer_camel_case_ip_search() {
        // IP addresses contain no camelCase, so search mode produces the same tokens as ingest.
        let body = "192.168.1.80";
        let tokens = token_stream_helper(body, CollectType::Search);
        assert_eq!(tokens.len(), 4);
        assert_token(&tokens[0], 0, "192", 0, 3);
        assert_token(&tokens[1], 1, "168", 4, 7);
        assert_token(&tokens[2], 2, "1", 8, 9);
        assert_token(&tokens[3], 3, "80", 10, 12);
    }

    #[test]
    fn test_o2_tokenizer_table_driven_equivalence() {
        type Expected<'a> = (&'a str, usize, usize);
        let cases: &[(&str, CollectType, &[Expected<'_>])] = &[
            (
                "INFO ERROR WARN HTTP GET POST UUID",
                CollectType::Ingest,
                &[
                    ("INFO", 0, 4),
                    ("ERROR", 5, 10),
                    ("WARN", 11, 15),
                    ("HTTP", 16, 20),
                    ("GET", 21, 24),
                    ("POST", 25, 29),
                    ("UUID", 30, 34),
                ],
            ),
            (
                "JSONParser parseHTTPResponse",
                CollectType::Ingest,
                &[
                    ("JSONParser", 0, 10),
                    ("JSON", 0, 4),
                    ("Parser", 4, 10),
                    ("parseHTTPResponse", 11, 28),
                    ("parse", 11, 16),
                    ("HTTP", 16, 20),
                    ("Response", 20, 28),
                ],
            ),
            (
                "JSONParser parseHTTPResponse",
                CollectType::Search,
                &[("JSONParser", 0, 10), ("parseHTTPResponse", 11, 28)],
            ),
            (
                "HTTP200 HTTP200OK A1B",
                CollectType::Ingest,
                &[
                    ("HTTP200", 0, 7),
                    ("HTTP200OK", 8, 17),
                    ("HTTP200", 8, 15),
                    ("OK", 15, 17),
                    ("A1B", 18, 21),
                    ("A1", 18, 20),
                    ("B", 20, 21),
                ],
            ),
            (
                "  --foo::bar/baz\t🔥\nINFO🚀café ",
                CollectType::Ingest,
                &[
                    ("foo", 4, 7),
                    ("bar", 9, 12),
                    ("baz", 13, 16),
                    ("INFO", 22, 26),
                    ("🚀", 26, 30),
                    ("caf", 30, 33),
                    ("é", 33, 35),
                ],
            ),
        ];

        for (input, mode, expected) in cases {
            let tokens = token_stream_helper(input, mode.clone());
            assert_eq!(tokens.len(), expected.len(), "input: {input:?}");
            for (pos, (token, &(text, from, to))) in tokens.iter().zip(*expected).enumerate() {
                assert_token(token, pos, text, from, to);
            }
        }
    }

    #[test]
    fn test_o2_tokenizer_reuses_buffer_across_streams() {
        let mut analyzer = TextAnalyzer::from(O2Tokenizer::new(CollectType::Ingest));

        for (input, expected) in [
            (
                "parseHTTPResponse",
                vec!["parseHTTPResponse", "parse", "HTTP", "Response"],
            ),
            ("INFO", vec!["INFO"]),
            ("JSONParser", vec!["JSONParser", "JSON", "Parser"]),
            ("WARN", vec!["WARN"]),
        ] {
            let mut stream = analyzer.token_stream(input);
            let mut got = Vec::new();
            stream.process(&mut |tok| got.push(tok.text.clone()));
            assert_eq!(got, expected, "input: {input:?}");
        }
    }
}
