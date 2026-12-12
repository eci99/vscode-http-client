'use strict';

/**
 * MCP server (Model Context Protocol) inside the extension. Agents start mcp/bridge.js, which passes
 * their messages – JSON-RPC, one per line – to the VS Code window of their folder, over a Unix
 * socket or a named pipe. Every window describes itself in a file <id>.json in the directory of the
 * bridge: { pid, socket, token, folders }.
 */

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_LINE = 1024 * 1024;

/**
 * Returns an async function: message (text) → answer (text), or undefined for notifications.
 * tools: [{ name, description, inputSchema }]; call(name, args) → { text, isError }
 */
function createRpcHandler({ version, tools, call }) {
  const methods = {
    initialize: ({ protocolVersion }) => ({
      protocolVersion: PROTOCOL_VERSIONS.includes(protocolVersion) ? protocolVersion : PROTOCOL_VERSIONS[0],
      capabilities: { tools: {} },
      serverInfo: { name: 'http-client', version }
    }),
    ping: () => ({}),
    'tools/list': () => ({ tools }),
    'tools/call': async ({ name, arguments: args }) => {
      if (typeof name !== 'string') throw Object.assign(new Error('"name" is required'), { code: -32602 });
      const { text, isError } = await call(name, args || {});
      return { content: [{ type: 'text', text }], isError };
    }
  };
  return async line => {
    const answer = (id, content) => JSON.stringify({ jsonrpc: '2.0', id, ...content });
    let message;
    try { message = JSON.parse(line); } catch (e) { return answer(null, { error: { code: -32700, message: 'Parse error' } }); }
    if (!message || typeof message !== 'object' || Array.isArray(message) || typeof message.method !== 'string') {
      return answer(null, { error: { code: -32600, message: 'Invalid request' } });
    }
    const { id, method, params } = message;
    if (id === undefined) return undefined;
    if (!Object.prototype.hasOwnProperty.call(methods, method)) {
      return answer(id, { error: { code: -32601, message: `Method not found: ${method}` } });
    }
    try {
      return answer(id, { result: await methods[method](params || {}) });
    } catch (e) {
      return answer(id, { error: { code: e.code || -32603, message: e.message } });
    }
  };
}

function isRunning(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/** Removes what windows left behind that were not closed properly. */
function removeOrphans(dir) {
  for (const name of fs.readdirSync(dir).filter(n => /\.json$/.test(n))) {
    try {
      const { pid, socket } = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      if (isRunning(pid)) continue;
      fs.rmSync(path.join(dir, name), { force: true });
      if (path.dirname(socket) === dir) fs.rmSync(socket, { force: true });
    } catch (e) { /* being written or removed by another window */ }
  }
}

function sameToken(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** Starts the server of this window. Returns { setFolders(folders), dispose() }. */
async function startServer({ dir, folders, handle }) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700); // the token files are only for this user
  removeOrphans(dir);

  const id = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const token = crypto.randomBytes(24).toString('hex');
  let socket = path.join(dir, `${id}.sock`);
  let socketDir;
  if (process.platform === 'win32') {
    socket = `\\\\.\\pipe\\http-client-mcp-${id}`;
  } else if (Buffer.byteLength(socket) > 100) { // the limit of the system is 104 (macOS) or 108
    socketDir = fs.mkdtempSync(path.join(os.tmpdir(), 'http-client-'));
    socket = path.join(socketDir, 's');
  }

  const connections = new Set();
  const server = net.createServer(connection => {
    connections.add(connection);
    connection.setEncoding('utf8');
    let buffer = '';
    let known = false;
    connection.on('data', data => {
      buffer += data;
      const lines = buffer.split('\n');
      buffer = lines.pop();
      if (buffer.length > MAX_LINE) { connection.destroy(); return; }
      for (const line of lines) {
        if (!line.trim()) continue;
        if (!known) {
          try { known = sameToken(JSON.parse(line).token, token); } catch (e) { /* not a bridge */ }
          if (!known) { connection.destroy(); return; }
          continue;
        }
        handle(line).then(answer => {
          if (answer !== undefined && !connection.destroyed) connection.write(`${answer}\n`);
        });
      }
    });
    connection.on('error', () => {});
    connection.on('close', () => connections.delete(connection));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socket, resolve);
  });
  server.on('error', () => {});

  const record = path.join(dir, `${id}.json`);
  const setFolders = list => {
    // Renamed into place, so that a bridge never reads half a file
    fs.writeFileSync(`${record}.tmp`, JSON.stringify({ pid: process.pid, socket, token, folders: list }), { mode: 0o600 });
    fs.renameSync(`${record}.tmp`, record);
  };
  setFolders(folders);

  return {
    setFolders,
    dispose() {
      fs.rmSync(record, { force: true });
      for (const c of connections) c.destroy();
      server.close(); // removes the socket
      if (process.platform !== 'win32') fs.rmSync(socketDir || socket, { recursive: true, force: true });
    }
  };
}

/** Puts the bridge at a path that stays the same when the extension is updated; returns the path. */
function installBridge(source, dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, 'bridge.js');
  const code = fs.readFileSync(source, 'utf8');
  let old;
  try { old = fs.readFileSync(target, 'utf8'); } catch (e) { /* not installed yet */ }
  if (old !== code) {
    const temporary = `${target}.${process.pid}`;
    fs.writeFileSync(temporary, code);
    fs.renameSync(temporary, target);
  }
  return target;
}

module.exports = { createRpcHandler, startServer, installBridge };
