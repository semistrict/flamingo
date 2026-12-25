//! Places in a source, as people read them.

/// A line and column, from 1. The column counts characters.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Position {
    pub line: u32,
    pub column: u32,
}

impl Position {
    pub const START: Self = Self { line: 1, column: 1 };
}

/// Finds positions in a source. It goes on from the last one, so that finding many, in the order of
/// their offsets, reads the source only once.
pub struct Positions<'s> {
    source: &'s str,
    offset: usize,
    last: Position,
}

impl<'s> Positions<'s> {
    pub fn new(source: &'s str) -> Self {
        Self { source, offset: 0, last: Position::START }
    }

    /// Where the byte at `offset` is.
    pub fn at(&mut self, offset: usize) -> Position {
        let offset = offset.min(self.source.len());
        if offset < self.offset {
            *self = Self::new(self.source);
        }
        for character in self.source[self.offset..offset].chars() {
            if character == '\n' {
                self.last = Position { line: self.last.line + 1, column: 1 };
            } else {
                self.last.column += 1;
            }
        }
        self.offset = offset;
        self.last
    }
}
