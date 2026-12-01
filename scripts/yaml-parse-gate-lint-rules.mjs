// YAML single-gate guard for #286.
//
// Every YAML parse in takt must go through src/shared/utils/yaml.ts, which never reads
// YAMLError.message and therefore cannot leak a source line, a key name or a value into a
// public diagnostic. This rule rejects the ways a caller could bypass that gate: direct
// imports, dynamic imports, CommonJS require, and createRequire(...)('yaml'). Only a
// value import of { stringify } and type-only imports from 'yaml' stay allowed outside the gate.

import { isAbsolute, relative } from 'node:path';

const GATE_FILE = 'src/shared/utils/yaml.ts';
const YAML_MODULE_PATTERN = /^(?:yaml|js-yaml)(?:\/.*)?$/;
const ALLOWED_YAML_VALUE_IMPORTS = new Set(['stringify']);
const GATE_FORBIDDEN_IMPORTS = new Set(['parse', 'parseAllDocuments', 'prettifyError']);
const GATE_MESSAGE = 'Do not import YAML parsing APIs directly from \'yaml\'. Use parseYaml / '
  + 'parseYamlDocument from src/shared/utils/yaml.js instead. Only { stringify } and type-only '
  + 'imports from \'yaml\' are allowed outside the gate.';

function filenameOf(context) {
  const filename = typeof context.filename === 'string' ? context.filename : '';
  const cwd = typeof context.cwd === 'string' ? context.cwd : process.cwd();
  return (isAbsolute(filename) ? relative(cwd, filename) : filename).replaceAll('\\', '/');
}

function isGateFile(context) {
  return filenameOf(context) === GATE_FILE;
}

function isYamlModule(specifier) {
  return typeof specifier === 'string' && YAML_MODULE_PATTERN.test(specifier);
}

function isBareYamlModule(specifier) {
  return specifier === 'yaml';
}

function literalValue(node) {
  if (node === undefined || node === null) return undefined;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
    const quasi = node.quasis[0]?.value;
    if (typeof quasi?.cooked === 'string') return quasi.cooked;
    return typeof quasi?.raw === 'string' ? quasi.raw : undefined;
  }
  return undefined;
}

/** True when a `require`-style call receives a YAML specifier. */
function callsYaml(node) {
  const argument = node.arguments?.[0];
  const specifier = literalValue(argument);
  return specifier !== undefined && isYamlModule(specifier);
}

const yamlParseThroughGate = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Require every YAML parse to go through the sanitized diagnostics gate',
    },
    messages: {
      directImport: GATE_MESSAGE,
      dynamicImport: 'Do not dynamically import a YAML parser. Use parseYaml / parseYamlDocument '
        + 'from src/shared/utils/yaml.js instead.',
      requireCall: 'Do not load a YAML parser with require or createRequire. Use parseYaml / '
        + 'parseYamlDocument from src/shared/utils/yaml.js instead.',
      gateImport: 'The YAML gate must use parseDocument + LineCounter, never parse, '
        + 'parseAllDocuments or prettifyError.',
    },
    schema: [],
  },
  create(context) {
    const gate = isGateFile(context);
    const createRequireNames = new Set(['createRequire']);
    const createRequireNamespaces = new Set();
    const requireNames = new Set(['require']);

    function report(node, messageId) {
      context.report({ node, messageId });
    }

    function isCreateRequireCallee(node) {
      if (node.type === 'Identifier') return createRequireNames.has(node.name);
      if (node.type !== 'MemberExpression' || node.computed) return false;
      const property = node.property;
      if (property.type !== 'Identifier' || property.name !== 'createRequire') return false;
      return node.object.type === 'Identifier' && createRequireNamespaces.has(node.object.name);
    }

    function checkYamlImport(node) {
      const source = node.source.value;
      if (!isYamlModule(source)) return;
      if (node.importKind === 'type') return;
      if (!isBareYamlModule(source)) {
        report(node, 'directImport');
        return;
      }
      for (const specifier of node.specifiers) {
        if (specifier.type === 'ImportSpecifier') {
          if (specifier.importKind === 'type') continue;
          const name = specifier.imported.type === 'Identifier'
            ? specifier.imported.name
            : String(specifier.imported.value);
          if (gate ? GATE_FORBIDDEN_IMPORTS.has(name) : !ALLOWED_YAML_VALUE_IMPORTS.has(name)) {
            report(node, gate ? 'gateImport' : 'directImport');
          }
          continue;
        }
        if (gate) {
          report(node, 'gateImport');
        } else {
          report(node, 'directImport');
        }
      }
    }

    function checkYamlExport(node) {
      if (node.source === null || node.source === undefined) return;
      const source = node.source.value;
      if (!isYamlModule(source)) return;
      if (node.exportKind === 'type') return;
      if (!isBareYamlModule(source)) {
        report(node, 'directImport');
        return;
      }
      if (node.type === 'ExportAllDeclaration') {
        report(node, 'directImport');
        return;
      }
      for (const specifier of node.specifiers) {
        if (specifier.type === 'ExportSpecifier' && specifier.exportKind === 'type') continue;
        const name = specifier.type === 'ExportSpecifier'
          ? (specifier.local.type === 'Identifier' ? specifier.local.name : String(specifier.local.value))
          : undefined;
        if (gate ? name === undefined || GATE_FORBIDDEN_IMPORTS.has(name) : name === undefined || !ALLOWED_YAML_VALUE_IMPORTS.has(name)) {
          report(node, gate ? 'gateImport' : 'directImport');
        }
      }
    }

    return {
      ImportDeclaration(node) {
        if (node.source.value === 'node:module' || node.source.value === 'module') {
          for (const specifier of node.specifiers) {
            if (specifier.type === 'ImportNamespaceSpecifier') {
              createRequireNamespaces.add(specifier.local.name);
              continue;
            }
            if (specifier.type !== 'ImportSpecifier') continue;
            const imported = specifier.imported.type === 'Identifier'
              ? specifier.imported.name
              : String(specifier.imported.value);
            if (imported === 'createRequire') createRequireNames.add(specifier.local.name);
          }
          return;
        }
        checkYamlImport(node);
      },
      ExportNamedDeclaration: checkYamlExport,
      ExportAllDeclaration: checkYamlExport,
      ImportExpression(node) {
        const specifier = literalValue(node.source);
        if (specifier !== undefined && isYamlModule(specifier)) report(node, 'dynamicImport');
      },
      TSImportEqualsDeclaration(node) {
        const reference = node.moduleReference;
        if (reference.type !== 'TSExternalModuleReference') return;
        const specifier = literalValue(reference.expression);
        if (specifier !== undefined && isYamlModule(specifier)) report(node, 'requireCall');
      },
      VariableDeclarator(node) {
        if (node.id.type !== 'Identifier' || node.init === null || node.init === undefined) return;
        const init = node.init;
        if (init.type !== 'CallExpression') return;
        if (!isCreateRequireCallee(init.callee)) return;
        requireNames.add(node.id.name);
      },
      CallExpression(node) {
        if (isCreateRequireCallee(node.callee)) {
          // createRequire(import.meta.url)('yaml') calls the returned require directly.
          const parent = node.parent;
          if (parent !== null && parent !== undefined
            && parent.type === 'CallExpression' && parent.callee === node && callsYaml(parent)) {
            report(parent, 'requireCall');
          }
          return;
        }
        if (node.callee.type === 'Identifier'
          && requireNames.has(node.callee.name) && callsYaml(node)) {
          report(node, 'requireCall');
        }
      },
    };
  },
};

export const yamlParseGateLintPlugin = {
  rules: { 'yaml-parse-through-gate': yamlParseThroughGate },
};
