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

//! Token counting for LLM spans that report a prompt but no usage.

use tiktoken_rs::{
    cl100k_base_singleton, o200k_base_singleton, o200k_harmony_singleton, p50k_base_singleton,
    p50k_edit_singleton, r50k_base_singleton,
    tokenizer::{Tokenizer, get_tokenizer},
};

pub fn calculate_token_count(model_name: &str, prompt: &str) -> i64 {
    let encoding = match tokenizer_for(model_name) {
        Tokenizer::O200kHarmony => o200k_harmony_singleton(),
        Tokenizer::O200kBase => o200k_base_singleton(),
        Tokenizer::Cl100kBase => cl100k_base_singleton(),
        Tokenizer::R50kBase | Tokenizer::Gpt2 => r50k_base_singleton(),
        Tokenizer::P50kBase => p50k_base_singleton(),
        Tokenizer::P50kEdit => p50k_edit_singleton(),
    };
    let tokens = encoding.encode_with_special_tokens(prompt);
    tokens.len() as i64
}

/// tiktoken-rs 0.12 maps `ft:` names to other tokenizers; stored estimates must not change with it.
fn tokenizer_for(model_name: &str) -> Tokenizer {
    const FINE_TUNED_CL100K: [&str; 4] = ["gpt-4", "gpt-3.5-turbo", "davinci-002", "babbage-002"];
    let tokenizer = match model_name.strip_prefix("ft:") {
        None => get_tokenizer(model_name),
        Some(base) if base.starts_with("gpt-4o") => None,
        Some(base) => FINE_TUNED_CL100K
            .iter()
            .any(|prefix| base.starts_with(prefix))
            .then_some(Tokenizer::Cl100kBase),
    };
    tokenizer.unwrap_or(Tokenizer::O200kBase)
}

#[cfg(test)]
mod tests {
    use tiktoken_rs::{cl100k_base, o200k_base, o200k_harmony, p50k_base, p50k_edit, r50k_base};

    use super::*;

    #[test]
    fn test_calculate_token_count_matches_owned_encoders() {
        type Owned = fn() -> anyhow::Result<tiktoken_rs::CoreBPE>;
        let models: [(&str, Owned); 8] = [
            ("gpt-oss-20b", o200k_harmony),
            ("gpt-4o", o200k_base),
            ("gpt-4", cl100k_base),
            ("text-davinci-001", r50k_base),
            ("gpt2", r50k_base),
            ("text-davinci-003", p50k_base),
            ("text-davinci-edit-001", p50k_edit),
            ("unknown-model-xyz", o200k_base),
        ];
        for (model, owned) in models {
            let owned = owned().unwrap();
            for prompt in ["", "Hello! 你好 🌍 世界", "begin<|endoftext|>end"] {
                assert_eq!(
                    calculate_token_count(model, prompt),
                    owned.encode_with_special_tokens(prompt).len() as i64,
                    "model: {model}, prompt: {prompt:?}",
                );
            }
        }
    }

    #[test]
    fn test_fine_tuned_models_keep_their_tokenizer() {
        let prompt = "Hello! 你好 🌍 世界";
        let count = |owned: tiktoken_rs::CoreBPE| owned.encode_ordinary(prompt).len() as i64;
        let (cl100k, o200k) = (count(cl100k_base().unwrap()), count(o200k_base().unwrap()));
        assert_ne!(cl100k, o200k);
        for (model, tokens) in [
            ("ft:gpt-4o:org:name:id", o200k),
            ("ft:gpt-4.1-mini-2025-04-14:org::id", cl100k),
            ("ft:gpt-4:org", cl100k),
            ("ft:gpt-3.5-turbo-0125:org", cl100k),
            ("ft:davinci-002:org", cl100k),
            ("ft:davinci:org", o200k),
            ("ft:gpt-35-turbo:org", o200k),
        ] {
            assert_eq!(
                calculate_token_count(model, prompt),
                tokens,
                "model: {model}"
            );
        }
    }

    #[test]
    fn test_long_run_of_one_character_keeps_its_count_and_does_not_take_quadratic_time() {
        for (run, tokens) in [("A", 125), (" ", 9), ("-", 16), ("\n", 63), ("  \n", 167)] {
            let prompt = run.repeat(1000 / run.len());
            assert_eq!(
                calculate_token_count("gpt-4o", &prompt),
                tokens,
                "run: {run:?}"
            );
        }
        let fastest = |len: usize| {
            let prompt = "A".repeat(len);
            let time = || {
                let started = std::time::Instant::now();
                assert_eq!(calculate_token_count("gpt-4o", &prompt), len as i64 / 8);
                started.elapsed()
            };
            (0..3).map(|_| time()).min().unwrap()
        };
        // ten times the length takes about 100 times as long when the time is quadratic
        let (short, long) = (fastest(10_000), fastest(100_000));
        assert!(
            long < short * 40,
            "{short:?} for 10 KB, {long:?} for 100 KB"
        );
    }

    #[test]
    fn test_calculate_token_count_known_model() {
        // Test with a known OpenAI model
        let prompt = "Hello, world!";
        let token_count = calculate_token_count("gpt-4", prompt);
        assert!(token_count > 0);
        // "Hello, world!" should be encoded to a few tokens
        assert!(token_count < 10);
    }

    #[test]
    fn test_calculate_token_count_unknown_model() {
        // Test with an unknown model (should fallback to o200k_base)
        let prompt = "This is a test prompt";
        let token_count = calculate_token_count("unknown-model-xyz", prompt);
        assert!(token_count > 0);
        // Should still return a valid token count using fallback encoding
    }

    #[test]
    fn test_calculate_token_count_empty_prompt() {
        // Test with empty prompt
        let token_count = calculate_token_count("gpt-4", "");
        // Empty prompt might still have some tokens (like BOS token) or be 0
        assert!(token_count >= 0);
    }

    #[test]
    fn test_calculate_token_count_long_prompt() {
        // Test with a longer prompt
        let prompt = "The quick brown fox jumps over the lazy dog. ".repeat(10);
        let token_count = calculate_token_count("gpt-4", &prompt);
        assert!(token_count > 0);
        // Longer prompt should have more tokens
        assert!(token_count > 10);
    }

    #[test]
    fn test_calculate_token_count_special_characters() {
        // Test with special characters and unicode
        let prompt = "Hello! 你好 🌍 世界";
        let token_count = calculate_token_count("gpt-4", prompt);
        assert!(token_count > 0);
    }

    #[test]
    fn test_calculate_token_count_different_models() {
        // Test that different models produce consistent results (or at least valid results)
        let prompt = "Test prompt";
        let gpt4_count = calculate_token_count("gpt-4", prompt);
        let gpt35_count = calculate_token_count("gpt-3.5-turbo", prompt);
        let claude_count = calculate_token_count("claude-3-5-sonnet", prompt);

        // All should return valid token counts
        assert!(gpt4_count > 0);
        assert!(gpt35_count > 0);
        assert!(claude_count > 0);
    }
}
