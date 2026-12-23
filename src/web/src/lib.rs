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

//! Embeds the built web UI (`web/dist`) into the binary.
//!
//! This lives in its own leaf crate so the expensive embed + compression
//! macro expansion only re-runs when `web/dist` changes, not on every
//! rebuild of the API crate.
//!
//! For that to hold, the dependency list here must stay small and stable:
//! anything this crate depends on drags the ~50MB embed through LLVM again
//! whenever it changes. `config` in particular used to be a dependency, which
//! meant every `config` edit paid the embed cost. Config values the UI routes
//! need are passed in as arguments instead — see [`ui_routes`].

use std::borrow::Cow;

// Cargo reports the crate as unused in release builds without this.
#[cfg(not(debug_assertions))]
use rust_embed_for_web as _;

mod ui;

pub use ui::ui_routes;

/// One UI file as the server holds it.
pub(crate) struct UiFile {
    pub gzipped: bool,
    pub data: Cow<'static, [u8]>,
}

// Read from disk at runtime, so a rebuilt web/dist shows without recompiling.
#[cfg(debug_assertions)]
#[derive(rust_embed_for_web::RustEmbed)]
#[folder = "../../web/dist/"]
#[allow_missing = true]
#[gzip = false]
#[br = false]
struct WebAssets;

#[cfg(not(debug_assertions))]
struct Asset {
    gzipped: bool,
    data: &'static [u8],
}

// build.rs writes this table from the folder named in the attribute above.
#[cfg(not(debug_assertions))]
static ASSETS: &[(&str, Asset)] = include!(concat!(env!("OUT_DIR"), "/assets.rs"));

#[cfg(debug_assertions)]
pub(crate) fn asset(path: &str) -> Option<UiFile> {
    use rust_embed_for_web::EmbedableFile;

    WebAssets::get(path).map(|file| UiFile {
        gzipped: false,
        data: Cow::Owned(file.data().to_vec()),
    })
}

#[cfg(not(debug_assertions))]
pub(crate) fn asset(path: &str) -> Option<UiFile> {
    let index = ASSETS
        .binary_search_by(|(name, _)| (*name).cmp(path))
        .ok()?;
    let asset = &ASSETS[index].1;
    Some(UiFile {
        gzipped: asset.gzipped,
        data: Cow::Borrowed(asset.data),
    })
}
