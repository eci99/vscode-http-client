'use strict';

/**
 * Started by an AI agent as MCP server (stdio). Passes the messages to the HTTP-Client extension in
 * the VS Code window that has the agent's folder open. The extension copies this file to
 * ~/.http-client-mcp; the files that describe the open windows are in the same directory.
 */

const fs = require('fs');
const net = require('net');
const path = require('path');

const WAIT_MS = Number(process.env.HTTP_CLIENT_MCP_WAIT_MS) || 10000; // VS Code may still be starting
const folder = realPath(process.env.CLAUDE_PROJECT_DIR || process.cwd());

function realPath(p) {
  let real = path.resolve(p);
  try { real = fs.realpathSync.native(real); } catch (e) { /* does not exist */ }
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

/** The windows that have the folder open, the one with the closest folder first. */
function windows() {
  const found = [];
  for (const name of fs.readdirSync(__dirname).filter(n => n.endsWith('.json'))) {
    try {
      const window = JSON.parse(fs.readFileSync(path.join(__dirname, name), 'utf8'));
      const depths = window.folders.map(realPath).filter(f => {
        const relative = path.relative(f, folder);
        return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
      }).map(f => f.length);
      if (depths.length) found.push({ ...window, depth: Math.max(...depths) });
    } catch (e) { /* closed in the meantime */ }
  }
  return found.sort((a, b) => b.depth - a.depth);
}

function connectTo(window) {
  return new Promise(resolve => {
    const socket = net.connect(window.socket);
    socket.once('connect', () => {
      socket.write(`${JSON.stringify({ token: window.token })}\n`);
      resolve(socket);
    });
    socket.once('error', () => resolve(null));
  });
}

async function connect() {
  const end = Date.now() + WAIT_MS;
  for (;;) {
    for (const window of windows()) {
      const socket = await connectTo(window);
      if (socket) return socket;
    }
    if (Date.now() >= end) return null;
    await new Promise(r => setTimeout(r, 200));
  }
}

// ---------- messages

const pending = new Set(); // ids of the requests without an answer
let connection = null; // Promise of a socket, or of null
let inputEnded = false;

const exitWhenDone = () => { if (inputEnded && !pending.size) process.exit(0); };

function answer(id, line) {
  pending.delete(id);
  process.stdout.write(`${line}\n`, exitWhenDone);
}

const fail = (id, message) => answer(id, JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message } }));

function onLines(stream, handle) {
  stream.setEncoding('utf8');
  let buffer = '';
  stream.on('data', data => {
    const lines = (buffer + data).split('\n');
    buffer = lines.pop();
    for (const line of lines) if (line.trim()) handle(line);
  });
}

async function open() {
  const socket = await connect();
  if (!socket) { connection = null; return null; }
  const sent = new Set();
  onLines(socket, line => {
    const { id } = JSON.parse(line);
    sent.delete(id);
    answer(id, line);
  });
  socket.on('error', () => {});
  // The next message looks for a window again: it may have been reloaded.
  socket.on('close', () => {
    connection = null;
    for (const id of sent) fail(id, 'The VS Code window was closed or reloaded before the answer arrived.');
  });
  return { socket, sent };
}

async function send(line, id) {
  const current = await (connection = connection || open());
  if (!current) {
    if (id !== undefined) {
      fail(id, `No VS Code window with ${folder} and the HTTP-Client MCP server was found. Open the folder in VS Code and run "HTTP-Client: Set Up MCP Server for AI Agents".`);
    }
    return;
  }
  if (id !== undefined) {
    if (current.socket.destroyed) { fail(id, 'The VS Code window was closed. Try again.'); return; }
    current.sent.add(id);
  }
  current.socket.write(`${line}\n`);
}

onLines(process.stdin, line => {
  let message;
  try { message = JSON.parse(line); } catch (e) { message = null; }
  if (!message || typeof message !== 'object') {
    process.stdout.write('{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}\n');
    return;
  }
  const id = message.method === undefined ? undefined : message.id;
  if (id !== undefined) pending.add(id);
  send(line, id);
});
process.stdin.on('end', () => { inputEnded = true; exitWhenDone(); });
process.stdout.on('error', () => process.exit(0));
