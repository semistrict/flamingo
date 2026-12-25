//! Functions that a hook is given, or gives back, and that run later if they run at all.
//!
//! React Compiler takes them to run each time the component renders, as those of `useEffect` do. What
//! such a function reads would then be there while rendering too, so it is read then, to see whether the
//! function has to be made again: for `useAction(() => remove(open.id))`, `open.id` is, and a component
//! whose `open` is null until something is chosen fails before it shows anything. A cast hides from
//! React Compiler which function it is, but nothing else: it then compares `open`. Casts are gone with
//! the types.

use std::mem::replace;

use oxc_allocator::{Allocator, TakeIn};
use oxc_ast::ast::{ArrowFunctionExpression, BindingPattern, CallExpression, Expression, Function, Program, ReturnStatement, TSType, VariableDeclarator};
use oxc_ast::builder::AstBuilder;
use oxc_ast_visit::{VisitJsMut, walk_js_mut::{walk_arrow_function_expression, walk_call_expression, walk_function, walk_return_statement, walk_variable_declarator}};
use oxc_semantic::ScopeFlags;
use oxc_span::GetSpan;

/// React's hooks that do run what they are given, whenever the component has rendered.
const RUN_ALWAYS: [&str; 5] = ["useEffect", "useLayoutEffect", "useInsertionEffect", "useMemo", "useCallback"];

/// Casts such functions in `program`.
pub fn hide_functions_that_run_later<'a>(program: &mut Program<'a>, allocator: &'a Allocator) {
    Hider { allocator, builder: AstBuilder::new(allocator), names_hook: false, in_hook: false }.visit_program(program);
}

struct Hider<'a> {
    allocator: &'a Allocator,
    builder: AstBuilder<'a>,
    /// The function that comes next is the value of a variable with the name of a hook.
    names_hook: bool,
    /// The innermost function is a hook.
    in_hook: bool,
}

impl<'a> VisitJsMut<'a> for Hider<'a> {
    fn visit_call_expression(&mut self, call: &mut CallExpression<'a>) {
        walk_call_expression(self, call);
        let name = match &call.callee {
            Expression::Identifier(callee) => callee.name.as_str(),
            Expression::StaticMemberExpression(callee) => callee.property.name.as_str(),
            _ => return,
        };
        if is_hook(name) && !RUN_ALWAYS.contains(&name) {
            call.arguments.iter_mut().filter_map(|argument| argument.as_expression_mut()).for_each(|argument| self.hide(argument));
        }
    }

    fn visit_return_statement(&mut self, statement: &mut ReturnStatement<'a>) {
        walk_return_statement(self, statement);
        if self.in_hook && let Some(value) = &mut statement.argument {
            self.hide(value);
        }
    }

    fn visit_variable_declarator(&mut self, variable: &mut VariableDeclarator<'a>) {
        self.names_hook = matches!(&variable.id, BindingPattern::BindingIdentifier(id) if is_hook(&id.name))
            && matches!(&variable.init, Some(Expression::ArrowFunctionExpression(_) | Expression::FunctionExpression(_)));
        walk_variable_declarator(self, variable);
    }

    fn visit_function(&mut self, function: &mut Function<'a>, flags: ScopeFlags) {
        let names_hook = replace(&mut self.names_hook, false);
        let outside = replace(&mut self.in_hook, names_hook || function.id.as_ref().is_some_and(|id| is_hook(&id.name)));
        walk_function(self, function, flags);
        self.in_hook = outside;
    }

    fn visit_arrow_function_expression(&mut self, function: &mut ArrowFunctionExpression<'a>) {
        let names_hook = replace(&mut self.names_hook, false);
        let outside = replace(&mut self.in_hook, names_hook);
        walk_arrow_function_expression(self, function);
        if names_hook && let Some(value) = function.body.as_expression_mut() {
            self.hide(value);
        }
        self.in_hook = outside;
    }
}

impl<'a> Hider<'a> {
    /// Casts `expression` if it is a function, or a name, which may be one's.
    fn hide(&self, expression: &mut Expression<'a>) {
        if matches!(expression, Expression::ArrowFunctionExpression(_) | Expression::FunctionExpression(_) | Expression::Identifier(_)) {
            let span = expression.span();
            let hidden = expression.take_in(&self.allocator);
            *expression = Expression::new_ts_as_expression(span, hidden, TSType::new_ts_unknown_keyword(span, &self.builder), &self.builder);
        }
    }
}

fn is_hook(name: &str) -> bool {
    name.strip_prefix("use").is_some_and(|rest| rest.starts_with(|first: char| first.is_ascii_uppercase() || first.is_ascii_digit()))
}
