//! The site's files, and which one an import names.

use std::collections::HashSet;

/// What an import may leave out, in the order Vite tries them.
const EXTENSIONS: [&str; 5] = ["mjs", "js", "ts", "jsx", "tsx"];

/// Every file of a site, by its path within it (no leading slash).
pub struct SiteFiles(HashSet<String>);

impl SiteFiles {
    pub fn new(paths: impl Iterator<Item = String>) -> Self {
        Self(paths.collect())
    }

    /// The file that `specifier`, written in the file at `importer`, names, found as Vite finds it:
    /// the file itself; in TypeScript, `./row.js` for `row.ts`; without its extension; or a
    /// directory's `index` file. None for a package, and for what is not in the site.
    pub fn resolve(&self, importer: &str, from_typescript: bool, specifier: &str) -> Option<String> {
        let (path, is_directory) = join(directory(importer), specifier)?;
        if !is_directory {
            if self.0.contains(&path) {
                return Some(path);
            }
            let compiled_from = if from_typescript { self.source_of(&path) } else { None };
            if let Some(found) = compiled_from.or_else(|| self.with_extension(&path)) {
                return Some(found);
            }
        }
        self.with_extension(&if path.is_empty() { "index".to_string() } else { format!("{path}/index") })
    }

    fn with_extension(&self, path: &str) -> Option<String> {
        EXTENSIONS.iter().map(|extension| format!("{path}.{extension}")).find(|path| self.0.contains(path))
    }

    /// The TypeScript file that would be compiled to `path`.
    fn source_of(&self, path: &str) -> Option<String> {
        let (stem, extension) = path.rsplit_once('.')?;
        let sources: &[&str] = match extension {
            "js" => &["ts", "tsx"],
            "jsx" => &["tsx"],
            _ => return None,
        };
        sources.iter().map(|source| format!("{stem}.{source}")).find(|path| self.0.contains(path))
    }
}

/// Where the relative `specifier` leads from `directory`, and whether it can only be a directory.
/// None for a specifier that is not relative, or that leads out of the site.
fn join(directory: &str, specifier: &str) -> Option<(String, bool)> {
    if !(matches!(specifier, "." | "..") || specifier.starts_with("./") || specifier.starts_with("../")) {
        return None;
    }
    let mut parts: Vec<&str> = directory.split('/').filter(|part| !part.is_empty()).collect();
    for part in specifier.split('/') {
        match part {
            "" | "." => {}
            ".." => drop(parts.pop()?),
            _ => parts.push(part),
        }
    }
    Some((parts.join("/"), matches!(specifier.rsplit('/').next(), Some("" | "." | ".."))))
}

/// How the file at `importer` has to write its import of `target` for a browser to load it:
/// `specifier` itself where that works, as a URL relative to the importer's.
pub fn browser_specifier(importer: &str, specifier: &str, target: &str) -> String {
    // A browser reads `?`, `#`, `%` and `\` in a specifier as parts of a URL, and keeps `//`.
    let is_plain = !specifier.contains(['?', '#', '%', '\\']) && !specifier.contains("//");
    if is_plain && join(directory(importer), specifier).is_some_and(|(path, _)| path == target) {
        return specifier.to_string();
    }
    let from: Vec<&str> = directory(importer).split('/').filter(|part| !part.is_empty()).collect();
    let to: Vec<&str> = target.split('/').collect();
    let shared = from.iter().zip(&to[..to.len() - 1]).take_while(|(a, b)| a == b).count();
    let up = "../".repeat(from.len() - shared);
    let path = to[shared..].join("/").replace('%', "%25").replace('?', "%3F").replace('#', "%23").replace('\\', "%5C");
    format!("{}{path}", if up.is_empty() { "./" } else { &up })
}

fn directory(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(directory, _)| directory)
}

pub fn file_name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// The extension of the file at `path`, without its dot; empty when it has none.
pub fn extension(path: &str) -> &str {
    file_name(path).rsplit_once('.').map_or("", |(_, extension)| extension)
}
