import { runInNewContext } from 'node:vm';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse } from '../../vendor/acorn.mjs';

function walk(node, visit, parent) {
  if (!node || typeof node.type !== 'string' || visit(node, parent) === false) return;
  for (const child of Object.values(node)) {
    if (Array.isArray(child)) for (const item of child) walk(item, visit, node);
    else if (child && typeof child === 'object') walk(child, visit, node);
  }
}

function applyEdits(source, edits) {
  let result = '', cursor = 0;
  for (const edit of edits.sort((left, right) => left.start - right.start)) {
    if (edit.start < cursor) throw new Error('Overlapping fixture edits');
    result += source.slice(cursor, edit.start) + edit.replacement;
    cursor = edit.end;
  }
  return result + source.slice(cursor);
}

// Preserve the existing synchronous dependency mocks while production uses ESM.
// Real module loading is covered by the lifecycle and compiled-runtime fixtures.
export function runRuntimeFixture(source, sandbox) {
  const edits = [];
  const insideFunction = new WeakSet();
  walk(parse(source, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true }), (node, parent) => {
    if (['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(node.type) || insideFunction.has(parent)) insideFunction.add(node);
    if (node.type === 'ImportDeclaration') {
      const specifiers = node.specifiers.map(item => item.type === 'ImportNamespaceSpecifier' ? null
        : `${item.type === 'ImportDefaultSpecifier' ? 'default' : item.imported.name}: ${item.local.name}`);
      const request = `require(${JSON.stringify(node.source.value.replace(/^node:/, ''))})`;
      const replacement = !node.specifiers.length ? request + ';'
        : node.specifiers[0].type === 'ImportNamespaceSpecifier' ? `const ${node.specifiers[0].local.name} = ${request};`
        : `const {${specifiers.join(',')}} = ${request};`;
      edits.push({ start: node.start, end: node.end, replacement });
      return false;
    }
    if (node.type === 'ExportNamedDeclaration' && !node.declaration) {
      edits.push({ start: node.start, end: node.end, replacement: `module.exports = {${node.specifiers.map(s => `${s.exported.name}:${s.local.name}`).join(',')}};` });
      return false;
    }
    // Only module initialization is synchronous; function bodies retain their async behavior.
    if (node.type === 'AwaitExpression' && !insideFunction.has(node)) {
      edits.push({ start: node.start, end: node.argument.start, replacement: '' });
    }
    if (node.type === 'ImportExpression') {
      edits.push({ start: node.start, end: node.source.start, replacement: 'require(' });
    }
    if (node.type === 'MetaProperty') edits.push({ start: node.start, end: node.end, replacement: '__moduleMeta' });
  });
  sandbox.__moduleMeta ??= { url: pathToFileURL(join(sandbox.__dirname || '.', 'cli.mjs')).href, main: false };
  return runInNewContext(applyEdits(source, edits), sandbox);
}
