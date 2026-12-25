//! React Compiler: components and hooks remember what they made until what it was made from changes,
//! so that nobody has to write `useMemo`, `useCallback` or `memo`.

use oxc_allocator::Allocator;
use oxc_ast::ast::Program;
use oxc_react_compiler::{CompileOutput, CompileResult, PluginOptions, compile};
use oxc_semantic::Semantic;

/// What compiled components import, beside the JSX runtime.
pub const RUNTIME: &str = "react/compiler-runtime";

/// The components and hooks of `program`, compiled, to put in place of those it has; `None` when there
/// are none. `program` is as it was parsed, and `semantic` has its nodes. A component that React Compiler
/// cannot compile, or that breaks React's rules, is left as written: it works as before, so it is no error.
pub fn memoize<'a>(program: &Program<'a>, semantic: &Semantic<'_>, allocator: &'a Allocator) -> Option<CompileOutput<'a>> {
    match compile(program, semantic, allocator, PluginOptions::default()) {
        CompileResult::Success { output, .. } => output.map(|output| *output),
        CompileResult::Fatal { .. } => None,
    }
}
