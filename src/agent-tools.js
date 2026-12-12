'use strict';

/**
 * The tools that AI agents can use (MCP server and VS Code language model tools): list requests,
 * list environments, send a request. Independent of VS Code; what they need comes from `host`:
 *
 *   isTrusted()              – whether the workspace is trusted (requests can run scripts)
 *   folders()                – paths of the workspace folders
 *   listFiles()              – Promise of the paths of all .http files
 *   readFile(fsPath)         – text of a file, undefined if it cannot be read
 *   hasUnsavedChanges(fsPath)
 *   environments(fsPath)     – { names, selected, variables(name) → names, secrets(name) → values }
 *   approve({ fsPath, file, line, label, target, environment }) – Promise: does the user allow it?
 *   send({ fsPath, parsed, req, environment }) – Promise of { result (of runRequest), tokens }
 */

const fs = require('fs');
const path = require('path');
const { parse } = require('./parser');
const { formatResult, prettyBody } = require('./format');

const MAX_TEXT = 20000; // characters of a body that an agent gets
const MIN_SECRET = 4; // shorter values would hide unrelated text
const MASK = '***';

/** An error whose message is meant for the agent. */
class ToolError extends Error {}

// ---------- secrets

/**
 * The secret values in the private environment file (parsed JSON). In `Security`, the settings of
 * OAuth2 profiles, only passwords and client secrets are secret. `resolve` replaces {{variables}}.
 */
function secretValues(environments, resolve) {
  const found = new Set();
  const add = value => { if (String(value).length >= MIN_SECRET) found.add(String(value)); };
  const walk = (value, settings, key) => {
    if (value && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) walk(v, settings, Array.isArray(value) ? key : k);
    } else if ((typeof value === 'string' || typeof value === 'number') && (!settings || /secret|password/i.test(key))) {
      add(typeof value === 'string' && value.includes('{{') ? resolve(value) : value);
    }
  };
  for (const variables of Object.values(environments || {})) {
    if (!variables || typeof variables !== 'object') continue;
    for (const [name, value] of Object.entries(variables)) walk(value, name === 'Security', name);
  }
  return [...found];
}

/** Returns a function that masks the values, also where they are URL- or JSON-encoded. */
function redactor(values) {
  const forms = new Set();
  for (const value of values) {
    if (!value || value.length < MIN_SECRET) continue;
    forms.add(value).add(JSON.stringify(value).slice(1, -1));
    forms.add(new URLSearchParams([['', value]]).toString().slice(1));
    try { forms.add(encodeURIComponent(value)).add(encodeURI(value)); } catch (e) { /* not valid Unicode */ }
  }
  if (!forms.size) return text => text;
  // The longest first: one value can contain another one.
  const escaped = [...forms].sort((a, b) => b.length - a.length).map(f => f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const re = new RegExp(escaped.join('|'), 'g');
  return text => text.replace(re, () => MASK);
}

/** Secrets of one exchange: the credentials that were sent and the cookies that were set. */
function exchangeSecrets({ request, response }) {
  const found = [];
  for (const h of (request && request.headers) || []) {
    if (/^(proxy-)?authorization$/i.test(h.name)) found.push(h.value, h.value.replace(/^\S+\s+/, ''));
    if (/^cookie$/i.test(h.name)) found.push(...h.value.split(';').map(c => c.slice(c.indexOf('=') + 1).trim()));
  }
  for (const c of (response && response.setCookies) || []) found.push(c.split(';')[0].replace(/^[^=]*=/, '').trim());
  return found;
}

const clip = (text, hint) => (text.length <= MAX_TEXT ? text
  : `${text.slice(0, MAX_TEXT)}\n… (${MAX_TEXT} of ${text.length} characters${hint})`);

/** The result as in the response tab, without secrets and with a long body cut. */
function describeResult(result, secrets) {
  const redact = redactor([...secrets, ...exchangeSecrets(result)]);
  let { response } = result;
  if (response) {
    const headers = response.headers.map(h => (/^set-cookie$/i.test(h.name)
      ? { ...h, value: h.value.replace(/=[^;]*/, `=${MASK}`) } : h));
    response = { ...response, headers };
  }
  const all = formatResult({ ...result, response });
  const body = response ? prettyBody(response, true) : '';
  const head = all.slice(0, all.length - body.length);
  // Masked before it is cut, so that no part of a secret is left at the end.
  return clip(redact(head), '') + clip(redact(body), '; save the body with `>> ./file` in the request to read all of it');
}

// ---------- requests

const labelOf = req => req.name || req.title;
const targetOf = req => `${req.method} ${req.url}`;
const describeRequest = req => `line ${req.line + 1}: ${labelOf(req) ? `${labelOf(req)} – ` : ''}${targetOf(req)}`;
const listOf = requests => requests.map(r => `  ${describeRequest(r)}`).join('\n');

/** The request with this name, title or (1-based) line. */
function findRequest(requests, wanted) {
  const text = String(wanted).trim();
  for (const matches of [r => r.name === text, r => r.title === text]) {
    const found = requests.filter(matches);
    if (found.length === 1) return found[0];
    if (found.length) throw new ToolError(`There is more than one request "${text}". Use the line number instead:\n${listOf(found)}`);
  }
  if (/^\d+$/.test(text)) {
    const line = Number(text) - 1;
    const found = requests.find(r => r.startLine <= line && line <= r.endLine);
    if (found) return found;
  }
  throw new ToolError(`There is no request "${text}" in this file.${requests.length ? ` Requests:\n${listOf(requests)}` : ''}`);
}

function createAgentTools(host) {
  /** Path relative to the workspace folder; with several folders the full path, which is unambiguous. */
  const displayPath = fsPath => {
    const folders = host.folders();
    return folders.length === 1 ? path.relative(folders[0], fsPath).split(path.sep).join('/') : fsPath;
  };

  const inside = (folder, file) => {
    const relative = path.relative(folder, file);
    return !!relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  };

  /** Path of an existing .http file in the workspace; symbolic links must not lead out of it. */
  function resolveFile(file) {
    if (typeof file !== 'string' || !file) throw new ToolError('"file" is required: the path of a .http file.');
    const folders = host.folders();
    if (!folders.length) throw new ToolError('No folder is open in VS Code.');
    const candidates = [...new Set(folders.map(folder => path.resolve(folder, file)))];
    const allowed = candidates.filter(c => folders.some(folder => inside(folder, c)));
    if (!allowed.length) throw new ToolError(`${file} is not in the workspace.`);
    if (!/\.(http|rest)$/i.test(file)) throw new ToolError(`${file} is not a .http or .rest file.`);
    const existing = allowed.filter(c => fs.existsSync(c));
    if (!existing.length) throw new ToolError(`File not found: ${file}`);
    if (existing.length > 1) throw new ToolError(`${file} exists in several workspace folders. Use the full path:\n${existing.join('\n')}`);
    const real = fs.realpathSync(existing[0]);
    if (!folders.some(folder => fs.existsSync(folder) && inside(fs.realpathSync(folder), real))) {
      throw new ToolError(`${file} is not in the workspace (symbolic link).`);
    }
    return existing[0];
  }

  function readRequests(fsPath) {
    const text = host.readFile(fsPath);
    if (text === undefined) throw new ToolError(`Cannot read ${displayPath(fsPath)}.`);
    return parse(text);
  }

  async function listRequests({ file }) {
    const files = file === undefined ? (await host.listFiles()).sort() : [resolveFile(file)];
    const listed = files.map(f => [f, readRequests(f).requests]).filter(([, requests]) => requests.length);
    if (!listed.length) return 'No requests found.';
    return clip(listed.map(([f, requests]) => `${displayPath(f)}\n${listOf(requests)}`).join('\n\n'), '; use "file" to list one file');
  }

  async function listEnvironments({ file }) {
    const environments = host.environments(resolveFile(file));
    const line = name => `${name}${name === environments.selected ? ' (selected)' : ''}: ${environments.variables(name).join(', ')}`;
    return environments.names.length ? environments.names.map(line).join('\n') : 'There are no environments for this file.';
  }

  /** What a call would send; also used to show it before the tool runs. */
  function prepare({ file, request, environment }) {
    const fsPath = resolveFile(file);
    if ((typeof request !== 'string' && typeof request !== 'number') || request === '') {
      throw new ToolError('"request" is required: the name, title or line number of the request.');
    }
    const parsed = readRequests(fsPath);
    const req = findRequest(parsed.requests, request);
    const environments = host.environments(fsPath);
    if (environment !== undefined && environment !== null && !environments.names.includes(environment)) {
      throw new ToolError(`Environment "${environment}" not found. Environments: ${environments.names.join(', ') || 'none'}`);
    }
    const selected = environments.names.includes(environments.selected) ? environments.selected : null;
    return {
      fsPath, parsed, req, environments, environment: environment || selected,
      file: displayPath(fsPath), line: req.line + 1, label: labelOf(req) || targetOf(req), target: targetOf(req)
    };
  }

  async function sendRequest(args) {
    if (!host.isTrusted()) throw new ToolError('The workspace is not trusted in VS Code, so no requests are sent.');
    const { fsPath, parsed, req, environments, environment, file, line, label, target } = prepare(args);
    if (!await host.approve({ fsPath, file, line, label, target, environment })) {
      throw new ToolError('The user did not allow this request. Ask them before trying again.');
    }
    const secrets = environments.secrets(environment);
    let sent;
    try {
      sent = await host.send({ fsPath, parsed, req, environment });
    } catch (e) {
      throw new ToolError(redactor(secrets)(e && e.message ? e.message : String(e)));
    }
    const note = host.hasUnsavedChanges(fsPath) ? `Note: ${file} has unsaved changes in the editor; the saved version was sent.\n` : '';
    return `${note}// Environment: ${environment || 'none'}\n${describeResult(sent.result, [...secrets, ...sent.tokens])}`;
  }

  // One request at a time: they share cookies and global variables, and the user is asked one by one.
  let queue = Promise.resolve();
  const inTurn = run => {
    const result = queue.then(run);
    queue = result.catch(() => {});
    return result;
  };

  const tools = {
    httpclient_list_requests: listRequests,
    httpclient_list_environments: listEnvironments,
    httpclient_send_request: args => inTurn(() => sendRequest(args))
  };

  return {
    prepare,
    /** Runs a tool; errors are part of the result, so that the agent can react to them. */
    async call(name, args) {
      try {
        if (!Object.prototype.hasOwnProperty.call(tools, name)) throw new ToolError(`Unknown tool: ${name}`);
        return { text: await tools[name](args && typeof args === 'object' ? args : {}), isError: false };
      } catch (e) {
        return { text: e instanceof ToolError ? e.message : `Internal error: ${e && e.message}`, isError: true };
      }
    }
  };
}

module.exports = { createAgentTools, secretValues };
