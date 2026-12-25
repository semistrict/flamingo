//! Flamingo's code compiler, with oxc, for wasm: TypeScript and JSX to JavaScript (types erased,
//! never checked). This file is what JavaScript calls. `module` compiles a module on its own
//! (`code_execute` code, stored bindings), and `site` the modules of a site's app.

mod js;
mod module;
mod position;
mod site;

use js_sys::Array;
use wasm_bindgen::prelude::*;

use crate::js::{array, object, set, string_property, strings};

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

/// `files` (`{ path, source }[]`), modules of the site whose files are `all_paths`, each as the
/// JavaScript to serve at its path: `{ modules, errors }`, the `CompiledSite` of
/// `@flamingo/protocol`. A file with an error has no module; the others compile all the same.
/// (Taken by value: for two references, wasm-bindgen emits `table.fill`, which older wasm-opts,
/// such as 116, cannot read.)
#[wasm_bindgen(js_name = compileSite)]
pub fn compile_site(files: Array, all_paths: Array) -> JsValue {
    let site = site::SiteFiles::new(all_paths.iter().filter_map(|path| path.as_string()));
    let (modules, errors) = (Array::new(), Array::new());
    for file in files.iter() {
        let path = string_property(&file, "path");
        match site::compile(&path, &string_property(&file, "source"), &site) {
            Ok(module) => modules.push(&object(&[
                ("path", path.into()),
                ("js", module.js.into()),
                ("imports", array(module.imports.iter().map(import))),
                ("hasDefaultExport", module.has_default_export.into()),
            ])),
            Err(found) => found.into_iter().fold(0, |_, error| {
                errors.push(&object(&[
                    ("path", path.as_str().into()),
                    ("line", error.position.line.into()),
                    ("column", error.position.column.into()),
                    ("message", error.message.into()),
                ]))
            }),
        };
    }
    object(&[("modules", modules.into()), ("errors", errors.into())]).into()
}

fn import(import: &site::Import) -> JsValue {
    object(&[
        ("specifier", import.specifier.as_str().into()),
        ("kind", import.kind.name().into()),
        ("resolved", import.resolved.as_deref().map_or(JsValue::NULL, JsValue::from_str)),
        ("line", import.position.line.into()),
        ("column", import.position.column.into()),
    ])
    .into()
}
