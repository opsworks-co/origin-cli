/**
 * One tree-sitter query set per language. Capture conventions the parser reads:
 *   @def.<kind> + @name   a symbol (the node is the whole definition)
 *   @import (+ @source)   an import node; names are read from the node in code
 *   @callee               the called identifier
 */

export interface LangQueries {
  symbols: string;
  imports: string;
  calls: string;
}

const JS_SYMBOLS = `
(function_declaration name: (identifier) @name) @def.function
(generator_function_declaration name: (identifier) @name) @def.function
(class_declaration name: (_) @name) @def.class
(method_definition name: (_) @name) @def.method
(variable_declarator name: (identifier) @name) @def.const
`;

const TS_ONLY_SYMBOLS = `
(abstract_class_declaration name: (type_identifier) @name) @def.class
(interface_declaration name: (type_identifier) @name) @def.interface
(type_alias_declaration name: (type_identifier) @name) @def.type
(enum_declaration name: (identifier) @name) @def.enum
`;

const JS_IMPORTS = `
(import_statement source: (string) @source) @import
(export_statement source: (string) @source) @import
`;

const JS_CALLS = `
(call_expression function: (identifier) @callee)
(call_expression function: (member_expression property: (property_identifier) @callee))
(new_expression constructor: (identifier) @callee)
`;

const JS: LangQueries = { symbols: JS_SYMBOLS, imports: JS_IMPORTS, calls: JS_CALLS };
const TS: LangQueries = { symbols: JS_SYMBOLS + TS_ONLY_SYMBOLS, imports: JS_IMPORTS, calls: JS_CALLS };

export const QUERIES: Record<'typescript' | 'tsx' | 'javascript' | 'python' | 'go', LangQueries> = {
  typescript: TS,
  tsx: TS,
  javascript: JS,
  python: {
    symbols: `
(function_definition name: (identifier) @name) @def.function
(class_definition name: (identifier) @name) @def.class
`,
    imports: `
(import_statement) @import
(import_from_statement) @import
`,
    calls: `
(call function: (identifier) @callee)
(call function: (attribute attribute: (identifier) @callee))
`,
  },
  go: {
    symbols: `
(function_declaration name: (identifier) @name) @def.function
(method_declaration name: (field_identifier) @name) @def.method
(type_spec name: (type_identifier) @name) @def.type
(type_alias name: (type_identifier) @name) @def.type
(const_spec name: (identifier) @name) @def.const
(var_spec name: (identifier) @name) @def.const
`,
    imports: `
(import_spec path: (_) @source) @import
`,
    calls: `
(call_expression function: (identifier) @callee)
(call_expression function: (selector_expression field: (field_identifier) @callee))
`,
  },
};
