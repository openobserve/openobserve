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

use std::{
    env, fs,
    io::Write,
    path::{Path, PathBuf},
    sync::{
        Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    thread,
};

use flate2::{Compression, write::GzEncoder};

fn main() {
    let manifest_dir = env!("CARGO_MANIFEST_DIR");
    println!("cargo:rerun-if-changed={manifest_dir}/src/lib.rs");

    // Read the embed folder from the `#[folder = "..."]` attribute in lib.rs
    // instead of hardcoding it: e2e workflows rewrite that attribute to a
    // path outside the repo, and this keeps the tracking in sync.
    let lib = fs::read_to_string(format!("{manifest_dir}/src/lib.rs"))
        .expect("failed to read src/lib.rs");
    let folder = lib
        .split("#[folder = \"")
        .nth(1)
        .and_then(|rest| rest.split('"').next())
        .expect("no #[folder = \"...\"] attribute found in src/lib.rs");
    let dist = Path::new(manifest_dir).join(folder);

    // The RustEmbed derive has no file tracking of its own, so without this
    // a rebuilt web/dist would silently ship stale embedded assets.
    println!("cargo:rerun-if-changed={}", dist.display());

    // A wrong or missing folder embeds zero assets and only fails at runtime
    // with a blank UI (openobserve/openobserve#13197).
    if !dist.join("index.html").is_file() {
        println!(
            "cargo:warning={} does not contain index.html; the binary will serve an empty web UI",
            dist.display()
        );
    }

    // With debug assertions the UI is read from disk at runtime, so there is nothing to embed.
    if env::var_os("CARGO_CFG_DEBUG_ASSERTIONS").is_none() {
        embed_compressed(&dist);
    }
}

/// Writes `assets.rs`: every UI file, sorted by path, gzipped when that saves space.
fn embed_compressed(dist: &Path) {
    let out = PathBuf::from(env::var_os("OUT_DIR").expect("OUT_DIR is set by cargo"));
    let store = out.join("ui");
    if store.exists() {
        fs::remove_dir_all(&store).expect("failed to clear old UI files");
    }
    fs::create_dir_all(&store).expect("failed to create the UI folder");

    let mut files = Vec::new();
    list_files(dist, &mut files);

    let next = AtomicUsize::new(0);
    let rows = Mutex::new(Vec::with_capacity(files.len()));
    let workers = thread::available_parallelism().map_or(1, |n| n.get());
    thread::scope(|scope| {
        for _ in 0..workers {
            scope.spawn(|| {
                loop {
                    let index = next.fetch_add(1, Ordering::Relaxed);
                    let Some(file) = files.get(index) else { break };
                    let name = file
                        .strip_prefix(dist)
                        .expect("listed under dist")
                        .to_str()
                        .expect("UI file names are UTF-8")
                        .replace('\\', "/");
                    let raw = fs::read(file).expect("failed to read a UI file");
                    // The server rewrites the base href inside HTML, so HTML stays plain.
                    let packed = (!name.ends_with(".html"))
                        .then(|| gzip(&raw))
                        .filter(|gz| gz.len() * 100 < raw.len() * 95);
                    let gzipped = packed.is_some();
                    let stored = store.join(index.to_string());
                    fs::write(&stored, packed.unwrap_or(raw)).expect("failed to store a UI file");
                    rows.lock().unwrap().push((name, gzipped, stored));
                }
            });
        }
    });

    let mut rows = rows.into_inner().unwrap();
    // `asset()` finds a file by binary search.
    rows.sort();
    let mut table = String::from("&[\n");
    for (name, gzipped, stored) in rows {
        let stored = stored.to_str().expect("OUT_DIR is UTF-8");
        table.push_str(&format!(
            "({name:?}, Asset {{ gzipped: {gzipped}, data: include_bytes!({stored:?}) }}),\n"
        ));
    }
    table.push(']');
    fs::write(out.join("assets.rs"), table).expect("failed to write assets.rs");
}

fn list_files(dir: &Path, files: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries {
        let path = entry.expect("failed to list the UI folder").path();
        if path.is_dir() {
            list_files(&path, files);
        } else {
            files.push(path);
        }
    }
}

fn gzip(raw: &[u8]) -> Vec<u8> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::best());
    encoder.write_all(raw).expect("failed to gzip a UI file");
    encoder.finish().expect("failed to gzip a UI file")
}
