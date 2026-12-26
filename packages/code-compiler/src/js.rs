//! Plain JavaScript values, from Rust's.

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

pub fn strings(items: &[String]) -> JsValue {
    items.iter().map(|item| JsValue::from_str(item)).collect::<Array>().into()
}
