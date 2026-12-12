'use strict';

const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { parse, findRequestAt } = require('./src/parser');
const { runRequest, buildRequest, toCurl } = require('./src/runner');
const { CookieJar } = require('./src/cookies');
const { formatResults, STATUS_LINE, isBinaryResponse } = require('./src/format');
const { DYNAMIC_VARIABLES, describeVariable, makeResolver, substitute } = require('./src/variables');
const intellisense = require('./src/intellisense');
const { fileReferences: fileReferencesIn, movedReferenceEdits } = require('./src/file-references');
const { buildIndex, SETTINGS } = require('./src/variable-references');
const { VisualEditorProvider, VIEW_TYPE: VISUAL_EDITOR, openWith } = require('./src/visual-editor');
const { EnvironmentEditor } = require('./src/env-editor');
const { createAuthProvider } = require('./src/auth');
const { createAgentTools, secretValues } = require('./src/agent-tools');
const { createRpcHandler, startServer, installBridge } = require('./src/mcp-server');
const manifest = require('./package.json');

const resolveAuthToken = createAuthProvider({
  openExternal: url => vscode.env.openExternal(vscode.Uri.parse(url)),
  externalizeRedirect: async url => (await vscode.env.asExternalUri(vscode.Uri.parse(url))).toString()
});

const LANG = 'http-client';
const RESPONSE_SCHEME = 'http-client-response';
const ENV_FILE = 'http-client.env.json';
const PRIVATE_ENV_FILE = 'http-client.private.env.json';
const NO_ENV = '<no environment>';

let ctxGlobal;
let output;
let statusBar;
let cookieJar;
let globals;
// client.global.headers: kept in memory for the session only
const globalHeaders = {};
let lastRun; // { uri, line } for a single request, { uri, all: true } for "run all"
let visualEditor;
let envEditor;

// ------------------------------------------------------------------ environments

function workspaceRootFor(uri) {
  const folder = uri && vscode.workspace.getWorkspaceFolder(uri);
  if (folder) return folder.uri.fsPath;
  const first = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
  return first ? first.uri.fsPath : null;
}

function baseDirFor(doc) {
  if (doc.uri.scheme === 'file') return path.dirname(doc.uri.fsPath);
  return workspaceRootFor(doc.uri) || process.cwd();
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (e) {
    if (fs.existsSync(file)) vscode.window.showWarningMessage(`Cannot read ${path.basename(file)}: ${e.message}`);
    return null;
  }
}

/** Search the directory of the .http file and its parents (up to the workspace root) for env files. */
function findEnvFiles(doc) {
  const root = workspaceRootFor(doc.uri);
  let dir = baseDirFor(doc);
  while (dir) {
    const pub = path.join(dir, ENV_FILE);
    const priv = path.join(dir, PRIVATE_ENV_FILE);
    if (fs.existsSync(pub) || fs.existsSync(priv)) return { dir, pub, priv };
    if (!root || dir === root || path.dirname(dir) === dir) break;
    dir = path.dirname(dir);
  }
  return null;
}

function loadEnvironments(doc) {
  const files = findEnvFiles(doc);
  if (!files) return { names: [], get: () => ({}), files: null };
  const pub = readJson(files.pub) || {};
  const priv = readJson(files.priv) || {};
  const names = [...new Set([...Object.keys(pub), ...Object.keys(priv)])].filter(n => !n.startsWith('$'));
  const get = name => ({
    ...(pub.$shared || {}), ...(priv.$shared || {}),
    ...(name ? pub[name] || {} : {}), ...(name ? priv[name] || {} : {})
  });
  return { names, get, files };
}

function selectedEnv() {
  return ctxGlobal.workspaceState.get('httpClient.env', null);
}

/** Whether the active tab is the visual editor (it has no text editor). */
function visualEditorActive() {
  const tab = vscode.window.tabGroups.activeTabGroup && vscode.window.tabGroups.activeTabGroup.activeTab;
  return !!(tab && tab.input instanceof vscode.TabInputCustom && tab.input.viewType === VISUAL_EDITOR);
}

function updateStatusBar() {
  const editor = vscode.window.activeTextEditor;
  if ((!editor || editor.document.languageId !== LANG) && !visualEditorActive()) { statusBar.hide(); return; }
  const env = selectedEnv();
  statusBar.text = `$(globe) ${env || 'No Environment'}`;
  statusBar.tooltip = 'HTTP-Client: select environment';
  statusBar.show();
}

/**
 * Where to look for env files when no .http editor is active: the active .http editor,
 * the file of the last run, any open .http file, then the workspace root.
 * Only `uri` is needed by findEnvFiles/baseDirFor.
 */
function envAnchor() {
  const editor = vscode.window.activeTextEditor;
  if (editor && editor.document.languageId === LANG) return editor.document;
  if (lastRun) return { uri: lastRun.uri };
  const open = vscode.workspace.textDocuments.find(d => d.languageId === LANG);
  if (open) return open;
  const folder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
  return folder ? { uri: vscode.Uri.joinPath(folder.uri, 'requests.http') } : null;
}

async function selectEnvironment() {
  const doc = envAnchor();
  const envs = doc ? loadEnvironments(doc) : { names: [], files: null };
  if (!envs.names.length) {
    const choice = await vscode.window.showInformationMessage(
      `No environments found. Create ${ENV_FILE}?`, 'Create', 'Edit in Table');
    if (choice === 'Create') await createEnvFile();
    if (choice === 'Edit in Table') await editEnvironments();
    return;
  }
  const current = selectedEnv();
  const EDIT = '$(edit) Edit Environments…';
  const picked = await vscode.window.showQuickPick(
    [...[NO_ENV, ...envs.names].map(n => ({ label: n, description: n === current ? '(active)' : '' })),
      { label: '', kind: vscode.QuickPickItemKind.Separator }, { label: EDIT }],
    { placeHolder: `Environment (${path.relative(workspaceRootFor(doc.uri) || '', envs.files.dir) || '.'})` });
  if (!picked) return;
  if (picked.label === EDIT) { await editEnvironments(); return; }
  await setEnvironment(picked.label === NO_ENV ? null : picked.label);
}

const ENV_FILE_RE = /^http-client(\.private)?\.env\.json$/;

/**
 * Opens the environment editor for the env files that a .http file uses (or of the directory of
 * an env file); without an argument for the active / last used .http file.
 */
async function editEnvironments(uriArg) {
  let dir = null;
  if (uriArg instanceof vscode.Uri && uriArg.scheme === 'file' && ENV_FILE_RE.test(path.basename(uriArg.fsPath))) {
    dir = path.dirname(uriArg.fsPath);
  } else {
    const anchor = uriArg instanceof vscode.Uri ? { uri: uriArg } : envAnchor();
    const files = anchor && findEnvFiles(anchor);
    dir = files ? files.dir : anchor ? baseDirFor(anchor) : null;
  }
  if (!dir) { vscode.window.showErrorMessage('Open a folder first.'); return; }
  envEditor.open(dir);
}

async function setEnvironment(name) {
  await ctxGlobal.workspaceState.update('httpClient.env', name);
  updateStatusBar();
  codeLensEmitter.fire();
  if (visualEditor) visualEditor.refreshAll();
  if (envEditor) envEditor.refreshAll();
}

async function createEnvFile() {
  const editor = vscode.window.activeTextEditor;
  const dir = editor && editor.document.uri.scheme === 'file'
    ? path.dirname(editor.document.uri.fsPath)
    : workspaceRootFor(editor && editor.document.uri);
  if (!dir) { vscode.window.showErrorMessage('Open a folder first.'); return; }
  const pub = path.join(dir, ENV_FILE);
  const priv = path.join(dir, PRIVATE_ENV_FILE);
  if (!fs.existsSync(pub)) {
    fs.writeFileSync(pub, JSON.stringify({
      dev: { host: 'localhost:8080' },
      prod: { host: 'api.example.com' }
    }, null, 2) + '\n');
  }
  if (!fs.existsSync(priv)) {
    fs.writeFileSync(priv, JSON.stringify({
      dev: { password: 'secret' },
      prod: { password: '' }
    }, null, 2) + '\n');
  }
  await vscode.window.showTextDocument(vscode.Uri.file(pub));
  vscode.window.showInformationMessage(`Created ${ENV_FILE}. Keep ${PRIVATE_ENV_FILE} out of version control.`);
}

// ------------------------------------------------------------------ response view

const responses = new Map();
const responseEmitter = new vscode.EventEmitter();
const responseProvider = {
  onDidChange: responseEmitter.event,
  provideTextDocumentContent: uri => responses.get(uri.toString()) || ''
};

const RESPONSE_URI = vscode.Uri.from({ scheme: RESPONSE_SCHEME, path: 'HTTP-Client: response' });

function responseUriFor() {
  return RESPONSE_URI;
}

// Responses of the latest run, in the order they appear in the response tab.
let bodies = [];

const MIME_EXT = {
  'image/jpeg': '.jpg', 'image/svg+xml': '.svg', 'application/pdf': '.pdf', 'application/zip': '.zip',
  'application/gzip': '.gz', 'application/octet-stream': '.bin', 'audio/mpeg': '.mp3', 'video/mp4': '.mp4',
  'text/plain': '.txt'
};

function extForMime(mime) {
  const m = (mime || '').split(';')[0].trim().toLowerCase();
  if (MIME_EXT[m]) return MIME_EXT[m];
  if (m.includes('json')) return '.json';
  if (m.includes('xml')) return '.xml';
  const sub = /^[a-z]+\/([a-z0-9]+)$/.exec(m);
  return sub ? `.${sub[1]}` : '.txt';
}

const responseLensEmitter = new vscode.EventEmitter();

const responseLensProvider = {
  onDidChangeCodeLenses: responseLensEmitter.event,
  provideCodeLenses(doc) {
    const lenses = [];
    let idx = 0;
    for (let i = 0; i < doc.lineCount && idx < bodies.length; i++) {
      if (!STATUS_LINE.test(doc.lineAt(i).text)) continue;
      const range = new vscode.Range(i, 0, i, 0);
      lenses.push(new vscode.CodeLens(range, { title: '$(eye) Open in viewer', command: 'httpClient.openBody', arguments: [idx] }));
      if (/html/.test(bodies[idx].mimeType || '')) {
        lenses.push(new vscode.CodeLens(range, { title: '$(globe) Open in browser', command: 'httpClient.openBody', arguments: [idx, true] }));
      }
      lenses.push(new vscode.CodeLens(range, { title: '$(save) Save as…', command: 'httpClient.saveBody', arguments: [idx] }));
      idx++;
    }
    return lenses;
  }
};

// "Open in viewer" always writes to the same file, so its tab shows the latest response.
let viewerDir;

function canViewInVsCode(res) {
  return !isBinaryResponse(res) || /^image\/|application\/pdf/.test(res.mimeType || '');
}

function writeViewerFile(res) {
  if (!viewerDir) viewerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'http-client-'));
  // The extension decides how VS Code shows the file, so it follows the content type.
  const file = path.join(viewerDir, `response${extForMime(res.mimeType)}`);
  const binary = isBinaryResponse(res);
  const pretty = !binary && typeof res.parsedBody === 'object' && res.parsedBody !== null
    ? JSON.stringify(res.parsedBody, null, 2) : res.text;
  fs.writeFileSync(file, binary ? res.bodyBuffer : pretty);
  return vscode.Uri.file(file);
}

// Open tabs showing a viewer file (text editor, image or PDF preview).
function viewerTabs() {
  if (!viewerDir) return [];
  return vscode.window.tabGroups.all.flatMap(g => g.tabs).filter(t =>
    t.input && t.input.uri instanceof vscode.Uri && t.input.uri.scheme === 'file' &&
    path.dirname(t.input.uri.fsPath) === viewerDir);
}

// Shows the file where the viewer already is, and closes viewer tabs of another
// content type (e.g. an image tab when the latest response is JSON).
async function showInViewer(uri) {
  const tabs = viewerTabs();
  const viewColumn = tabs.length ? tabs[0].group.viewColumn : vscode.ViewColumn.Beside;
  await vscode.commands.executeCommand('vscode.open', uri, { viewColumn, preserveFocus: true, preview: false });
  const stale = tabs.filter(t => t.input.uri.fsPath !== uri.fsPath);
  if (stale.length) await vscode.window.tabGroups.close(stale, true);
}

async function openBody(idx, external) {
  const res = bodies[idx];
  if (!res) return;
  const uri = writeViewerFile(res);
  if (!external && canViewInVsCode(res)) await showInViewer(uri);
  else await vscode.env.openExternal(uri);
}

// After a run, an open viewer tab switches to the last response. VS Code reloads
// a file that changes on disk, so only a different content type needs a new tab.
async function refreshViewer() {
  const res = bodies[bodies.length - 1];
  if (!res || !canViewInVsCode(res) || !viewerTabs().length) return;
  const uri = writeViewerFile(res);
  if (!viewerTabs().some(t => t.input.uri.fsPath === uri.fsPath)) await showInViewer(uri);
}

async function saveBody(idx) {
  const res = bodies[idx];
  if (!res) return;
  const target = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(path.join(os.homedir(), `response${extForMime(res.mimeType)}`)) });
  if (target) await vscode.workspace.fs.writeFile(target, res.bodyBuffer);
}

async function showResponse(doc, content, reveal = false) {
  const uri = responseUriFor(doc);
  responses.set(uri.toString(), content);
  responseEmitter.fire(uri);
  const group = vscode.window.tabGroups.all.find(g => g.tabs.some(t =>
    t.input instanceof vscode.TabInputText && t.input.uri.toString() === uri.toString()));
  if (group && !reveal) return;
  let rdoc = await vscode.workspace.openTextDocument(uri);
  if (rdoc.languageId !== 'http-client-response') {
    rdoc = await vscode.languages.setTextDocumentLanguage(rdoc, 'http-client-response');
  }
  const cfg = vscode.workspace.getConfiguration('httpClient');
  await vscode.window.showTextDocument(rdoc, {
    viewColumn: group ? group.viewColumn
      : cfg.get('responseViewColumn') === 'active' ? vscode.ViewColumn.Active : vscode.ViewColumn.Beside,
    preserveFocus: true,
    preview: false
  });
}

// ------------------------------------------------------------------ running

function persistState() {
  ctxGlobal.workspaceState.update('httpClient.globals', globals);
  ctxGlobal.workspaceState.update('httpClient.cookies', cookieJar.toJSON());
}

function resolveTarget(uriArg, lineArg) {
  let editor = vscode.window.activeTextEditor;
  let doc = editor && editor.document;
  if (uriArg instanceof vscode.Uri) {
    doc = vscode.workspace.textDocuments.find(d => d.uri.toString() === uriArg.toString()) || doc;
  }
  if (!doc || doc.languageId !== LANG) {
    vscode.window.showWarningMessage('Open a .http file to send a request.');
    return null;
  }
  const line = typeof lineArg === 'number' ? lineArg
    : editor && editor.document === doc ? editor.selection.active.line : 0;
  return { doc, line };
}

function makeContext(doc, parsed, envName = selectedEnv()) {
  const cfg = vscode.workspace.getConfiguration('httpClient');
  const envs = loadEnvironments(doc);
  if (envName && !envs.names.includes(envName)) {
    output.appendLine(`Environment "${envName}" not found – running without environment.`);
  }
  return {
    fileVars: parsed.fileVariables,
    envVars: envs.get(envs.names.includes(envName) ? envName : null),
    envName,
    envFound: envs.names.includes(envName),
    resolveAuthToken: (id, envVars) => {
      if (!vscode.workspace.isTrusted) throw new Error('OAuth2: trust this workspace before starting a browser login');
      return resolveAuthToken(id, envVars, JSON.stringify([envs.files && envs.files.dir, envName]));
    },
    globals,
    globalHeaders,
    projectRoot: (vscode.workspace.getWorkspaceFolder(doc.uri) || { uri: { fsPath: baseDirFor(doc) } }).uri.fsPath,
    baseDir: baseDirFor(doc),
    cookieJar,
    timeoutMs: cfg.get('timeoutSeconds', 60) * 1000,
    followRedirects: cfg.get('followRedirects', true)
  };
}

function logResult(r, req) {
  const ts = new Date().toLocaleTimeString();
  const status = r.error ? `ERROR ${r.error}` : `${r.response.status} ${r.response.statusText} (${r.response.durationMs} ms)`;
  // "# @no-log": the request itself is not written to the log, only the output of its scripts
  if (!req.tags['no-log']) output.appendLine(`[${ts}] ${r.request ? `${r.request.method} ${r.request.url}` : r.title} → ${status}`);
  r.logs.forEach(l => output.appendLine(`    ${l}`));
  r.tests.forEach(t => output.appendLine(`    ${t.passed ? '✓' : '✗'} ${t.name}${t.passed ? '' : `: ${t.error}`}`));
}

async function execute(doc, requests) {
  if (vscode.workspace.getConfiguration('httpClient').get('saveAllBeforeRequest', true)) await vscode.workspace.saveAll(false);
  await runAndShow(doc, requests, makeContext(doc, parse(doc.getText())));
}

/** Sends the requests and shows the responses; returns the results. Only `uri` of the document is needed. */
async function runAndShow(doc, requests, ctx) {
  const cfg = vscode.workspace.getConfiguration('httpClient');
  const results = [];
  const environment = !ctx.envName ? 'none' : ctx.envFound ? ctx.envName : `${ctx.envName} (not found – none used)`;
  const pending = requests.map(r => `// Sending ${r.name || r.title || `${r.method} ${r.url}`} …`).join('\n');
  await showResponse(doc, pending + '\n');

  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Window, title: 'HTTP-Client: sending request' },
    async () => {
      for (const req of requests) {
        const r = await runRequest(req, ctx);
        results.push(r);
        logResult(r, req);
        bodies = results.filter(x => x.response).map(x => x.response);
        responses.set(responseUriFor(doc).toString(),
          formatResults(results, { prettyJson: cfg.get('prettyPrintJson', true), environment }));
        responseEmitter.fire(responseUriFor(doc));
        responseLensEmitter.fire();
      }
    });
  persistState();
  await refreshViewer();

  const failed = results.flatMap(r => r.tests).filter(t => !t.passed).length;
  const errors = results.filter(r => r.error).length;
  const badStatus = results.filter(r => !r.error && r.response && r.response.status >= 400).length;
  if (errors || badStatus) {
    await showResponse(doc, responses.get(responseUriFor(doc).toString()), true);
  }
  if (errors) vscode.window.setStatusBarMessage(`$(error) HTTP-Client: ${errors} request(s) failed`, 5000);
  else if (failed) vscode.window.setStatusBarMessage(`$(warning) HTTP-Client: ${failed} test(s) failed`, 5000);
  return results;
}

async function sendRequest(uriArg, lineArg) {
  const t = resolveTarget(uriArg, lineArg);
  if (!t) return;
  const parsed = parse(t.doc.getText());
  const req = findRequestAt(parsed, t.line);
  if (!req) { vscode.window.showWarningMessage('No request found at cursor.'); return; }
  rememberLastRun({ uri: t.doc.uri, line: t.line });
  await execute(t.doc, [req]);
}

async function runAll(uriArg) {
  const t = resolveTarget(uriArg, 0);
  if (!t) return;
  const parsed = parse(t.doc.getText());
  if (!parsed.requests.length) { vscode.window.showWarningMessage('No requests in this file.'); return; }
  rememberLastRun({ uri: t.doc.uri, all: true });
  await execute(t.doc, parsed.requests);
}

/** How a request is listed: by its name, else its title, else its method and URL. */
function requestLabel(req) {
  const target = `${req.method} ${req.url}`;
  return { label: req.name || req.title || target, target };
}

/** The .http file to pick a request from: the active one, else the file of the last run, else any open one. */
async function requestFileAnchor() {
  const editor = vscode.window.activeTextEditor;
  if (editor && editor.document.languageId === LANG) return editor.document;
  if (lastRun) {
    const open = vscode.workspace.textDocuments.find(d => d.uri.toString() === lastRun.uri.toString());
    if (open) return open;
    try { return await vscode.workspace.openTextDocument(lastRun.uri); } catch (e) { /* fall through */ }
  }
  return vscode.workspace.textDocuments.find(d => d.languageId === LANG) || null;
}

async function pickRequest() {
  const doc = await requestFileAnchor();
  if (!doc) { vscode.window.showWarningMessage('Open a .http file to pick a request from.'); return; }
  const parsed = parse(doc.getText());
  if (!parsed.requests.length) { vscode.window.showWarningMessage('No requests in this file.'); return; }
  const last = lastRun && !lastRun.all && lastRun.uri.toString() === doc.uri.toString()
    ? findRequestAt(parsed, lastRun.line) : null;
  const items = parsed.requests.map(req => {
    const { label, target } = requestLabel(req);
    return {
      label: req === last ? `$(history) ${label}` : label,
      description: label === target ? '' : target,
      detail: `line ${req.line + 1}`,
      req
    };
  });
  const picked = await vscode.window.showQuickPick(items, {
    placeHolder: `Send a request from ${path.basename(doc.uri.path)}`,
    matchOnDescription: true
  });
  if (!picked) return;
  rememberLastRun({ uri: doc.uri, line: picked.req.line });
  await execute(doc, [picked.req]);
}

function rememberLastRun(run) {
  lastRun = run;
  ctxGlobal.workspaceState.update('httpClient.lastRun', { ...run, uri: run.uri.toString() });
}

async function resendLast() {
  if (!lastRun) { vscode.window.showWarningMessage('No request has been sent yet.'); return; }
  let doc = vscode.workspace.textDocuments.find(d => d.uri.toString() === lastRun.uri.toString());
  if (!doc) {
    try {
      doc = await vscode.workspace.openTextDocument(lastRun.uri);
    } catch (e) {
      vscode.window.showWarningMessage(`Cannot open ${lastRun.uri.fsPath}: ${e.message}`);
      return;
    }
  }
  const parsed = parse(doc.getText());
  const requests = lastRun.all ? parsed.requests : [findRequestAt(parsed, lastRun.line)].filter(Boolean);
  if (!requests.length) { vscode.window.showWarningMessage('The last request no longer exists.'); return; }
  await execute(doc, requests);
}

async function copyAsCurl() {
  const t = resolveTarget();
  if (!t) return;
  const parsed = parse(t.doc.getText());
  const req = findRequestAt(parsed, t.line);
  if (!req) return;
  const ctx = makeContext(t.doc, parsed);
  try {
    const built = buildRequest(req, {
      requestVars: {}, fileVars: ctx.fileVars, globals: ctx.globals, envVars: ctx.envVars
    }, ctx.baseDir);
    await vscode.env.clipboard.writeText(toCurl(built));
    vscode.window.setStatusBarMessage('$(check) cURL command copied', 3000);
  } catch (e) {
    vscode.window.showErrorMessage(`Cannot build request: ${e.message}`);
  }
}

// ------------------------------------------------------------------ AI agents

const AGENT_TOOLS = manifest.contributes.languageModelTools;
const AGENT_PERMISSIONS = 'httpClient.agentEnvironments';
const APPROVAL_TIMEOUT_MS = 120000;
const mcpDir = () => path.join(os.homedir(), '.http-client-mcp');

/**
 * Asks before an agent sends a request, until the user allows the environment for good. That is kept
 * in the workspace state and not in the settings: an agent could change .vscode/settings.json.
 */
async function approveAgentRequest({ fsPath, file, line, target, environment }) {
  const files = findEnvFiles({ uri: vscode.Uri.file(fsPath) });
  const key = JSON.stringify([files ? files.dir : null, environment]);
  const allowed = ctxGlobal.workspaceState.get(AGENT_PERMISSIONS, []);
  if (allowed.includes(key)) return true;
  const ONCE = 'Allow Once';
  const ALWAYS = environment ? `Always Allow for "${environment}"` : 'Always Allow without Environment';
  const shown = target.length > 200 ? `${target.slice(0, 200)}…` : target;
  // Not modal: a key pressed while typing elsewhere must not allow anything.
  let timer;
  const answer = await Promise.race([
    vscode.window.showWarningMessage(
      `An AI agent wants to send ${shown} (${file}:${line}) ${environment ? `with the environment "${environment}"` : 'without an environment'}.`,
      ONCE, ALWAYS, 'Deny'),
    new Promise(resolve => { timer = setTimeout(resolve, APPROVAL_TIMEOUT_MS); })
  ]);
  clearTimeout(timer);
  if (answer === ALWAYS) {
    await ctxGlobal.workspaceState.update(AGENT_PERMISSIONS, [...ctxGlobal.workspaceState.get(AGENT_PERMISSIONS, []), key]);
  }
  return answer === ONCE || answer === ALWAYS;
}

// Agents work with the files on disk, so that is what is sent – not the unsaved text of an editor.
const agentTools = createAgentTools({
  isTrusted: () => vscode.workspace.isTrusted,
  folders: () => (vscode.workspace.workspaceFolders || []).filter(f => f.uri.scheme === 'file').map(f => f.uri.fsPath),
  listFiles: async () => (await vscode.workspace.findFiles('**/*.{http,rest}', '**/{node_modules,.git}/**')).map(uri => uri.fsPath),
  readFile: readText,
  hasUnsavedChanges: fsPath => vscode.workspace.textDocuments.some(d => d.isDirty && d.uri.scheme === 'file' && d.uri.fsPath === fsPath),
  environments: fsPath => {
    const envs = loadEnvironments({ uri: vscode.Uri.file(fsPath) });
    return {
      names: envs.names, selected: selectedEnv(),
      variables: name => Object.keys(envs.get(name)).filter(v => !SETTINGS.has(v)),
      secrets: name => {
        const resolve = makeResolver({ envVars: envs.get(name), globals });
        return secretValues(envs.files && readJson(envs.files.priv), text => substitute(text, resolve));
      }
    };
  },
  approve: approveAgentRequest,
  send: async ({ fsPath, parsed, req, environment }) => {
    const doc = { uri: vscode.Uri.file(fsPath) };
    const ctx = makeContext(doc, parsed, environment);
    const tokens = [];
    const resolveToken = ctx.resolveAuthToken;
    ctx.resolveAuthToken = async (...args) => {
      const token = await resolveToken(...args);
      tokens.push(token);
      return token;
    };
    output.appendLine(`An AI agent sends ${req.method} ${req.url} (${path.basename(fsPath)}:${req.line + 1})`);
    const [result] = await runAndShow(doc, [req], ctx);
    return { result, tokens };
  }
});

/** The tools for the agent mode of VS Code; versions before 1.95 do not have them. */
function registerAgentTools() {
  if (!vscode.lm || !vscode.lm.registerTool) return [];
  return AGENT_TOOLS.map(({ name }) => vscode.lm.registerTool(name, {
    prepareInvocation({ input }) {
      if (name !== 'httpclient_send_request') return undefined;
      let request;
      try { request = agentTools.prepare(input); } catch (e) { return undefined; } // invoke reports it
      const { file, line, label, target, environment } = request;
      return {
        invocationMessage: `Sending ${label}`,
        confirmationMessages: {
          title: 'Send HTTP request?',
          message: `${target}\n\n${file}:${line}, environment: ${environment || 'none'}`
        }
      };
    },
    async invoke({ input }) {
      const { text, isError } = await agentTools.call(name, input);
      if (isError) throw new Error(text);
      return new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(text)]);
    }
  }));
}

// The MCP server of this window, while `httpClient.mcp.enabled` is on. Changes wait for each other.
let mcpServer;
let mcpChange = Promise.resolve();
let deactivated = false;

function updateMcpServer() {
  mcpChange = mcpChange.then(async () => {
    const enabled = vscode.workspace.getConfiguration('httpClient').get('mcp.enabled', false);
    const folders = (vscode.workspace.workspaceFolders || []).filter(f => f.uri.scheme === 'file').map(f => f.uri.fsPath);
    if (!enabled || !folders.length) {
      stopMcpServer();
    } else if (mcpServer) {
      mcpServer.setFolders(folders);
    } else {
      installBridge(path.join(__dirname, 'mcp', 'bridge.js'), mcpDir());
      mcpServer = await startServer({
        dir: mcpDir(), folders,
        handle: createRpcHandler({
          version: manifest.version,
          tools: AGENT_TOOLS.map(t => ({ name: t.name, title: t.displayName, description: t.modelDescription, inputSchema: t.inputSchema })),
          call: agentTools.call
        })
      });
      if (deactivated) stopMcpServer();
    }
  }).catch(e => { output.appendLine(`MCP server: ${e.message}`); });
  return mcpChange;
}

function stopMcpServer() {
  if (mcpServer) mcpServer.dispose();
  mcpServer = undefined;
}

/** Turns the MCP server on and offers what is needed to connect an agent. */
async function setUpMcp() {
  await vscode.workspace.getConfiguration('httpClient').update('mcp.enabled', true, vscode.ConfigurationTarget.Global);
  await updateMcpServer();
  if (!mcpServer) {
    vscode.window.showErrorMessage('The MCP server is not running. Open a folder first; details are in the HTTP-Client output.');
    return;
  }
  const bridge = path.join(mcpDir(), 'bridge.js');
  const CLAUDE = 'Copy Command for Claude Code';
  const JSON_CONFIG = 'Copy JSON Configuration';
  const choice = await vscode.window.showInformationMessage(
    'The MCP server is on. Connect your agent once: run the command for Claude Code in a terminal, or add the JSON configuration to another agent. Node.js has to be installed.',
    CLAUDE, JSON_CONFIG);
  if (choice === CLAUDE) {
    await vscode.env.clipboard.writeText(`claude mcp add --scope user http-client -- node "${bridge}"`);
  } else if (choice === JSON_CONFIG) {
    await vscode.env.clipboard.writeText(JSON.stringify({ mcpServers: { 'http-client': { command: 'node', args: [bridge] } } }, null, 2));
  } else {
    return;
  }
  vscode.window.setStatusBarMessage('$(check) Copied', 3000);
}

async function resetAgentPermissions() {
  await ctxGlobal.workspaceState.update(AGENT_PERMISSIONS, []);
  vscode.window.showInformationMessage('AI agents have to ask again before they send requests in this workspace.');
}

// ------------------------------------------------------------------ editor features

const codeLensEmitter = new vscode.EventEmitter();
const codeLensProvider = {
  onDidChangeCodeLenses: codeLensEmitter.event,
  provideCodeLenses(doc) {
    const parsed = parse(doc.getText());
    const lenses = [];
    if (parsed.requests.length) {
      const top = new vscode.Range(0, 0, 0, 0);
      lenses.push(new vscode.CodeLens(top, { title: '▶▶ Run all requests', command: 'httpClient.runAll', arguments: [doc.uri] }));
      lenses.push(new vscode.CodeLens(top, {
        title: `Environment: ${selectedEnv() || 'none'}`, command: 'httpClient.selectEnvironment'
      }));
    }
    for (const r of parsed.requests) {
      const range = new vscode.Range(r.line, 0, r.line, 0);
      lenses.push(new vscode.CodeLens(range, {
        title: '▶ Send Request', command: 'httpClient.sendRequest', arguments: [doc.uri, r.line]
      }));
    }
    return lenses;
  }
};

// The requests in the Outline view, the breadcrumbs and Go to Symbol in Editor.
const documentSymbolProvider = {
  provideDocumentSymbols(doc) {
    return parse(doc.getText()).requests.map(req => {
      const { label, target } = requestLabel(req);
      const range = new vscode.Range(req.startLine, 0, req.endLine, doc.lineAt(req.endLine).text.length);
      const selection = new vscode.Range(req.line, 0, req.line, doc.lineAt(req.line).text.length);
      return new vscode.DocumentSymbol(label, label === target ? '' : target, vscode.SymbolKind.Function, range, selection);
    });
  }
};

// The variables as seen by the request at the given line (its own in-place variables included).
function variableState(doc, line) {
  const parsed = parse(doc.getText());
  const envs = loadEnvironments(doc);
  const envName = selectedEnv();
  const req = line === undefined ? null : parsed.requests.find(r => r.startLine <= line && line <= r.endLine);
  return {
    parsed, envs,
    state: {
      requestVars: {}, localVars: req ? req.variables : {}, fileVars: parsed.fileVariables, globals,
      envVars: envs.get(envs.names.includes(envName) ? envName : null)
    }
  };
}

// A file after < (body or script), <@ (body with variables), > (response handler), or >> (save the response).
const FILE_LINE_RE = /^\s*(<@?|>>!?|>)[ \t]+([^\s{%]*)$/;

function fileCompletions(doc, pos, before) {
  const m = FILE_LINE_RE.exec(before);
  if (!m) return undefined;
  const typed = m[2];
  const dirPart = typed.slice(0, typed.lastIndexOf('/') + 1);
  let entries;
  try {
    entries = fs.readdirSync(path.resolve(baseDirFor(doc), dirPart || '.'), { withFileTypes: true });
  } catch (e) {
    return [];
  }
  const range = new vscode.Range(pos.line, pos.character - (typed.length - dirPart.length), pos.line, pos.character);
  const handler = m[1] === '>';
  return entries
    .filter(e => (typed.length > dirPart.length || !e.name.startsWith('.'))
      && (!handler || e.isDirectory() || /\.[cm]?js$/.test(e.name)))
    .map(e => {
      const dir = e.isDirectory();
      const label = dir ? `${e.name}/` : e.name;
      const item = new vscode.CompletionItem(label, dir ? vscode.CompletionItemKind.Folder : vscode.CompletionItemKind.File);
      item.insertText = label;
      item.range = range;
      item.sortText = `${dir ? 0 : 1}_${e.name.toLowerCase()}`;
      if (dir) item.command = { command: 'editor.action.triggerSuggest', title: 'Suggest' };
      return item;
    });
}

// Variable names of all environments (including the shared "$shared" one).
function environmentKeys(envs) {
  const keys = new Set();
  envs.names.forEach(n => Object.keys(envs.get(n)).forEach(k => keys.add(k)));
  Object.keys(envs.get(null)).forEach(k => keys.add(k));
  return keys;
}

const markdown = text => new vscode.MarkdownString(text);
// Text with a link to the matching section of the documentation.
const docMd = (text, anchor) => markdown(`${text}\n\n[📖 Documentation](${intellisense.docsUrl(anchor)})`);

// Methods, tags, headers and the script API, depending on where the cursor is.
function contextCompletions(doc, pos) {
  const lines = doc.getText().split(/\r?\n/);
  const ctx = intellisense.contextAt(lines, pos.line, pos.character);
  const K = vscode.CompletionItemKind;
  const rangeOf = typed => new vscode.Range(pos.line, pos.character - typed.length, pos.line, pos.character);
  const item = (label, kind, range, props) => Object.assign(new vscode.CompletionItem(label, kind), { range }, props);

  switch (ctx.kind) {
    case 'requestStart': {
      const range = rangeOf(ctx.typed);
      return intellisense.METHODS.map((m, i) => item(m, K.Keyword, range, {
        insertText: `${m} `, detail: 'HTTP method', sortText: String(i).padStart(2, '0'),
        documentation: docMd(intellisense.METHOD_DOCS[m], 'request-line')
      }));
    }
    case 'httpVersion': {
      const range = rangeOf(ctx.typed);
      return intellisense.HTTP_VERSIONS.map(v => item(v, K.Keyword, range, {
        detail: 'HTTP version', documentation: docMd(intellisense.HTTP_VERSION_DOC, 'request-line')
      }));
    }
    case 'tag': {
      const range = rangeOf(ctx.typed);
      return intellisense.TAGS.map(([name, example, doc]) => item(name, K.Keyword, range, {
        insertText: /^(name|timeout|connection-timeout)$/.test(name) ? `${name} ` : name, detail: example, documentation: docMd(doc, '4-tags')
      }));
    }
    case 'headerName': {
      const range = rangeOf(ctx.typed);
      // After the name, the values of the header are suggested right away.
      const retrigger = { command: 'editor.action.triggerSuggest', title: 'Suggest values' };
      return intellisense.HEADERS.map(([name, doc]) => item(name, K.Field, range, {
        insertText: `${name}: `, detail: 'header', documentation: docMd(doc, 'headers'),
        command: intellisense.HEADER_VALUES[name.toLowerCase()] ? retrigger : undefined
      }));
    }
    case 'headerValue': {
      const values = intellisense.HEADER_VALUES[ctx.name.toLowerCase()];
      if (!values) return undefined;
      const range = rangeOf(ctx.typed);
      const docs = intellisense.HEADER_VALUE_DOCS[ctx.name.toLowerCase()] || {};
      return values.map((v, i) => item(v, K.Value, range, {
        sortText: String(i).padStart(2, '0'),
        documentation: docs[v] ? docMd(docs[v][0], docs[v][1]) : undefined
      }));
    }
    case 'script': {
      const found = intellisense.scriptCompletions(ctx.before, ctx.scriptKind);
      if (!found) return undefined;
      const range = rangeOf(found.typed);
      if (found.names) {
        const { envs, state } = variableState(doc);
        const set = scriptNames(doc, pos.line);
        const names = {
          global: () => [...Object.keys(globals), ...set.global],
          environment: () => [...environmentKeys(envs)],
          file: () => Object.keys(state.fileVars),
          request: () => set.request
        }[found.names]();
        return [...new Set(names)].map(n => item(n, K.Variable, range, {
          detail: `${found.names} variable`, documentation: docMd(`\`${n}\``, 'kinds-of-variables')
        }));
      }
      return Object.entries(found.members).map(([name, e]) => item(name, e.kind === 'method' ? K.Method : K.Property, range, {
        detail: e.detail, documentation: docMd(e.doc, e.anchor),
        insertText: e.snippet ? new vscode.SnippetString(e.snippet) : name
      }));
    }
  }
  return undefined;
}

const completionProvider = {
  provideCompletionItems(doc, pos) {
    const before = doc.lineAt(pos.line).text.slice(0, pos.character);
    const files = fileCompletions(doc, pos, before);
    if (files) return files;
    if (!/\{\{[^}]*$/.test(before)) return contextCompletions(doc, pos);
    const { envs, state } = variableState(doc, pos.line);
    const items = [];
    const add = (name, detail, kind, documentation) => {
      const it = new vscode.CompletionItem(name, kind);
      it.detail = detail;
      it.documentation = documentation;
      items.push(it);
    };
    // The current value, as it would be sent
    const valueDoc = name => {
      const info = describeVariable(state, name);
      const value = info ? String(info.value) : '';
      return docMd(`Current value (${info ? info.source : 'unresolved'}):\n\n\`\`\`text\n${value}\n\`\`\``, 'kinds-of-variables');
    };
    const V = vscode.CompletionItemKind.Variable;
    Object.keys(state.localVars).forEach(k => add(k, 'request variable (this request only)', V, valueDoc(k)));
    environmentKeys(envs).forEach(k => add(k, 'environment variable', V, valueDoc(k)));
    Object.keys(state.fileVars).forEach(k => add(k, 'file variable', V, valueDoc(k)));
    Object.keys(globals).forEach(k => add(k, 'global variable (client.global)', V, valueDoc(k)));
    // Variables that scripts of this file set; they have no value before the script has run.
    const set = scriptNames(doc, pos.line);
    const addSet = (names, detail) => names.filter(n => !items.some(i => i.label === n)).forEach(n =>
      add(n, detail, V, docMd('Set by a script; it has a value once the script has run.', 'kinds-of-variables')));
    addSet(set.request, 'request variable (set by a script)');
    addSet(set.global, 'global variable (set by a script)');
    DYNAMIC_VARIABLES.forEach(([n, d]) => add(n, d, vscode.CompletionItemKind.Function, docMd(d, 'dynamic-variables')));
    return items;
  }
};

// The files that a document refers to with < <@ > and >>, with where the path is. A path with
// a variable in it is not resolved.
function fileReferences(doc) {
  const base = baseDirFor(doc);
  return fileReferencesIn(doc.getText()).map(ref => {
    const target = path.resolve(base, ref.path);
    return {
      ...ref, target, exists: fs.existsSync(target),
      range: new vscode.Range(ref.line, ref.start, ref.line, ref.end)
    };
  });
}

// ------------------------------------------------------------------ moving files

const updatePathsSetting = () => vscode.workspace.getConfiguration('httpClient').get('updatePathsOnFileMove', 'prompt');
// The edits for a move, from the moment before it to the moment after it.
const pendingMoveEdits = new Map();
const renameKey = files => files.map(({ oldUri, newUri }) => `${oldUri.fsPath}\n${newUri.fsPath}`).join('\n');

// The text of a file as in the editor (without the byte order mark), or undefined if it cannot be read.
function readText(fsPath) {
  try { return fs.readFileSync(fsPath, 'utf8').replace(/^\uFEFF/, ''); } catch (e) { return undefined; }
}

// The .http files with their current text: the editor's for open ones, which may not be saved.
async function httpFiles() {
  const uris = await vscode.workspace.findFiles('**/*.{http,rest}', '**/{node_modules,.git}/**');
  const open = new Map(vscode.workspace.textDocuments
    .filter(doc => doc.uri.scheme === 'file' && doc.languageId === LANG)
    .map(doc => [path.resolve(doc.uri.fsPath), doc.getText()]));
  for (const uri of uris) {
    const key = path.resolve(uri.fsPath);
    if (open.has(key)) continue;
    const text = readText(key);
    if (text !== undefined) open.set(key, text); // otherwise gone in the meantime
  }
  return [...open].map(([fsPath, text]) => ({ fsPath, text }));
}

// The paths are worked out before the move, while the files are still at their old locations,
// and changed after it, in the .http files at their new locations.
function willRenameFiles(event) {
  if (updatePathsSetting() === 'never') return;
  const renames = event.files
    .filter(({ oldUri, newUri }) => oldUri.scheme === 'file' && newUri.scheme === 'file')
    .map(({ oldUri, newUri }) => ({ oldPath: oldUri.fsPath, newPath: newUri.fsPath }));
  if (!renames.length) return;
  event.waitUntil(httpFiles().then(files => {
    pendingMoveEdits.set(renameKey(event.files), movedReferenceEdits(files, renames));
  }));
}

async function didRenameFiles(event) {
  const key = renameKey(event.files);
  const edits = pendingMoveEdits.get(key);
  pendingMoveEdits.delete(key);
  if (!edits || !edits.length) return;

  if (updatePathsSetting() === 'prompt') {
    const files = new Set(edits.map(edit => edit.fsPath)).size;
    const answer = await vscode.window.showInformationMessage(
      `Update the file paths in ${files === 1 ? '1 .http file' : `${files} .http files`}?`,
      'Yes', 'No', 'Always', 'Never');
    if (answer === 'Always' || answer === 'Never') {
      await vscode.workspace.getConfiguration('httpClient')
        .update('updatePathsOnFileMove', answer.toLowerCase(), vscode.ConfigurationTarget.Global);
    }
    if (answer !== 'Yes' && answer !== 'Always') return;
  }

  const workspaceEdit = new vscode.WorkspaceEdit();
  for (const edit of edits) {
    workspaceEdit.replace(vscode.Uri.file(edit.fsPath),
      new vscode.Range(edit.line, edit.start, edit.line, edit.end), edit.newText);
  }
  await vscode.workspace.applyEdit(workspaceEdit);
}

// ------------------------------------------------------------------ definition, references, rename

// What identifies a document in the index: the path of a file, otherwise (untitled, git, …) its URI.
const indexKey = doc => (doc.uri.scheme === 'file' ? path.resolve(doc.uri.fsPath) : doc.uri.toString());

/** Index of the variables in the given .http files ({ fsPath, text }) and in `doc`, with the files they use. */
function indexVariables(files, doc) {
  const open = new Map(vscode.workspace.textDocuments
    .filter(d => d.uri.scheme === 'file').map(d => [path.resolve(d.uri.fsPath), d.getText()]));
  const read = fsPath => (open.has(fsPath) ? open.get(fsPath) : readText(fsPath));
  const key = indexKey(doc);
  const envDirs = new Set();
  const withEnvDir = (file, anchor) => {
    const env = findEnvFiles(anchor);
    if (env) envDirs.add(path.resolve(env.dir));
    return { ...file, envDir: env ? path.resolve(env.dir) : undefined };
  };
  const all = files.filter(f => f.fsPath !== key).map(f => withEnvDir(f, { uri: vscode.Uri.file(f.fsPath) }));
  if (doc.languageId === LANG) all.push(withEnvDir({ fsPath: key, text: doc.getText(), dir: baseDirFor(doc) }, doc));
  else envDirs.add(path.dirname(key));
  const envFiles = [...envDirs].flatMap(dir => [ENV_FILE, PRIVATE_ENV_FILE].map(name => path.join(dir, name)))
    .map(fsPath => ({ fsPath, text: fsPath === key ? doc.getText() : read(fsPath) }))
    .filter(f => f.text !== undefined);
  return buildIndex({ httpFiles: all, envFiles, readLinked: read });
}

/** Names of variables set by the scripts of this file, for the request at the line. */
function scriptNames(doc, line) {
  return indexVariables([], doc).scriptNames(indexKey(doc), line);
}

const rangeOfOccurrence = o => new vscode.Range(o.line, o.start, o.line, o.end);

/** The variable at a position, looked up in the whole workspace; undefined if there is none. */
async function variableAt(doc, pos) {
  const index = indexVariables(await httpFiles(), doc);
  const key = indexKey(doc);
  const occurrence = index.occurrenceAt(key, pos.line, pos.character);
  const location = o => new vscode.Location(o.fsPath === key ? doc.uri : vscode.Uri.file(o.fsPath), rangeOfOccurrence(o));
  return occurrence && { index, occurrence, location };
}

const definitionProvider = {
  async provideDefinition(doc, pos) {
    const at = await variableAt(doc, pos);
    return at && at.index.definitions(at.occurrence, selectedEnv()).map(at.location);
  }
};

const referenceProvider = {
  async provideReferences(doc, pos, context) {
    const at = await variableAt(doc, pos);
    return at && at.index.references(at.occurrence)
      .filter(o => context.includeDeclaration || !o.definition).map(at.location);
  }
};

const renameProvider = {
  // VS Code shows the message of a thrown error.
  async prepareRename(doc, pos) {
    const at = await variableAt(doc, pos);
    if (!at) {
      const dynamic = doc.getWordRangeAtPosition(pos, /\{\{\s*\$[^{}]*\}\}/);
      throw new Error(dynamic ? 'Dynamic variables cannot be renamed.' : 'There is no variable to rename here.');
    }
    at.index.checkRenamable(at.occurrence);
    return { range: rangeOfOccurrence(at.occurrence), placeholder: at.occurrence.name };
  },
  async provideRenameEdits(doc, pos, newName) {
    const at = await variableAt(doc, pos);
    if (!at) return undefined;
    const workspaceEdit = new vscode.WorkspaceEdit();
    for (const edit of at.index.renameEdits(at.occurrence, newName.trim())) {
      const { uri, range } = at.location(edit);
      workspaceEdit.replace(uri, range, edit.newText);
    }
    return workspaceEdit;
  }
};

// Runs on every cursor move, so only this file (and what it uses) is read.
const highlightProvider = {
  provideDocumentHighlights(doc, pos) {
    const index = indexVariables([], doc);
    const key = indexKey(doc);
    const occurrence = index.occurrenceAt(key, pos.line, pos.character);
    return occurrence && index.references(occurrence).filter(o => o.fsPath === key).map(o => new vscode.DocumentHighlight(
      rangeOfOccurrence(o), o.definition ? vscode.DocumentHighlightKind.Write : vscode.DocumentHighlightKind.Read));
  }
};

const documentLinkProvider = {
  provideDocumentLinks(doc) {
    return fileReferences(doc).filter(ref => ref.exists).map(ref => {
      const link = new vscode.DocumentLink(ref.range, vscode.Uri.file(ref.target));
      link.tooltip = 'Open file';
      return link;
    });
  }
};

// A file that is read has to exist; one that is written is created.
function checkFiles(doc, diagnostics) {
  if (doc.languageId !== LANG) return;
  const missing = fileReferences(doc).filter(ref => !ref.exists && !ref.output).map(ref =>
    new vscode.Diagnostic(ref.range, `File not found: ${ref.path}`, vscode.DiagnosticSeverity.Error));
  if (missing.length) diagnostics.set(doc.uri, missing);
  else diagnostics.delete(doc.uri);
}

// Hovers for the script API, header names and tags.
function contextHover(doc, pos) {
  const lines = doc.getText().split(/\r?\n/);
  const text = lines[pos.line];
  const ctx = intellisense.contextAt(lines, pos.line, pos.character);
  const hover = (md, anchor, start, end) => new vscode.Hover(docMd(md, anchor), new vscode.Range(pos.line, start, pos.line, end));
  if (ctx.kind === 'script') {
    const found = intellisense.scriptEntryAt(text, pos.character, ctx.scriptKind);
    if (found) return hover(`\`${found.entry.detail}\`\n\n${found.entry.doc}`, found.entry.anchor, found.start, found.end);
    return undefined;
  }
  const help = intellisense.helpAt(lines, pos.line, pos.character);
  return help && hover(`**${help.title}**\n\n${help.doc}`, help.anchor, help.start, help.end);
}

const hoverProvider = {
  provideHover(doc, pos) {
    const range = doc.getWordRangeAtPosition(pos, /\{\{\s*[^{}]+?\s*\}\}/);
    if (!range) return contextHover(doc, pos);
    const name = doc.getText(range).slice(2, -2).trim();
    const { state } = variableState(doc, pos.line);
    const info = describeVariable(state, name);
    const md = new vscode.MarkdownString();
    const dynamic = DYNAMIC_VARIABLES.find(([n]) => n === name || n.split('(')[0] === name.split('(')[0]);
    if (!info) md.appendMarkdown(`**${name}** — _unresolved_ (environment: ${selectedEnv() || 'none'})`);
    else if (info.source === 'dynamic') md.appendMarkdown(`**${name}** — dynamic variable${dynamic ? `: ${dynamic[1]}` : ''}`);
    else md.appendMarkdown(`**${name}** (${info.source})\n\n`).appendCodeblock(String(info.value), 'text');
    const anchor = info && info.source === 'dynamic' ? 'dynamic-variables' : 'kinds-of-variables';
    md.appendMarkdown(`\n\n[📖 Documentation](${intellisense.docsUrl(anchor)})`);
    return new vscode.Hover(md, range);
  }
};

// The documentation is part of the package; without the Markdown preview it opens on GitHub.
async function openDocumentation() {
  const local = vscode.Uri.joinPath(ctxGlobal.extensionUri, 'docs', 'documentation.md');
  try {
    await vscode.workspace.fs.stat(local);
    await vscode.commands.executeCommand('markdown.showPreview', local);
  } catch (e) {
    await vscode.env.openExternal(vscode.Uri.parse(intellisense.docsUrl('')));
  }
}

// ------------------------------------------------------------------ activation

function activate(context) {
  ctxGlobal = context;
  output = vscode.window.createOutputChannel('HTTP-Client');
  globals = { ...context.workspaceState.get('httpClient.globals', {}) };
  cookieJar = new CookieJar(context.workspaceState.get('httpClient.cookies', []));
  const savedRun = context.workspaceState.get('httpClient.lastRun');
  lastRun = savedRun ? { ...savedRun, uri: vscode.Uri.parse(savedRun.uri) } : undefined;

  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBar.command = 'httpClient.selectEnvironment';
  updateStatusBar();

  const selector = { language: LANG };
  const envSelector = { scheme: 'file', pattern: `**/{${ENV_FILE},${PRIVATE_ENV_FILE}}` };
  const variableFiles = [selector, envSelector];
  const diagnostics = vscode.languages.createDiagnosticCollection('http-client');
  const checkAll = () => vscode.workspace.textDocuments.forEach(doc => checkFiles(doc, diagnostics));
  checkAll();
  visualEditor = new VisualEditorProvider(context, {
    environments: doc => ({ names: loadEnvironments(doc).names, current: selectedEnv() }),
    setEnvironment,
    send: sendRequest,
    runAll,
    editEnvironments
  });
  envEditor = new EnvironmentEditor(context, { current: selectedEnv, setEnvironment });
  const envChanged = () => { codeLensEmitter.fire(); visualEditor.refreshAll(); };
  const envWatcher = vscode.workspace.createFileSystemWatcher('**/http-client*.env.json');
  envWatcher.onDidChange(envChanged);
  envWatcher.onDidCreate(envChanged);
  envWatcher.onDidDelete(envChanged);

  context.subscriptions.push(
    output, statusBar, envWatcher, diagnostics,
    // A missing file can appear, and one that was there can go; there is no watcher for that.
    vscode.workspace.onDidCreateFiles(checkAll),
    vscode.workspace.onDidDeleteFiles(checkAll),
    vscode.workspace.onDidRenameFiles(checkAll),
    vscode.workspace.onWillRenameFiles(willRenameFiles),
    vscode.workspace.onDidRenameFiles(didRenameFiles),
    vscode.window.onDidChangeWindowState(state => { if (state.focused) checkAll(); }),
    vscode.window.onDidChangeActiveTextEditor(checkAll),
    vscode.workspace.onDidOpenTextDocument(doc => checkFiles(doc, diagnostics)),
    vscode.workspace.onDidChangeTextDocument(e => checkFiles(e.document, diagnostics)),
    vscode.workspace.onDidCloseTextDocument(doc => diagnostics.delete(doc.uri)),
    vscode.languages.registerDefinitionProvider(variableFiles, definitionProvider),
    vscode.languages.registerReferenceProvider(variableFiles, referenceProvider),
    vscode.languages.registerRenameProvider([...['file', 'untitled'].map(scheme => ({ language: LANG, scheme })), envSelector], renameProvider),
    vscode.languages.registerDocumentHighlightProvider(selector, highlightProvider),
    vscode.languages.registerDocumentLinkProvider(selector, documentLinkProvider),
    vscode.workspace.registerTextDocumentContentProvider(RESPONSE_SCHEME, responseProvider),
    vscode.languages.registerCodeLensProvider(selector, codeLensProvider),
    vscode.languages.registerDocumentSymbolProvider(selector, documentSymbolProvider),
    vscode.languages.registerCodeLensProvider({ language: 'http-client-response' }, responseLensProvider),
    vscode.commands.registerCommand('httpClient.openBody', openBody),
    vscode.commands.registerCommand('httpClient.openDocumentation', openDocumentation),
    vscode.commands.registerCommand('httpClient.saveBody', saveBody),
    vscode.languages.registerCompletionItemProvider(selector, completionProvider, '{', '/', ' ', '.', '@', ':', '"', "'"),
    vscode.languages.registerHoverProvider(selector, hoverProvider),
    vscode.window.onDidChangeActiveTextEditor(updateStatusBar),
    vscode.window.tabGroups.onDidChangeTabs(updateStatusBar),
    vscode.window.registerCustomEditorProvider(VISUAL_EDITOR, visualEditor, {
      webviewOptions: { retainContextWhenHidden: true }
    }),
    vscode.commands.registerCommand('httpClient.openVisualEditor', uri => openWith(uri, VISUAL_EDITOR)),
    vscode.commands.registerCommand('httpClient.openTextEditor', uri => openWith(uri, 'default')),
    vscode.commands.registerCommand('httpClient.sendRequest', sendRequest),
    vscode.commands.registerCommand('httpClient.runAll', runAll),
    vscode.commands.registerCommand('httpClient.resendLast', resendLast),
    vscode.commands.registerCommand('httpClient.pickRequest', pickRequest),
    vscode.commands.registerCommand('httpClient.selectEnvironment', selectEnvironment),
    vscode.commands.registerCommand('httpClient.copyAsCurl', copyAsCurl),
    vscode.commands.registerCommand('httpClient.createEnvFile', createEnvFile),
    vscode.commands.registerCommand('httpClient.editEnvironments', editEnvironments),
    vscode.commands.registerCommand('httpClient.showGlobals', () => {
      output.appendLine('Global variables (client.global):');
      output.appendLine(JSON.stringify(globals, null, 2));
      if (Object.keys(globalHeaders).length) {
        output.appendLine('Global headers (client.global.headers):');
        output.appendLine(JSON.stringify(globalHeaders, null, 2));
      }
      output.show(true);
    }),
    vscode.commands.registerCommand('httpClient.clearGlobals', () => {
      Object.keys(globals).forEach(k => delete globals[k]);
      Object.keys(globalHeaders).forEach(k => delete globalHeaders[k]);
      persistState();
      vscode.window.setStatusBarMessage('$(check) Global variables cleared', 3000);
    }),
    vscode.commands.registerCommand('httpClient.clearAuthTokens', () => {
      resolveAuthToken.clear();
      vscode.window.setStatusBarMessage('$(check) OAuth2 tokens cleared; the next request requires login', 3000);
    }),
    ...registerAgentTools(),
    { dispose: stopMcpServer },
    vscode.workspace.onDidChangeConfiguration(e => { if (e.affectsConfiguration('httpClient.mcp')) updateMcpServer(); }),
    vscode.workspace.onDidChangeWorkspaceFolders(updateMcpServer),
    vscode.commands.registerCommand('httpClient.setUpMcp', setUpMcp),
    vscode.commands.registerCommand('httpClient.resetAgentPermissions', resetAgentPermissions),
    vscode.commands.registerCommand('httpClient.clearCookies', () => {
      cookieJar.clear();
      persistState();
      vscode.window.setStatusBarMessage('$(check) Cookies cleared', 3000);
    })
  );
  deactivated = false;
  updateMcpServer();
}

function deactivate() {
  deactivated = true; // a server that is just starting is not kept
  stopMcpServer();
}

module.exports = { activate, deactivate };
