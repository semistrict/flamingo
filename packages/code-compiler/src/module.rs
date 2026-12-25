//! A module on its own (`code_execute` code, a stored binding): TypeScript to JavaScript, and its
//! declarations (as with `isolatedDeclarations`).

use oxc_allocator::Allocator;
use oxc_codegen::{Codegen, CodegenOptions, CommentOptions};
use oxc_diagnostics::OxcDiagnostic;
use oxc_isolated_declarations::{IsolatedDeclarations, IsolatedDeclarationsOptions};
use oxc_parser::Parser;
use oxc_semantic::SemanticBuilder;
use oxc_span::SourceType;
use oxc_transformer::{TransformOptions, Transformer};

use crate::MAX_ERRORS;
use crate::position::{Position, Positions};

pub struct Compiled {
    pub js: String,
    /// The declarations, and what they could not express exactly.
    pub declarations: Option<(String, Vec<String>)>,
}

pub fn compile(source: &str, with_declarations: bool) -> Result<Compiled, Vec<String>> {
    let allocator = Allocator::default();
    let parsed = Parser::new(&allocator, source, SourceType::ts()).parse();
    check(source, &parsed.diagnostics)?;
    let mut program = parsed.program;

    // Declarations come from the module as written, before its types are erased.
    let declarations = with_declarations.then(|| {
        let ret = IsolatedDeclarations::new(&allocator, IsolatedDeclarationsOptions { strip_internal: false }).build(&program);
        let dts = Codegen::new()
            .with_options(CodegenOptions {
                comments: CommentOptions { jsdoc: true, ..CommentOptions::disabled() },
                ..CodegenOptions::default()
            })
            .build(&ret.program)
            .code;
        (dts, describe(source, &ret.diagnostics))
    });

    let semantic = SemanticBuilder::new().with_check_syntax_error(true).build(&program);
    check(source, &semantic.diagnostics)?;
    // No target: types are erased, and the JavaScript is left as written.
    let transformed = Transformer::new(&allocator, std::path::Path::new("module.ts"), &TransformOptions::default())
        .build_with_scoping(semantic.semantic.into_scoping(), &mut program);
    check(source, &transformed.diagnostics)?;
    Ok(Compiled { js: Codegen::new().build(&program).code, declarations })
}

fn check<'d>(source: &str, diagnostics: impl IntoIterator<Item = &'d OxcDiagnostic>) -> Result<(), Vec<String>> {
    let errors = describe(source, diagnostics);
    if errors.is_empty() { Ok(()) } else { Err(errors) }
}

/// `line:column: message` of each, up to a number nobody reads to the end of.
fn describe<'d>(source: &str, diagnostics: impl IntoIterator<Item = &'d OxcDiagnostic>) -> Vec<String> {
    let mut positions = Positions::new(source);
    let describe = |diagnostic: &OxcDiagnostic| match diagnostic.labels.first() {
        Some(label) => {
            let Position { line, column } = positions.at(label.offset() as usize);
            format!("{line}:{column}: {}", diagnostic.message)
        }
        None => diagnostic.message.to_string(),
    };
    diagnostics.into_iter().take(MAX_ERRORS).map(describe).collect()
}
