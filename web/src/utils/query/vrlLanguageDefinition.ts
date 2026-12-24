// VRL Language Definition
export const vrlLanguageDefinition = {
  defaultToken: "invalid",
  ignoreCase: true,
  tokenPostfix: ".vrl",

  brackets: [
    { open: "{", close: "}", token: "delimiter.curly" },
    { open: "[", close: "]", token: "delimiter.square" },
    { open: "(", close: ")", token: "delimiter.parenthesis" },
  ],

  regEx: /\/(?!\/\/)(?:[^/\\]|\\.)*\/[igm]*/,

  keywords: [
    "abort",
    "as",
    "break",
    "continue",
    "else",
    "false",
    "for",
    "if",
    "impl",
    "in",
    "let",
    "loop",
    "null",
    "return",
    "self",
    "std",
    "then",
    "this",
    "true",
    "type",
    "until",
    "use",
    "while",
  ],

  // we include these common regular expressions
  symbols: /[=><!~?&%|+\-*/^.,:]+/,
  escapes: /\\(?:[abfnrtv\\"'$]|x[0-9A-Fa-f]{1,4}|u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8})/,

  // The main tokenizer for our languages
  tokenizer: {
    root: [
      // function invokes fallible
      [
        /([a-zA-Z_!]+)(!)(\()/,
        {
          cases: {
            $3: ["keyword", "keyword", ""],
          },
          //   log: 'in function invoke::found::\n\n$0'
        },
      ],
      // function invokes
      [
        /([a-zA-Z_!]+)(\()/,
        {
          cases: {
            $2: ["keyword", ""],
          },
          //   log: 'in function invoke::found::\n\n$0'
        },
      ],

      // rstrings
      [/r'[^']+'/, { token: "regexp" /*log: 'root_r_string::\n\n$0'*/ }],

      // timestamps
      [/t'[^']+'/, { token: "regexp" /*log: 'function_arg_r_string::\n\n$0'*/ }],

      // field access, eg: .foo
      [
        /(\.[^ =]+)([ |=])/,
        {
          cases: {
            $2: ["entity", ""],
          },
        },
      ],

      // sstrings
      [/s'[^']+'/, { token: "string" /*log: 'root_s_string::\n\n$0'*/ }],

      // identifiers and keywords
      [/@[a-zA-Z_]\w*/, "variable.predefined"],

      [
        /[a-zA-Z_]\w*/,
        {
          cases: {
            this: "variable.predefined",
            "@keywords": { token: "keyword.$0" },

            "@default": "",
          },
        },
      ],

      // whitespace
      [/[ \t\r\n]+/, ""],

      // Comments
      [/###/, "comment", "@comment"],
      [/#.*$/, "comment"],

      // Function invokes

      // regular expressions
      ["///", { token: "regexp", next: "@hereregexp" }],

      [/^(\s*)(@regEx)/, ["", "regexp"]],
      [/(\()(\s*)(@regEx)/, ["@brackets", "", "regexp"]],
      [/(,)(\s*)(@regEx)/, ["delimiter", "", "regexp"]],
      [/(=)(\s*)(@regEx)/, ["delimiter", "", "regexp"]],
      [/(:)(\s*)(@regEx)/, ["delimiter", "", "regexp"]],
      [/(\[)(\s*)(@regEx)/, ["@brackets", "", "regexp"]],
      [/(!)(\s*)(@regEx)/, ["delimiter", "", "regexp"]],
      [/(&)(\s*)(@regEx)/, ["delimiter", "", "regexp"]],
      [/(\|)(\s*)(@regEx)/, ["delimiter", "", "regexp"]],
      [/(\?)(\s*)(@regEx)/, ["delimiter", "", "regexp"]],
      [/(\{)(\s*)(@regEx)/, ["@brackets", "", "regexp"]],
      [/(;)(\s*)(@regEx)/, ["", "", "regexp"]],

      // delimiters
      [
        /}/,
        {
          cases: {
            "$S2==interpolatedstring": {
              token: "string",
              next: "@pop",
            },
            "@default": "@brackets",
          },
        },
      ],
      [/[{}()[\]]/, "@brackets"],
      [/@symbols/, "delimiter"],

      // numbers
      [/\d+[eE]([-+]?\d+)?/, "number.float"],
      [/\d+\.\d+([eE][-+]?\d+)?/, "number.float"],
      [/0[xX][0-9a-fA-F]+/, "number.hex"],
      [/0[0-7]+(?!\d)/, "number.octal"],
      [/\d+/, "number"],

      // delimiter: after number because of .\d floats
      [/[,.]/, "delimiter"],

      // strings:
      [/"""/, "string", '@herestring."""'],
      [/'''/, "string", "@herestring.'''"],
      [
        /"/,
        {
          cases: {
            "@eos": "string",
            "@default": { token: "string", next: '@string."' },
          },
        },
      ],
      [
        /'/,
        {
          cases: {
            "@eos": "string",
            "@default": { token: "string", next: "@string.'" },
          },
        },
      ],
    ],

    string: [
      [/[^"'#\\]+/, "string"],
      [/@escapes/, "string.escape"],
      [/\./, "string.escape.invalid"],
      [/\./, "string.escape.invalid"],

      [
        /#{/,
        {
          cases: {
            '$S2=="': {
              token: "string",
              next: "root.interpolatedstring",
            },
            "@default": "string",
          },
        },
      ],

      [
        /["']/,
        {
          cases: {
            "$#==$S2": { token: "string", next: "@pop" },
            "@default": "string",
          },
        },
      ],
      [/#/, "string"],
    ],

    herestring: [
      [
        /("""|''')/,
        {
          cases: {
            "$1==$S2": { token: "string", next: "@pop" },
            "@default": "string",
          },
        },
      ],
      [/[^#\\'"]+/, "string"],
      [/['"]+/, "string"],
      [/@escapes/, "string.escape"],
      [/\./, "string.escape.invalid"],

      [/#{/, { token: "string.quote", next: "root.interpolatedstring" }],
      [/#/, "string"],
    ],

    comment: [
      [/[^#]+/, "comment"],
      [/###/, "comment", "@pop"],
      [/#/, "comment"],
    ],

    hereregexp: [
      [/[^\\/#]+/, "regexp"],
      [/\\./, "regexp"],
      [/#.*$/, "comment"],
      ["///[igm]*", { token: "regexp", next: "@pop" }],
      [/\//, "regexp"],
    ],

    function_arg: [
      [
        /([a-zA-Z_!]+)\(/,
        {
          cases: {
            $S1: {
              token: "keyword",
              next: "@push",
              log: "function_arg_nested::\n\n$0",
            },
          },
        },
      ],
      // we copy the string highlighters from root and apply them to function arguments as well
      [/"""/, "string", '@herestring."""'],
      [/'''/, "string", "@herestring.'''"],
      [
        /"/,
        {
          cases: {
            "@eos": "string",
            "@default": { token: "string", next: '@string."' },
          },
        },
      ],
      [
        /'/,
        {
          cases: {
            "@eos": "string",
            "@default": { token: "string", next: "@string.'" },
          },
        },
      ],
      // TODO: field access inside function parameters sometimes fails, eg: in a
      // newline func(.foo)
      // [/(\.)/, { token: "entity" }],
      // r strings
      [/r'[^']+'/, { token: "regexp" /*log: 'function_arg_r_string::\n\n$0'*/ }],
      [/t'[^']+'/, { token: "regexp" /*log: 'function_arg_r_string::\n\n$0'*/ }],
      // s strings
      [/s'[^']+'/, { token: "string" /*log: 'root_s_string::\n\n$0'*/ }],
      [/\)/, { token: "", /*log: 'end_off_function_arg::\n\n$0',*/ next: "@pop" }],
      [/[.[\],\\"%{}$:^\w]+/, { token: "" /*log: 'function_arg_anything_else::\n\n$0'*/ }],
    ],
  },
};
