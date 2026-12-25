//! The modules of a site's app: JSX, TypeScript and MDX to the JavaScript a browser loads from the same
//! path. Nothing is bundled, so what a browser cannot import as it is written is rewritten here:
//! files named without their extension, stylesheets, and images.

mod files;
mod imports;
mod later;
mod mdx;
mod memoize;

use oxc_allocator::Allocator;
use oxc_ast::ast::{Program, Statement};
use oxc_codegen::Codegen;
use oxc_diagnostics::OxcDiagnostic;
use oxc_parser::Parser;
use oxc_semantic::SemanticBuilder;
use oxc_span::SourceType;
use oxc_transformer::{TransformOptions, Transformer};

pub use files::SiteFiles;
pub use imports::Import;

use crate::MAX_ERRORS;
use crate::position::{Position, Positions};

pub struct SiteModule {
    pub js: String,
    pub imports: Vec<Import>,
    pub has_default_export: bool,
}

pub struct SiteError {
    pub position: Position,
    pub message: String,
}

/// What a module is written in, by its extension.
#[derive(Clone, Copy, PartialEq)]
enum Language {
    /// `.jsx`. Types are erased from it too, but there an import nothing uses is no type: it stays.
    Jsx,
    /// `.tsx`.
    Tsx,
    /// `.ts`: no JSX, and `<string>x` is a cast.
    TypeScript,
    /// Anything else: JavaScript, served as it is written and read here only for its imports.
    JavaScript,
}

impl Language {
    fn of(path: &str) -> Self {
        match files::extension(path) {
            "jsx" => Self::Jsx,
            "tsx" => Self::Tsx,
            "ts" => Self::TypeScript,
            _ => Self::JavaScript,
        }
    }

    fn source_type(self) -> SourceType {
        match self {
            Self::Jsx | Self::Tsx => SourceType::tsx(),
            Self::TypeScript => SourceType::ts(),
            Self::JavaScript => SourceType::mjs(),
        }
    }

    fn is_typescript(self) -> bool {
        matches!(self, Self::Tsx | Self::TypeScript)
    }

    /// The same language with JSX, and its extension, for one that has none.
    fn with_jsx(self) -> Option<(SourceType, &'static str)> {
        match self {
            Self::Jsx | Self::Tsx => None,
            Self::TypeScript => Some((SourceType::tsx(), "tsx")),
            Self::JavaScript => Some((SourceType::jsx(), "jsx")),
        }
    }
}

/// The module or document at `path`, one of the site's `files`, compiled.
pub fn compile(path: &str, source: &str, files: &SiteFiles) -> Result<SiteModule, Vec<SiteError>> {
    let source = source.strip_prefix('\u{feff}').unwrap_or(source);
    if files::extension(path) != "mdx" {
        return compile_module(path, source, Language::of(path), files);
    }
    let document = mdx::Document::parse(source).map_err(|error| vec![error])?;
    match compile_module(path, &document.jsx, Language::Jsx, files) {
        Ok(module) => {
            let imports = module.imports.into_iter().map(|import| Import { position: document.origin(import.position), ..import }).collect();
            Ok(SiteModule { imports, ..module })
        }
        Err(errors) => Err(errors.into_iter().map(|error| SiteError { position: document.origin(error.position), ..error }).collect()),
    }
}

fn compile_module(path: &str, source: &str, language: Language, files: &SiteFiles) -> Result<SiteModule, Vec<SiteError>> {
    let allocator = Allocator::default();
    let parsed = Parser::new(&allocator, source, language.source_type()).parse();
    // Only the first: what follows a syntax error is mostly its doing.
    if let Some(first) = parsed.diagnostics.first() {
        let error = describe(source, first);
        return Err(vec![match missing_jsx(path, source, language) {
            Some(message) => SiteError { message, ..error },
            None => error,
        }]);
    }
    let mut program = parsed.program;
    if let Some(comment) = program.comments.iter().find(|comment| asks_for_classic_jsx(comment.content_span().source_text(source))) {
        let position = Positions::new(source).at(comment.span.start as usize);
        let message = "JSX is always compiled for React's JSX runtime here. Remove this @jsxRuntime comment.".into();
        return Err(vec![SiteError { position, message }]);
    }

    if language != Language::JavaScript {
        later::hide_functions_that_run_later(&mut program, &allocator);
    }
    let semantic = SemanticBuilder::new().with_check_syntax_error(true).with_build_nodes(true).build(&program);
    check(source, &semantic.diagnostics)?;
    if language != Language::JavaScript {
        let memoized = memoize::memoize(&program, &semantic.semantic, &allocator);
        let mut scoping = semantic.semantic.into_scoping();
        if let Some(memoized) = memoized {
            memoized.transform(&mut program);
            scoping = SemanticBuilder::new().build(&program).semantic.into_scoping();
        }
        // No target: types are erased, JSX becomes calls, and the rest is left as written.
        let mut options = TransformOptions::default();
        options.typescript.only_remove_type_imports = language == Language::Jsx;
        let transformed = Transformer::new(&allocator, std::path::Path::new(path), &options)
            .build_with_scoping(scoping, &mut program);
        check(source, &transformed.diagnostics)?;
    }

    let rewritten = imports::rewrite(&mut program, &allocator, imports::Module { path, source, language, files })?;
    Ok(SiteModule {
        js: match language {
            Language::JavaScript => source.to_string(),
            _ => rewritten.prelude + &Codegen::new().build(&program).code,
        },
        imports: rewritten.imports,
        has_default_export: has_default_export(&program),
    })
}

/// Whether a comment sets the JSX of its file to calls of `React.createElement`, which needs an import nobody wrote.
fn asks_for_classic_jsx(comment: &str) -> bool {
    comment.split_once("@jsxRuntime").is_some_and(|(_, runtime)| runtime.trim_start().starts_with("classic"))
}

/// What to say of a file that does not parse only because its extension does not allow JSX.
fn missing_jsx(path: &str, source: &str, language: Language) -> Option<String> {
    let (source_type, extension) = language.with_jsx()?;
    let allocator = Allocator::default();
    Parser::new(&allocator, source, source_type).parse().diagnostics.is_empty().then(|| {
        let name = files::file_name(path);
        let stem = name.rsplit_once('.').map_or(name, |(stem, _)| stem);
        format!("This file holds JSX, so its name must end in .{extension}. Rename {name} to {stem}.{extension}.")
    })
}

fn has_default_export(program: &Program) -> bool {
    program.body.iter().any(|statement| match statement {
        Statement::ExportDefaultDeclaration(_) => true,
        Statement::ExportNamedDeclaration(export) => export.specifiers.iter().any(|s| s.exported.name() == "default"),
        Statement::ExportFromDeclaration(export) => export.specifiers.iter().any(|s| s.exported.name() == "default"),
        _ => false,
    })
}

fn check<'d>(source: &str, diagnostics: impl IntoIterator<Item = &'d OxcDiagnostic>) -> Result<(), Vec<SiteError>> {
    let errors: Vec<SiteError> = diagnostics.into_iter().take(MAX_ERRORS).map(|d| describe(source, d)).collect();
    if errors.is_empty() { Ok(()) } else { Err(errors) }
}

fn describe(source: &str, diagnostic: &OxcDiagnostic) -> SiteError {
    // What is unexpected is the end of the file, or JSX text that runs to it: only that takes in
    // the white space there.
    let code_end = source.trim_end().len();
    let at_end = diagnostic.labels.first().is_some_and(|label| {
        let start = label.offset() as usize;
        start >= code_end || start + label.len() as usize > code_end
    });
    SiteError {
        position: diagnostic.labels.first().map_or(Position::START, |label| Positions::new(source).at(label.offset() as usize)),
        message: if at_end && diagnostic.message == "Unexpected token" {
            "The file ends too early: a tag, bracket or quote before this is not closed.".into()
        } else {
            diagnostic.message.to_string()
        },
    }
}
