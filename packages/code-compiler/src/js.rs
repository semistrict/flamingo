//! Plain JavaScript values, from Rust's and back.

use js_sys::{Array, Object, Reflect};
use wasm_bindgen::JsValue;

pub fn object(entries: &[(&str, JsValue)]) -> Object {
    let out = Object::new();
    for (key, value) in entries {
        set(&out, key, value.clone());
    }
    out
}

pub fn set(target: &Object, key: &str, value: JsValue) {
    Reflect::set(target, &key.into(), &value).expect("setting a property of a plain object");
}

pub fn array(items: impl Iterator<Item = JsValue>) -> JsValue {
    items.collect::<Array>().into()
}

pub fn strings(items: &[String]) -> JsValue {
    array(items.iter().map(|s| JsValue::from_str(s)))
}

/// `target[key]`, a string by the caller's contract (empty when it is not).
pub fn string_property(target: &JsValue, key: &str) -> String {
    Reflect::get(target, &key.into()).ok().and_then(|value| value.as_string()).unwrap_or_default()
}
