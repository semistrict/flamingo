//! Places in a source, as people read them.

use oxc_diagnostics::OxcDiagnostic;

/// A line and column, from 1. The column counts characters.
#[derive(Clone, Copy)]
pub struct Position {
    pub line: u32,
    pub column: u32,
}

impl Position {
    pub const START: Self = Self { line: 1, column: 1 };

    /// Where the byte at `offset` of `source` is.
    pub fn at(source: &str, offset: usize) -> Self {
        let before = &source[..offset.min(source.len())];
        let line = before.matches('\n').count() + 1;
        let column = before.rsplit('\n').next().unwrap_or("").chars().count() + 1;
        Self { line: line as u32, column: column as u32 }
    }

    /// Where `diagnostic` says the problem is, if it does.
    pub fn of(source: &str, diagnostic: &OxcDiagnostic) -> Option<Self> {
        diagnostic.labels.first().map(|label| Self::at(source, label.offset() as usize))
    }
}
