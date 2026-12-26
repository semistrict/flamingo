//! Flamingo's code compiler, with oxc, for wasm: TypeScript to JavaScript (types erased, never
//! checked). This file is what JavaScript calls, and `module` compiles a module (`code_execute` code,
//! stored bindings).

mod js;
mod module;
mod position;

use wasm_bindgen::prelude::*;

use crate::js::{object, set, strings};

/// Errors reported of one module. Finding the place of each takes time, and nobody fixes more at once.
const MAX_ERRORS: usize = 50;

/// `source` (TypeScript; JavaScript is TypeScript too) as JavaScript, or why it does not compile:
/// `{ ok: true, js, declarations?, warnings? }` or `{ ok: false, errors }`. With `declarations`,
/// also its declarations (`.d.ts`) and what they could not express exactly (`warnings`). Each
/// message is `line:column: message`.
#[wasm_bindgen]
pub fn compile(source: &str, declarations: bool) -> JsValue {
    match module::compile(source, declarations) {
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
