//! Documents in MDX (Markdown with components, imports and expressions), as the JSX that says the same.

use satteri_arena::mdx_types::{Message, Place};
use satteri_mdxjs::Options;
use satteri_parser::{MDX_OPTIONS, Options as Syntax};

use super::SiteError;
use crate::position::{Position, Positions};

/// Has `useMDXComponents`, which says what the document's headings, tables, code and so on are shown as.
const COMPONENTS: &str = "flamingo/mdx";

pub struct Document<'s> {
    source: &'s str,
    /// A module that exports the document as its default component, next to what the document itself exports.
    pub jsx: String,
}

impl<'s> Document<'s> {
    /// `source` with GitHub's Markdown: tables, task lists and footnotes. YAML at its top is no part
    /// of the text.
    pub fn parse(source: &'s str) -> Result<Self, SiteError> {
        let syntax = MDX_OPTIONS | Syntax::ENABLE_FOOTNOTES | Syntax::ENABLE_YAML_STYLE_METADATA_BLOCKS;
        let options = Options { jsx: true, provider_import_source: Some(COMPONENTS.into()), ..Options::default() };
        match satteri_mdxjs::compile(source, &options, syntax) {
            Ok(jsx) => Ok(Self { source, jsx }),
            Err(message) => Err(describe(source, message)),
        }
    }

    /// Where the document has what is at `place` in the JSX. Only imports are looked for, as nearly
    /// every error is of one: by the name in its quotes. Anything else is at the top.
    pub fn origin(&self, place: Position) -> Position {
        self.quoted_at(place).and_then(|name| {
            let offset = ['"', '\''].iter().filter_map(|quote| self.source.find(&format!("{quote}{name}{quote}"))).min()?;
            Some(Positions::new(self.source).at(offset))
        }).unwrap_or(Position::START)
    }

    /// The text in the quotes that open at `place` in the JSX.
    fn quoted_at(&self, place: Position) -> Option<&str> {
        let line = self.jsx.split('\n').nth(place.line as usize - 1)?;
        let (start, quote) = line.char_indices().nth(place.column as usize - 1).filter(|(_, c)| matches!(c, '"' | '\''))?;
        line[start + 1..].split(quote).next()
    }
}

fn describe(source: &str, message: Message) -> SiteError {
    let offset = match message.place.as_deref() {
        Some(Place::Point(point)) => point.offset,
        Some(Place::Position(position)) => position.start.offset,
        None => 0,
    };
    let reason = message.reason.strip_prefix("Could not parse expression with oxc: ").unwrap_or(&message.reason);
    SiteError { position: Positions::new(source).at(offset), message: reason.to_string() }
}
