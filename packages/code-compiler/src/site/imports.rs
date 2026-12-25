//! A module's imports, once its types are erased: which files they name, and what a browser needs
//! in their place where it cannot load them as they are written.

use oxc_allocator::Allocator;
use oxc_ast::ast::{CallExpression, Decorator, Expression, ImportDeclarationSpecifier, ImportExpression, Program, Statement, StringLiteral};
use oxc_ast_visit::{VisitJsMut, walk_js_mut::{walk_call_expression, walk_decorator, walk_import_expression}};
use oxc_span::GetSpan;
use oxc_str::JSStr;

use super::files::{SiteFiles, browser_specifier, extension, file_name};
use super::{Language, SiteError, memoize};
use crate::MAX_ERRORS;
use crate::position::{Position, Positions};

/// Stylesheets a browser cannot read until something has turned them into CSS.
const PREPROCESSED: [&str; 4] = ["less", "sass", "scss", "styl"];

/// Files imported as their URL: the ones Vite treats so, and models, which it is told of when a site is ejected.
const ASSETS: [&str; 35] = [
    "apng", "avif", "bmp", "cur", "gif", "ico", "jfif", "jpeg", "jpg", "jxl", "pjp", "pjpeg", "png", "svg", "webp",
    "aac", "flac", "m4a", "mov", "mp3", "mp4", "ogg", "opus", "vtt", "wav", "webm",
    "eot", "otf", "ttf", "woff", "woff2",
    "pdf", "txt", "webmanifest",
    "glb",
];

#[derive(Clone, Copy, PartialEq)]
pub enum ImportKind {
    Static,
    Dynamic,
    Css,
    Asset,
}

impl ImportKind {
    pub fn name(self) -> &'static str {
        match self {
            Self::Static => "static",
            Self::Dynamic => "dynamic",
            Self::Css => "css",
            Self::Asset => "asset",
        }
    }
}

/// An import as `ModuleImport` of `@flamingo/protocol` describes it.
pub struct Import {
    pub specifier: String,
    pub kind: ImportKind,
    pub resolved: Option<String>,
    pub position: Position,
}

/// The module whose imports these are.
#[derive(Clone, Copy)]
pub struct Module<'s> {
    pub path: &'s str,
    pub source: &'s str,
    pub language: Language,
    pub files: &'s SiteFiles,
}

pub struct Rewritten {
    /// In the order they are written.
    pub imports: Vec<Import>,
    /// JavaScript that goes before the module's own: the URLs of the files it imports.
    pub prelude: String,
}

/// Lists `module`'s imports and makes them ones a browser can load, in `program`: files by their
/// full name, no stylesheets (the page links them), and other files as constants in the prelude.
/// JavaScript that is served as it is written has to import that way itself.
pub fn rewrite<'a>(program: &mut Program<'a>, allocator: &'a Allocator, module: Module) -> Result<Rewritten, Vec<SiteError>> {
    let mut rewriter = Rewriter { module, allocator, imports: Vec::new(), prelude: String::new(), errors: Vec::new() };
    program.body.retain_mut(|statement| rewriter.statement(statement));
    rewriter.visit_program(program);

    let mut positions = Positions::new(module.source);
    let Rewriter { mut imports, prelude, mut errors, .. } = rewriter;
    if !errors.is_empty() {
        errors.sort_by_key(|(offset, _)| *offset);
        errors.truncate(MAX_ERRORS);
        return Err(errors.into_iter().map(|(offset, message)| SiteError { position: positions.at(offset), message }).collect());
    }
    imports.sort_by_key(|(offset, _)| *offset);
    let imports = imports.into_iter().map(|(offset, import)| Import { position: positions.at(offset), ..import }).collect();
    Ok(Rewritten { imports, prelude })
}

/// What an import takes from the file it names.
enum Form<'n> {
    /// `import "./a"`
    Nothing,
    /// `import name from "./a"`
    Default(&'n str),
    /// Named exports, all of them, or an export from the file.
    Names,
    /// `import("./a")`
    Dynamic,
}

/// Collects imports and errors with their offsets in the source.
struct Rewriter<'a, 's> {
    module: Module<'s>,
    allocator: &'a Allocator,
    /// Their positions are found at the end, all at once.
    imports: Vec<(usize, Import)>,
    prelude: String,
    errors: Vec<(usize, String)>,
}

impl<'a> VisitJsMut<'a> for Rewriter<'a, '_> {
    fn visit_import_expression(&mut self, import: &mut ImportExpression<'a>) {
        if let Expression::StringLiteral(source) = &mut import.source {
            self.import(source, Form::Dynamic);
        } else {
            let offset = import.source.span().start as usize;
            self.error(offset, "import() needs the file's name as a plain string, such as import('./page.jsx').".into());
        }
        walk_import_expression(self, import);
    }

    fn visit_decorator(&mut self, decorator: &mut Decorator<'a>) {
        self.error(decorator.span.start as usize, "Browsers do not have decorators yet. Call the function yourself instead.".into());
        walk_decorator(self, decorator);
    }

    fn visit_call_expression(&mut self, call: &mut CallExpression<'a>) {
        // JavaScript served as it is written may ask whether there is a `require` before it calls it.
        if self.module.language != Language::JavaScript && call.callee.is_specific_id("require") {
            self.error(call.span.start as usize, "Browsers have no require(). Write an import statement at the top of the file.".into());
        }
        walk_call_expression(self, call);
    }
}

impl<'a> Rewriter<'a, '_> {
    /// Handles a statement of the module that imports; false when nothing of it is left to load.
    fn statement(&mut self, statement: &mut Statement<'a>) -> bool {
        match statement {
            Statement::ImportDeclaration(import) if import.span.is_empty() => {
                self.added(&import.source);
                true
            }
            Statement::ImportDeclaration(import) => {
                let form = match import.specifiers.as_ref().map(|specifiers| &specifiers[..]) {
                    None | Some([]) => Form::Nothing,
                    Some([ImportDeclarationSpecifier::ImportDefaultSpecifier(name)]) => Form::Default(name.local.name.as_str()),
                    Some(_) => Form::Names,
                };
                self.import(&mut import.source, form)
            }
            Statement::ExportFromDeclaration(export) => self.import(&mut export.source, Form::Names),
            Statement::ExportAllDeclaration(export) => self.import(&mut export.source, Form::Names),
            _ => true,
        }
    }

    /// An import that compiling added: always React's, unless a comment asks for another library's JSX.
    fn added(&mut self, source: &StringLiteral<'a>) {
        if !matches!(source.value.as_str(), Some("react/jsx-runtime" | "react" | memoize::RUNTIME)) {
            let offset = self.module.source.find("@jsxImportSource").unwrap_or(0);
            self.error(offset, "JSX is always React's here. Remove this @jsxImportSource comment.".into());
        }
    }

    /// Lists an import and rewrites its specifier; false when the page or the prelude loads the
    /// file instead. An import that names no file of the site is listed and left alone.
    fn import(&mut self, source: &mut StringLiteral<'a>, form: Form) -> bool {
        let Some(specifier) = source.value.as_str() else { return true };
        let Module { path, language, files, .. } = self.module;
        let offset = source.span.start as usize;
        let resolved = files.resolve(path, language.is_typescript(), specifier);
        let kind = kind_of(resolved.as_deref().unwrap_or(specifier), &form);

        let mut keep = true;
        if let Some(target) = &resolved {
            match self.load(specifier, target, kind, &form) {
                Ok(Load::Import(url)) if url != specifier => {
                    source.value = JSStr::from_str_in(&url, &self.allocator);
                    source.raw = None;
                }
                Ok(Load::Import(_)) => {}
                Ok(Load::Elsewhere) => keep = false,
                Err(message) => self.error(offset, message),
            }
        }
        self.imports.push((offset, Import { specifier: specifier.to_string(), kind, resolved, position: Position::START }));
        keep
    }

    /// How a browser gets the site's file `target`, which the module imports as `specifier`; or
    /// why it cannot.
    fn load(&mut self, specifier: &str, target: &str, kind: ImportKind, form: &Form) -> Result<Load, String> {
        let as_written = self.module.language == Language::JavaScript;
        let name = file_name(target);
        match kind {
            ImportKind::Static | ImportKind::Dynamic => {
                let url = browser_specifier(self.module.path, specifier, target);
                if as_written && url != specifier {
                    return Err(self.not_compiled(&format!("Write '{url}'")));
                }
                Ok(Load::Import(url))
            }
            ImportKind::Css if is_any(&PREPROCESSED, name) => {
                Err(format!("{name} needs a build step to become CSS. Write plain CSS, or run 'npx @semistrict/flamingo eject'."))
            }
            ImportKind::Css if name.to_ascii_lowercase().ends_with(".module.css") => Err(format!(
                "CSS modules need a build step. Import a plain stylesheet such as './app.css' instead of {name}, or run 'npx @semistrict/flamingo eject'."
            )),
            ImportKind::Css if !matches!(form, Form::Nothing) => Err(format!(
                "A stylesheet has nothing to import from it. Write import '{specifier}' at the top of the file, and use its class names as strings."
            )),
            ImportKind::Css if as_written => Err(self.not_compiled("Import the stylesheet from a .jsx file")),
            ImportKind::Asset if as_written => {
                Err(self.not_compiled(&format!("Write new URL('{specifier}', import.meta.url).href instead")))
            }
            ImportKind::Css => Ok(Load::Elsewhere),
            ImportKind::Asset => match form {
                Form::Nothing => Ok(Load::Elsewhere),
                Form::Default(binding) => {
                    let url = browser_specifier(self.module.path, specifier, target);
                    // The module may have a `URL` of its own. Rust writes a string as JavaScript does.
                    self.prelude += &format!("const {binding} = new globalThis.URL({url:?}, import.meta.url).href;\n");
                    Ok(Load::Elsewhere)
                }
                Form::Names | Form::Dynamic => Err(format!(
                    "{name} can only be imported as its URL. Write import url from '{specifier}' at the top of the file."
                )),
            },
        }
    }

    fn not_compiled(&self, instead: &str) -> String {
        let name = file_name(self.module.path);
        let stem = name.rsplit_once('.').map_or(name, |(stem, _)| stem);
        format!("{name} is served as it is written, and a browser cannot load this import. {instead}, or rename {name} to {stem}.jsx to have it compiled.")
    }

    fn error(&mut self, offset: usize, message: String) {
        self.errors.push((offset, message));
    }
}

/// How a browser gets a file that a module imports.
enum Load {
    /// By importing this specifier.
    Import(String),
    /// Without the import: the page links it, or the prelude names its URL.
    Elsewhere,
}

fn kind_of(target: &str, form: &Form) -> ImportKind {
    if is_any(&["css"], target) || is_any(&PREPROCESSED, target) {
        ImportKind::Css
    } else if is_any(&ASSETS, target) {
        ImportKind::Asset
    } else if matches!(form, Form::Dynamic) {
        ImportKind::Dynamic
    } else {
        ImportKind::Static
    }
}

fn is_any(extensions: &[&str], path: &str) -> bool {
    extensions.iter().any(|known| extension(path).eq_ignore_ascii_case(known))
}
