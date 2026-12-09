//! Flamingo's code compiler: TypeScript to JavaScript (types erased, never checked) and a module's
//! declarations (as with `isolatedDeclarations`), with oxc, for wasm.

use js_sys::{Array, Object, Reflect};
use oxc_allocator::Allocator;
use oxc_codegen::{Codegen, CodegenOptions, CommentOptions};
use oxc_diagnostics::OxcDiagnostic;
use oxc_isolated_declarations::{IsolatedDeclarations, IsolatedDeclarationsOptions};
use oxc_parser::Parser;
use oxc_semantic::SemanticBuilder;
use oxc_span::SourceType;
use oxc_transformer::{TransformOptions, Transformer};
use wasm_bindgen::prelude::*;

/// `source` (TypeScript; JavaScript is TypeScript too) as JavaScript, or why it does not compile:
/// `{ ok: true, js, declarations?, warnings? }` or `{ ok: false, errors }`. With `declarations`,
/// also its declarations (`.d.ts`) and what they could not express exactly (`warnings`). Each
/// message is `line:column: message`.
#[wasm_bindgen]
pub fn compile(source: &str, declarations: bool) -> JsValue {
    match compile_module(source, declarations) {
        Ok(compiled) => {
            let out = object(&[("ok", JsValue::TRUE), ("js", compiled.js.into())]);
            if let Some((dts, warnings)) = compiled.declarations {
                set(&out, "declarations", dts.into());
                set(&out, "warnings", strings(&warnings));
            }
            out.into()
        }
        Err(errors) => object(&[("ok", JsValue::FALSE), ("errors", strings(&errors))]).into(),
    }
}

struct Compiled {
    js: String,
    declarations: Option<(String, Vec<String>)>,
}

fn compile_module(source: &str, with_declarations: bool) -> Result<Compiled, Vec<String>> {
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
        (dts, ret.diagnostics.iter().map(|d| describe(source, d)).collect())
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
    let errors: Vec<String> = diagnostics.into_iter().map(|d| describe(source, d)).collect();
    if errors.is_empty() { Ok(()) } else { Err(errors) }
}

/// `line:column: message` (1-based; the column counts characters).
fn describe(source: &str, diagnostic: &OxcDiagnostic) -> String {
    let Some(label) = diagnostic.labels.first() else {
        return diagnostic.message.to_string();
    };
    let before = &source[..(label.offset() as usize).min(source.len())];
    let line = before.matches('\n').count() + 1;
    let column = before.rsplit('\n').next().unwrap_or("").chars().count() + 1;
    format!("{line}:{column}: {}", diagnostic.message)
}

fn object(entries: &[(&str, JsValue)]) -> Object {
    let out = Object::new();
    for (key, value) in entries {
        set(&out, key, value.clone());
    }
    out
}

fn set(target: &Object, key: &str, value: JsValue) {
    Reflect::set(target, &key.into(), &value).expect("setting a property of a plain object");
}

fn strings(items: &[String]) -> JsValue {
    items.iter().map(|s| JsValue::from_str(s)).collect::<Array>().into()
}
