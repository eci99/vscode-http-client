'use strict';

/**
 * Definitions and uses of variables across .http files, environment files, scripts and included
 * body files – for Go to Definition, Find All References and Rename.
 *
 * An occurrence is one place where a variable name is written:
 *   { fsPath, name, line, start, end, kind, store?, definition, self?, contexts }
 *   kind 'variable' – `@name = …`, `set("name", …)` or a key in an environment file, and reads such as
 *                     `get("name")`; `store` is the variable source it belongs to
 *   kind 'template' – `{{name}}`, which may come from several sources
 *
 * Which source provides {{name}} depends on the selected environment and on what has run before. So all
 * definitions that a use can resolve to belong together: they are found and renamed as one variable.
 */

const path = require('path');
const { parse } = require('./parser');
const { fileReferences } = require('./file-references');
const { VARIABLE_RE } = require('./variables');

const SHARED = '$shared';
// Objects in an environment that are settings, not variables; nothing is substituted in them.
const SETTINGS = new Set(['Security', 'SSLConfiguration']);
const NAME_RE = /^[\w.-]+$/;
const SCRIPT_CALL_RE = new RegExp(
  '\\b(?:client\\s*\\.\\s*variables\\s*\\.\\s*(global|file|request|environment)' +
  '|client\\s*\\.\\s*(global)|request\\s*\\.\\s*(variables|environment))' +
  '\\s*\\.\\s*(get|set|clear)\\s*\\(\\s*(["\'`])([^"\'`\\\\\\r\\n]+)\\5(?=\\s*[,)])', 'g');
const STORES = { global: 'global', file: 'file', request: 'request', variables: 'request', environment: 'env' };

// ---------- occurrences in one text

/** {{name}} in one line or string; dynamic variables ({{$uuid}}) are left out. */
function templatesIn(text) {
  return [...text.matchAll(VARIABLE_RE)].filter(m => !m[1].startsWith('$')).map(m => {
    const start = m.index + m[0].indexOf(m[1], 2);
    return { kind: 'template', name: m[1], start, end: start + m[1].length };
  });
}

/** Variable names in calls such as client.global.set("name", …); `line`/`character`: where the code starts. */
function scriptCallsIn(code, line = 0, character = 0) {
  const found = [];
  for (const m of code.matchAll(SCRIPT_CALL_RE)) {
    const at = m.index + m[0].length - 1 - m[6].length;
    const before = code.slice(0, at).split('\n');
    const callLine = code.slice(code.lastIndexOf('\n', m.index) + 1, m.index);
    if (/^\s*\/\//.test(callLine) || (m[5] === '`' && m[6].includes('${'))) continue;
    const start = before[before.length - 1].length + (before.length === 1 ? character : 0);
    const store = STORES[m[1] || m[2] || m[3]];
    found.push({
      kind: 'variable', store, name: m[6], line: line + before.length - 1, start, end: start + m[6].length,
      definition: m[4] === 'set' && (store === 'global' || store === 'request')
    });
  }
  return found;
}

/** Occurrences in a .http file, each with the index of its ### block (`value`: in the value of `@value = …`). */
function httpOccurrences(text) {
  const lines = text.split(/\r?\n/);
  const { blocks } = parse(text);
  const occurrences = [];
  blocks.forEach((block, index) => {
    for (const variable of block.variables) {
      const { line, name } = variable;
      occurrences.push({ ...variable, kind: 'variable', store: block.fileScope ? 'file' : 'local', definition: true, block: index });
      for (const t of templatesIn(lines[line])) occurrences.push({ ...t, line, block: index, value: name });
    }
    for (const line of block.substituted) {
      for (const t of templatesIn(lines[line])) occurrences.push({ ...t, line, block: index });
    }
    for (const script of block.scripts) {
      if (script.code === undefined) continue;
      for (const c of scriptCallsIn(script.code, script.line, script.character)) occurrences.push({ ...c, block: index });
    }
  });
  return { blocks, occurrences };
}

/**
 * Occurrences in an environment file: the variables of every environment (`env`) and {{name}} in their
 * values (`value`: the variable). JSON.parse gives no positions, hence the small scanner.
 * `valid` is false if the file is not complete JSON; then there can be more than what was found.
 */
function envOccurrences(text) {
  const occurrences = [];
  const lineStarts = [0];
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) lineStarts.push(i + 1);
  let line = 0; // offsets only grow
  const at = (start, end) => {
    while (line + 1 < lineStarts.length && lineStarts[line + 1] <= start) line++;
    return { line, start: start - lineStarts[line], end: end - lineStarts[line] };
  };

  let pos = 0;
  const skip = () => { while (/\s/.test(text[pos] || '')) pos++; };
  const expect = ch => {
    skip();
    if (text[pos] !== ch) throw new SyntaxError(`${ch} expected`);
    pos++;
  };
  const string = () => {
    skip();
    const m = /"(?:[^"\\\r\n]|\\.)*"/y;
    m.lastIndex = pos;
    const found = m.exec(text);
    if (!found) throw new SyntaxError('string expected');
    pos = m.lastIndex;
    return { value: JSON.parse(found[0]), raw: found[0].slice(1, -1), start: found.index + 1, end: pos - 1 };
  };
  // keys: the keys that lead to the value, i.e. [environment, variable, …]
  const value = keys => {
    skip();
    const inVariable = keys.length >= 2 && !SETTINGS.has(keys[1]);
    if (text[pos] === '"') {
      const s = string();
      if (!inVariable) return;
      for (const t of templatesIn(s.raw)) {
        occurrences.push({ ...t, ...at(s.start + t.start, s.start + t.end), value: keys[1] });
      }
    } else if (text[pos] === '{' || text[pos] === '[') {
      const object = text[pos++] === '{';
      const close = object ? '}' : ']';
      skip();
      if (text[pos] === close) { pos++; return; }
      for (;;) {
        let key = '';
        if (object) {
          const k = string();
          key = k.value;
          if (keys.length === 1 && !SETTINGS.has(key)) {
            occurrences.push({ kind: 'variable', store: 'env', definition: true, name: key, env: keys[0], ...at(k.start, k.end) });
          }
          expect(':');
        }
        value([...keys, key]);
        skip();
        if (text[pos] !== ',') break;
        pos++;
      }
      expect(close);
    } else {
      const literal = /[\w.+-]+/y;
      literal.lastIndex = pos;
      if (!literal.test(text)) throw new SyntaxError('value expected');
      pos = literal.lastIndex;
    }
  };
  try {
    value([]);
    JSON.parse(text);
    return { occurrences, valid: true };
  } catch (e) {
    return { occurrences, valid: false };
  }
}

// ---------- index over all files

/**
 * @param {object} files
 *   httpFiles  – [{ fsPath, text, envDir?, dir? }]; envDir: folder of the environment files it uses,
 *                dir: what its file references are relative to (default: the folder of fsPath)
 *   envFiles   – [{ fsPath, text }]
 *   readLinked – fsPath → text of a script or included body file, or undefined
 */
function buildIndex({ httpFiles, envFiles, readLinked }) {
  const occurrences = [];
  const files = new Map(); // fsPath → { envDir, blocks }
  const brokenEnvFiles = [];
  const linked = new Map(); // fsPath → { body, contexts }

  for (const file of envFiles) {
    const dir = path.dirname(file.fsPath);
    const found = envOccurrences(file.text);
    if (!found.valid) brokenEnvFiles.push({ dir, fsPath: file.fsPath });
    for (const { value, ...o } of found.occurrences) {
      occurrences.push({ ...o, fsPath: file.fsPath, self: value === o.name, contexts: [{ scope: 'env', dir }] });
    }
  }
  for (const file of httpFiles) {
    const { fsPath } = file;
    const { blocks, occurrences: found } = httpOccurrences(file.text);
    files.set(fsPath, { envDir: file.envDir, blocks });
    for (const { block, value, ...o } of found) {
      // The value of a file variable is resolved in whichever request uses it.
      const scope = value !== undefined && blocks[block].fileScope ? 'file' : 'block';
      occurrences.push({ ...o, fsPath, self: value === o.name, contexts: [{ scope, fsPath, block }] });
    }
    for (const ref of fileReferences(file.text)) {
      const script = blocks.some(b => b.scripts.some(s => s.file !== undefined && s.line === ref.line));
      if (!script && !ref.substitute) continue;
      const target = path.resolve(file.dir || path.dirname(fsPath), ref.path);
      const block = blocks.findIndex(b => b.startLine <= ref.line && ref.line <= b.endLine);
      if (!linked.has(target)) linked.set(target, { script: [], body: [] });
      linked.get(target)[script ? 'script' : 'body'].push({ scope: 'block', fsPath, block });
    }
  }
  const known = new Set([...files.keys(), ...envFiles.map(f => f.fsPath)]);
  for (const [fsPath, { script, body }] of linked) {
    const text = known.has(fsPath) ? undefined : readLinked(fsPath);
    if (text === undefined) continue;
    if (script.length) for (const o of scriptCallsIn(text)) occurrences.push({ ...o, fsPath, contexts: script });
    if (body.length) {
      text.split(/\r?\n/).forEach((l, line) => {
        for (const t of templatesIn(l)) occurrences.push({ ...t, line, fsPath, contexts: body });
      });
    }
  }

  // ----- sources: one key per place that can hold a variable of a name
  const envKey = (dir, name) => JSON.stringify(['env', dir, name]);
  const globalKey = name => JSON.stringify(['global', name]);
  const fileKey = (fsPath, name) => JSON.stringify(['file', fsPath, name]);
  const blockKey = (store, { fsPath, block }, name) => JSON.stringify([store, fsPath, block, name]);
  // Files without environment files get a folder of their own that defines nothing.
  const envDirOf = fsPath => files.get(fsPath).envDir || `${fsPath}\n`;

  function storeKey(store, context, name) {
    if (store === 'global') return globalKey(name);
    if (store === 'env') return envKey(context.scope === 'env' ? context.dir : envDirOf(context.fsPath), name);
    if (store === 'file') return fileKey(context.fsPath, name);
    return blockKey(store, context, name); // local, request
  }

  const defined = new Set();
  for (const o of occurrences) {
    if (o.definition) for (const context of o.contexts) defined.add(storeKey(o.store, context, o.name));
  }

  /**
   * The sources that {{name}} can come from. `self`: it is in the value of the variable of the same
   * name, so that variable is skipped (as in makeResolver).
   */
  function sourcesOf(context, name, self) {
    const keys = [];
    const fileAndBlocks = (fsPath, withFile, withLocal) => {
      if (withFile) keys.push(fileKey(fsPath, name));
      files.get(fsPath).blocks.forEach((b, block) => {
        if (withLocal) keys.push(blockKey('local', { fsPath, block }, name));
        keys.push(blockKey('request', { fsPath, block }, name));
      });
    };
    if (context.scope === 'env') {
      if (!self) keys.push(envKey(context.dir, name));
      keys.push(globalKey(name));
      for (const [fsPath, file] of files) if (file.envDir === context.dir) fileAndBlocks(fsPath, true, !self);
    } else {
      const local = blockKey('local', context, name);
      if (context.scope === 'block' && !self && defined.has(local)) return [local];
      keys.push(envKey(envDirOf(context.fsPath), name), globalKey(name));
      if (context.scope === 'file') fileAndBlocks(context.fsPath, !self, !self);
      else keys.push(fileKey(context.fsPath, name), blockKey('request', context, name));
    }
    return keys.filter(k => defined.has(k));
  }

  // ----- variables: sources connected by a use belong together
  const parent = new Map();
  const find = key => {
    while (parent.has(key)) key = parent.get(key);
    return key;
  };
  for (const o of occurrences) {
    o.sources = [...new Set(o.contexts.flatMap(c =>
      (o.kind === 'template' ? sourcesOf(c, o.name, o.self) : [storeKey(o.store, c, o.name)])))];
    // Not defined anywhere: the uses are still found together.
    if (!o.sources.length) o.sources.push(globalKey(o.name));
    const root = find(o.sources[0]);
    for (const key of o.sources.slice(1)) {
      const other = find(key);
      if (other !== root) parent.set(other, root);
    }
  }

  const byPosition = (a, b) => (a.fsPath < b.fsPath ? -1 : a.fsPath > b.fsPath ? 1 : a.line - b.line || a.start - b.start);

  function references(occurrence) {
    const root = find(occurrence.sources[0]);
    return occurrences.filter(o => find(o.sources[0]) === root).sort(byPosition);
  }

  /** The definition that applies with the environment `envName`, or all possible ones if it is not certain. */
  function definitions(occurrence, envName) {
    if (occurrence.definition) return [occurrence];
    const found = occurrences.filter(o => o.definition && o.sources.some(k => occurrence.sources.includes(k))).sort(byPosition);
    const isPrivate = o => path.basename(o.fsPath).includes('.private.');
    for (const env of [envName, SHARED]) {
      const values = found.filter(o => o.store === 'env' && env && o.env === env);
      if (values.length) return [values.find(isPrivate) || values[0]];
    }
    return found;
  }

  /** Throws an Error with a message for the user if the variable cannot be renamed. */
  function checkRenamable(occurrence) {
    const group = references(occurrence);
    if (!group.some(o => o.definition)) {
      throw new Error(`The variable "${occurrence.name}" is not defined anywhere, so it cannot be renamed.`);
    }
    // In an incomplete file some of its variables are not found.
    const dirs = new Set(group.flatMap(o => o.contexts).map(c => (c.scope === 'env' ? c.dir : files.get(c.fsPath).envDir)));
    const broken = brokenEnvFiles.find(f => dirs.has(f.dir));
    if (broken) throw new Error(`${path.basename(broken.fsPath)} is not valid JSON. Fix it before renaming the variable.`);
    return group;
  }

  /** [{ fsPath, line, start, end, newText }]; throws an Error with a message for the user if it is not possible. */
  function renameEdits(occurrence, newName) {
    if (!NAME_RE.test(newName) || SETTINGS.has(newName)) {
      throw new Error(`"${newName}" is not a valid variable name (letters, digits, _, - and .).`);
    }
    const group = checkRenamable(occurrence);
    if (newName === occurrence.name) return [];
    if (group.some(o => o.contexts.some(c => sourcesOf(c, newName, false).length))) {
      throw new Error(`A variable "${newName}" already exists where "${occurrence.name}" is used.`);
    }
    return group.map(({ fsPath, line, start, end }) => ({ fsPath, line, start, end, newText: newName }));
  }

  return {
    occurrences,
    occurrenceAt: (fsPath, line, character) =>
      occurrences.find(o => o.fsPath === fsPath && o.line === line && o.start <= character && character <= o.end),
    definitions, references, checkRenamable, renameEdits,
    /** Names of the variables that scripts set: request variables of the block at `line`, global ones of all files. */
    scriptNames(fsPath, line) {
      const { blocks } = files.get(fsPath);
      const block = blocks.findIndex(b => b.startLine <= line && line <= b.endLine);
      const names = (store, applies) => [...new Set(occurrences
        .filter(o => o.definition && o.store === store && o.contexts.some(applies)).map(o => o.name))];
      return { request: names('request', c => c.fsPath === fsPath && c.block === block), global: names('global', () => true) };
    }
  };
}

module.exports = { SETTINGS, buildIndex, httpOccurrences, envOccurrences };
