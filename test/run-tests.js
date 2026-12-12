'use strict';

// Standalone tests (no VS Code needed): parser, variables, scripts, runner against a local server.
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parse, findRequestAt } = require('../src/parser');
const { runRequest, buildRequest, toCurl } = require('../src/runner');
const { CookieJar } = require('../src/cookies');
const { formatResults } = require('../src/format');
const { resolveDynamic, describeVariable } = require('../src/variables');
const intellisense = require('../src/intellisense');
const { fileReferences, movedReferenceEdits } = require('../src/file-references');
const { buildIndex } = require('../src/variable-references');
const { createAgentTools, secretValues } = require('../src/agent-tools');
const { createRpcHandler, startServer } = require('../src/mcp-server');
const visual = require('../src/visual-model');
const envs = require('../src/env-model');
const { createAuthProvider } = require('../src/auth');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'http-client-'));
fs.writeFileSync(path.join(tmp, 'payload.json'), '{"from":"file","user":"{{user}}"}');

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/login') {
      res.setHeader('Set-Cookie', 'session=abc123; Path=/; HttpOnly');
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ token: 'tok-' + JSON.parse(body).user }));
    }
    if (url.pathname === '/redirect') { res.statusCode = 302; res.setHeader('Location', '/echo'); return res.end(); }
    if (url.pathname === '/cookie-redirect') {
      res.statusCode = 302;
      res.setHeader('Set-Cookie', 'flash=hi; Path=/');
      res.setHeader('Location', '/echo?from=redirect');
      return res.end();
    }
    if (url.pathname === '/loop') { res.statusCode = 307; res.setHeader('Location', '/loop'); return res.end(); }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({
      method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams),
      headers: req.headers, body
    }));
  });
});

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const SAMPLE = `
@user = janos
@base = http://{{host}}

### Login
# @name login
POST {{base}}/login
Content-Type: application/json

{"user": "{{user}}"}

> {%
  client.test("status 200", () => client.assert(response.status === 200, "bad status"));
  client.global.set("token", response.body.token);
%}

### Authorized call
< {%
  request.variables.set("rid", "req-42");
%}
GET {{base}}/echo/items
    ?page=2
    &size={{pageSize}}
Authorization: Bearer {{token}}
X-Request-Id: {{rid}}
# a comment in headers

> {%
  client.test("token sent", () => client.assert(response.body.headers.authorization === "Bearer tok-janos"));
  client.test("cookie sent", () => client.assert(response.body.headers.cookie === "session=abc123"));
  client.test("query", () => client.assert(jsonPath(response.body, "$.query.size") === "50"));
  client.test("will fail", () => client.assert(false, "expected failure"));
  client.log("hdr", response.headers.valueOf("content-type"));
%}

### Body from file
POST {{base}}/echo
Content-Type: application/json

<@ ./payload.json

>> ./out/result.json

### No redirect
# @no-redirect
GET {{base}}/redirect

### GraphQL
GRAPHQL {{base}}/graphql

query Q($id: ID!) { item(id: $id) { name } }

{"id": "1"}
`;

test('parser', () => {
  const p = parse(SAMPLE);
  assert.strictEqual(p.requests.length, 5);
  assert.deepStrictEqual(p.fileVariables, { user: 'janos', base: 'http://{{host}}' });
  const [login, auth, file, redir, gql] = p.requests;
  assert.strictEqual(login.name, 'login');
  assert.strictEqual(login.method, 'POST');
  assert.strictEqual(login.handlers.length, 1);
  assert.strictEqual(login.body.length, 1);
  assert.strictEqual(auth.url, '{{base}}/echo/items?page=2&size={{pageSize}}');
  assert.strictEqual(auth.preScripts.length, 1);
  assert.strictEqual(auth.headers.length, 2);
  assert.strictEqual(file.body[0].type, 'file');
  assert.strictEqual(file.body[0].substitute, true);
  assert.deepStrictEqual(file.responseFile, { path: './out/result.json', overwrite: false, line: SAMPLE.split('\n').indexOf('>> ./out/result.json') });
  assert.strictEqual(redir.tags['no-redirect'], true);
  assert.strictEqual(gql.method, 'GRAPHQL');
  const lines = SAMPLE.split('\n');
  assert.ok(lines[auth.line].startsWith('GET'));
  assert.strictEqual(findRequestAt(p, auth.line + 3), auth);
});

test('dynamic variables', () => {
  assert.match(resolveDynamic('$uuid'), /^[0-9a-f-]{36}$/);
  const n = resolveDynamic('$random.integer(5, 6)');
  assert.strictEqual(n, 5);
  assert.strictEqual(resolveDynamic('$random.alphabetic(7)').length, 7);
  assert.strictEqual(typeof resolveDynamic('$timestamp'), 'number');
});

test('variable precedence: environment > global > in-place > request', () => {
  const { makeResolver } = require('../src/variables');
  const all = { envVars: { v: 'env' }, globals: { v: 'global' }, fileVars: { v: 'file' }, requestVars: { v: 'request' } };
  assert.strictEqual(makeResolver(all)('v'), 'env');
  assert.strictEqual(makeResolver({ ...all, envVars: {} })('v'), 'global');
  assert.strictEqual(makeResolver({ ...all, envVars: {}, globals: {} })('v'), 'file');
  assert.strictEqual(makeResolver({ requestVars: { v: 'request' } })('v'), 'request');
});

test('OAuth2 token variable', () => {
  const { makeResolver } = require('../src/variables');
  const resolve = makeResolver({ authTokens: { 'keycloak-rind': 'access-token' } });
  assert.strictEqual(resolve('$auth.token("keycloak-rind")'), 'access-token');
  assert.strictEqual(resolve("$auth.token( 'keycloak-rind' )"), 'access-token');
  assert.strictEqual(resolve('$auth.token("unknown")'), undefined);
});

test('OAuth2 authorization code with PKCE, state validation and token cache', async () => {
  let browserCalls = 0;
  let tokenCalls = 0;
  let challenge;
  let redirectUri;
  const config = {
    Type: 'OAuth2', 'Grant Type': 'Authorization Code', 'Client ID': 'login',
    'Auth URL': 'https://auth.example/authorize', 'Token URL': 'https://auth.example/token',
    'Redirect URL': 'http://127.0.0.1:0/callback', Scope: 'openid'
  };
  const envVars = { Security: { Auth: { 'keycloak-rind': config } } };
  const provider = createAuthProvider({
    openExternal: async url => {
      browserCalls++;
      const auth = new URL(url);
      assert.strictEqual(auth.searchParams.get('prompt'), browserCalls > 2 ? 'login' : null);
      assert.strictEqual(auth.searchParams.get('response_type'), 'code');
      assert.strictEqual(auth.searchParams.get('client_id'), 'login');
      assert.strictEqual(auth.searchParams.get('code_challenge_method'), 'S256');
      assert.strictEqual(auth.searchParams.get('scope'), 'openid');
      challenge = auth.searchParams.get('code_challenge');
      redirectUri = auth.searchParams.get('redirect_uri');
      const callback = new URL(redirectUri);
      callback.searchParams.set('code', 'test-code');
      callback.searchParams.set('state', 'wrong');
      assert.strictEqual((await fetch(callback)).status, 400);
      callback.searchParams.set('state', auth.searchParams.get('state'));
      assert.strictEqual((await fetch(callback)).status, 200);
      return true;
    },
    fetch: async (url, options) => {
      tokenCalls++;
      assert.strictEqual(url, config['Token URL']);
      assert.strictEqual(options.redirect, 'error');
      assert.strictEqual(options.body.get('grant_type'), 'authorization_code');
      assert.strictEqual(options.body.get('code'), 'test-code');
      assert.strictEqual(options.body.get('redirect_uri'), redirectUri);
      assert.strictEqual(require('crypto').createHash('sha256').update(options.body.get('code_verifier')).digest('base64url'), challenge);
      return new Response(JSON.stringify({ access_token: 'test-token', expires_in: 300 }));
    }
  });
  const req = parse('### Alle berechtigte Personen holen\nGET {{baseUrl}}/person\nAuthorization: Bearer {{$auth.token("keycloak-rind")}}').requests[0];
  envVars.baseUrl = 'https://api.example/rest/v1';
  const ctx = {
    baseDir: tmp, envVars, globals: {}, resolveAuthToken: provider,
    fetch: async (url, options) => {
      assert.strictEqual(url, 'https://api.example/rest/v1/person');
      assert.strictEqual(options.headers.get('authorization'), 'Bearer test-token');
      return new Response('{}');
    }
  };
  const result = await runRequest(req, ctx);
  assert.strictEqual(result.error, null);
  assert.deepStrictEqual(result.missing, []);
  assert.strictEqual(await provider('keycloak-rind', envVars), 'test-token');
  assert.strictEqual(browserCalls, 1);
  assert.strictEqual(tokenCalls, 1);
  await assert.rejects(provider('missing', envVars), /profile "missing" not found/);
  await provider('keycloak-rind', envVars, 'another-environment');
  assert.strictEqual(browserCalls, 2);
  provider.clear();
  assert.strictEqual(await provider('keycloak-rind', envVars), 'test-token');
  assert.strictEqual(browserCalls, 3);
  assert.strictEqual(await provider('keycloak-rind', envVars, 'another-environment'), 'test-token');
  assert.strictEqual(browserCalls, 4);
  assert.strictEqual(tokenCalls, 4);
});

test('OAuth2 client credentials token and cache', async () => {
  let tokenCalls = 0;
  let apiCalls = 0;
  const config = {
    Type: 'OAuth2', 'Grant Type': 'Client Credentials', 'Client ID': 'client-id',
    'Client Secret': 'client-secret', Scope: 'https://api.example/.default',
    'Token URL': 'https://auth.example/token'
  };
  const envVars = { Security: { Auth: { d365: config } } };
  const provider = createAuthProvider({
    openExternal: async () => { throw new Error('Client Credentials must not open a browser'); },
    fetch: async (url, options) => {
      tokenCalls++;
      assert.strictEqual(url, config['Token URL']);
      assert.strictEqual(options.method, 'POST');
      assert.strictEqual(options.redirect, 'error');
      assert.strictEqual(options.body.get('grant_type'), 'client_credentials');
      assert.strictEqual(options.body.get('client_id'), config['Client ID']);
      assert.strictEqual(options.body.get('client_secret'), config['Client Secret']);
      assert.strictEqual(options.body.get('scope'), config.Scope);
      return new Response(JSON.stringify({ access_token: 'client-token', expires_in: 300 }));
    }
  });
  const req = parse('GET https://api.example/data\nAuthorization: Bearer {{$auth.token("d365")}}').requests[0];
  const ctx = {
    baseDir: tmp, envVars, globals: {}, resolveAuthToken: provider,
    fetch: async (url, options) => {
      apiCalls++;
      assert.strictEqual(url, 'https://api.example/data');
      assert.strictEqual(options.headers.get('authorization'), 'Bearer client-token');
      return new Response('{}');
    }
  };

  assert.strictEqual((await runRequest(req, ctx)).error, null);
  assert.strictEqual((await runRequest(req, ctx)).error, null);
  assert.strictEqual(tokenCalls, 1);
  assert.strictEqual(apiCalls, 2);
  await assert.rejects(provider('missing-secret', { Security: { Auth: {
    'missing-secret': { ...config, 'Client Secret': '' }
  } } }), /missing Client Secret/);
  assert.strictEqual(tokenCalls, 1);
});

test('OAuth2 cache clearing invalidates an in-flight token exchange', async () => {
  let exchanges = 0;
  let provider;
  provider = createAuthProvider({
    openExternal: async url => {
      const auth = new URL(url);
      assert.strictEqual(auth.searchParams.get('prompt'), exchanges ? 'login' : null);
      const callback = new URL(auth.searchParams.get('redirect_uri'));
      callback.searchParams.set('state', auth.searchParams.get('state'));
      callback.searchParams.set('code', 'code');
      assert.strictEqual((await fetch(callback)).status, 200);
      return true;
    },
    fetch: async () => {
      exchanges++;
      if (exchanges === 1) provider.clear();
      return new Response(JSON.stringify({ access_token: `token-${exchanges}`, expires_in: 300 }));
    }
  });
  const envVars = { Security: { Auth: { 'oauth-example': {
    Type: 'OAuth2', 'Grant Type': 'Authorization Code', 'Client ID': 'test',
    'Auth URL': 'https://auth.example/auth', 'Token URL': 'https://auth.example/token'
  } } } };
  await assert.rejects(provider('oauth-example', envVars), /cache was cleared during login/);
  assert.strictEqual(await provider('oauth-example', envVars), 'token-2');
  assert.strictEqual(await provider('oauth-example', envVars), 'token-2');
  assert.strictEqual(exchanges, 2);
});

test('OAuth2 defaults to a free callback port even when 8080 is occupied', async () => {
  const occupied = http.createServer();
  let listening = false;
  try {
    await new Promise((resolve, reject) => {
      occupied.once('error', reject);
      occupied.listen(8080, '127.0.0.1', resolve);
    });
    listening = true;
  } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
  }
  let redirectUri;
  const profile = {
    Type: 'OAuth2', 'Grant Type': 'Authorization Code', 'Client ID': 'login',
    'Auth URL': 'https://auth.example/auth', 'Token URL': 'https://auth.example/token'
  };
  const provider = createAuthProvider({
    externalizeRedirect: async url => {
      const forwarded = new URL(url);
      assert.strictEqual(forwarded.hostname, 'localhost');
      forwarded.hostname = '127.0.0.1';
      return forwarded.toString();
    },
    openExternal: async url => {
      const auth = new URL(url);
      redirectUri = auth.searchParams.get('redirect_uri');
      const callback = new URL(redirectUri);
      assert.strictEqual(callback.hostname, '127.0.0.1');
      assert.ok(Number(callback.port) > 0);
      assert.notStrictEqual(callback.port, '8080');
      callback.searchParams.set('state', auth.searchParams.get('state'));
      callback.searchParams.set('code', 'code');
      assert.strictEqual((await fetch(callback)).status, 200);
      return true;
    },
    fetch: async (_url, options) => {
      assert.strictEqual(options.body.get('redirect_uri'), redirectUri);
      return new Response(JSON.stringify({ access_token: 'token' }));
    }
  });
  try {
    assert.strictEqual(await provider('oauth-example', { Security: { Auth: { 'oauth-example': profile } } }), 'token');
    profile['Redirect URL'] = 'http://localhost:8080/';
    await assert.rejects(provider('oauth-example', { Security: { Auth: { 'oauth-example': profile } } }), /callback port is in use/);
  } finally {
    if (listening) await new Promise(resolve => occupied.close(resolve));
  }
});

test('OAuth2 forwarded callback uses the browser-facing port for the token exchange', async () => {
  let internalUrl;
  let browserUri;
  const forwarder = http.createServer((req, res) => {
    const upstream = http.request(new URL(req.url, internalUrl), incoming => {
      res.writeHead(incoming.statusCode, incoming.headers);
      incoming.pipe(res);
    });
    upstream.on('error', () => res.writeHead(502).end());
    req.pipe(upstream);
  });
  await new Promise(resolve => forwarder.listen(0, '127.0.0.1', resolve));
  const config = {
    Type: 'OAuth2', 'Grant Type': 'Authorization Code', 'Client ID': 'test',
    'Auth URL': 'https://auth.example/auth', 'Token URL': 'https://auth.example/token'
  };
  const provider = createAuthProvider({
    externalizeRedirect: async url => {
      internalUrl = url;
      const forwarded = new URL(url);
      forwarded.hostname = '127.0.0.1';
      forwarded.port = String(forwarder.address().port);
      browserUri = forwarded.toString();
      assert.notStrictEqual(new URL(internalUrl).port, forwarded.port);
      return browserUri;
    },
    openExternal: async url => {
      const auth = new URL(url);
      assert.strictEqual(auth.searchParams.get('redirect_uri'), browserUri);
      const callback = new URL(browserUri);
      callback.searchParams.set('state', auth.searchParams.get('state'));
      callback.searchParams.set('code', 'forwarded-code');
      assert.strictEqual((await fetch(callback)).status, 200);
      return true;
    },
    fetch: async (_url, options) => {
      assert.strictEqual(options.body.get('redirect_uri'), browserUri);
      return new Response(JSON.stringify({ access_token: 'forwarded-token' }));
    }
  });
  try {
    assert.strictEqual(await provider('oauth-example', { Security: { Auth: { 'oauth-example': config } } }), 'forwarded-token');
    config['Redirect URL'] = 'http://localhost:18080/';
    await assert.rejects(provider('oauth-example', { Security: { Auth: { 'oauth-example': config } } }), /configured Redirect URL could not be forwarded unchanged/);
  } finally {
    forwarder.closeAllConnections();
    await new Promise(resolve => forwarder.close(resolve));
  }
});

test('OAuth2 failures do not send the API request', async () => {
  const req = parse('GET http://localhost/echo\nAuthorization: Bearer {{$auth.token("missing")}}').requests[0];
  let sent = false;
  const result = await runRequest(req, {
    baseDir: tmp, globals: {}, envVars: {},
    resolveAuthToken: createAuthProvider({ openExternal: async () => { throw new Error('Unexpected login'); } }),
    fetch: async () => { sent = true; return new Response('{}'); }
  });
  assert.match(result.error, /profile "missing" not found/);
  assert.strictEqual(sent, false);
  const provider = createAuthProvider({ openExternal: async () => false });
  const profile = {
    Type: 'OAuth2', 'Grant Type': 'Authorization Code', 'Client ID': 'login',
    'Auth URL': 'https://auth.example/auth', 'Token URL': 'http://remote.example/token'
  };
  await assert.rejects(provider('auth', { Security: { Auth: { auth: profile } } }), /must use HTTPS/);
  profile['Token URL'] = 'https://auth.example/token';
  profile['Redirect URL'] = 'https://remote.example/callback';
  await assert.rejects(provider('auth', { Security: { Auth: { auth: profile } } }), /HTTP loopback URL/);
  profile['Redirect URL'] = 'http://127.0.0.1:0/';
  await assert.rejects(provider('auth', { Security: { Auth: { auth: profile } } }), /could not open/);
});

test('request-local in-place variables', () => {
  const { makeResolver } = require('../src/variables');
  const p = parse([
    '@host = file.io', '@user = file', 'GET https://{{host}}/first', '',
    '### Local', '@host = {{host}}:8080', '@token = abc', 'GET https://{{host}}/{{user}}?t={{token}}', '',
    '### Other', 'GET https://{{host}}/{{token}}'
  ].join('\n'));
  assert.deepStrictEqual(p.fileVariables, { host: 'file.io', user: 'file' });
  assert.deepStrictEqual(p.requests.map(r => r.variables), [{}, { host: '{{host}}:8080', token: 'abc' }, {}]);
  const urls = env => p.requests.map(r =>
    buildRequest(r, { requestVars: {}, fileVars: p.fileVariables, globals: {}, envVars: env }, tmp).url);
  assert.deepStrictEqual(urls({}), [
    'https://file.io/first', 'https://file.io:8080/file?t=abc', 'https://file.io/{{token}}'
  ]);
  // local variables override the environment; {{host}} in its own value is the environment's
  assert.deepStrictEqual(urls({ host: 'env.io', token: 'envtok' }), [
    'https://env.io/first', 'https://env.io:8080/file?t=abc', 'https://env.io/envtok'
  ]);
  const all = { localVars: { v: 'local' }, envVars: { v: 'env' }, globals: { v: 'global' }, fileVars: { v: 'file' } };
  assert.strictEqual(makeResolver(all)('v'), 'local');
  assert.strictEqual(describeVariable(all, 'v').source, 'local');
});

test('runner end-to-end', async () => {
  const port = server.address().port;
  const p = parse(SAMPLE);
  const globals = {};
  const ctx = {
    fileVars: p.fileVariables,
    envVars: { host: `127.0.0.1:${port}`, pageSize: 50 },
    globals, baseDir: tmp, cookieJar: new CookieJar(), timeoutMs: 5000, followRedirects: true
  };
  const results = [];
  for (const r of p.requests) results.push(await runRequest(r, ctx));
  const [login, auth, file, redir, gql] = results;

  assert.strictEqual(login.error, null, login.error);
  assert.strictEqual(globals.token, 'tok-janos');
  assert.deepStrictEqual(login.tests, [{ name: 'status 200', passed: true }]);

  assert.strictEqual(auth.error, null, auth.error);
  assert.strictEqual(auth.response.parsedBody.headers['x-request-id'], 'req-42');
  const passed = auth.tests.filter(t => t.passed).map(t => t.name);
  assert.deepStrictEqual(passed, ['token sent', 'cookie sent', 'query']);
  assert.strictEqual(auth.tests[3].error, 'expected failure');
  assert.ok(auth.logs[0].startsWith('hdr application/json'));

  assert.strictEqual(file.response.parsedBody.body, '{"from":"file","user":"janos"}');
  assert.ok(fs.existsSync(path.join(tmp, 'out/result.json')));

  assert.strictEqual(redir.response.status, 302);

  const gqlBody = JSON.parse(gql.response.parsedBody.body);
  assert.deepStrictEqual(gqlBody.variables, { id: '1' });
  assert.ok(gqlBody.query.startsWith('query Q'));
  assert.strictEqual(gql.response.parsedBody.method, 'POST');

  const text = formatResults(results);
  assert.ok(text.includes('HTTP/1.1 200 OK'));
  assert.ok(text.includes('✗ will fail: expected failure'));

  // second run of file request must not overwrite (-1 suffix)
  await runRequest(p.requests[2], ctx);
  assert.ok(fs.existsSync(path.join(tmp, 'out/result-1.json')));
});

test('unresolved variables + curl', () => {
  const p = parse('GET https://{{host}}/x\nX-A: {{nope}}\n');
  const missing = new Set();
  const built = buildRequest(p.requests[0], { requestVars: {}, fileVars: {}, globals: {}, envVars: { host: 'h.io' } }, tmp, missing);
  assert.deepStrictEqual([...missing], ['nope']);
  assert.strictEqual(built.url, 'https://h.io/x');
  assert.ok(toCurl(built).includes("'X-A: {{nope}}'"));
});

test('connection error is reported', async () => {
  const p = parse('GET http://127.0.0.1:1/never\n');
  const r = await runRequest(p.requests[0], {
    fileVars: {}, envVars: {}, globals: {}, baseDir: tmp, cookieJar: new CookieJar(), timeoutMs: 2000
  });
  assert.ok(r.error && /fetch failed|ECONNREFUSED/.test(r.error), r.error);
});

test('IntelliJ features: tags, global headers, client.variables, cookies, jwt', async () => {
  const port = server.address().port;
  const text = `@fileVar = from-file

### First
# @name = first
< {%
  client.global.headers.set("X-Global", "g1");
  client.variables.global.set("gv", client.variables.file.get("fileVar"));
  client.log(typeof $uuid, $uuid.length, btoa("hi"), atob("aGk="), new URLSearchParams({ a: 1 }).toString());
  const token = jwt.sign({ sub: "me" }, "secret", { expiresIn: "1h", audience: "x" });
  client.log(jwt.verify(token, "secret", { algorithm: "HS256", audience: "x" }).sub, jwt.decode(token).header.alg);
  client.log(crypto.hmac.sha3("256").withTextSecret("k").updateWithText("m").digest().toHex().length);
%}
POST http://127.0.0.1:${port}/login?q=a b@c&ok=%40
Authorization: Basic user secret
Content-Type: application/json

{"user": "{{gv}}"}

> {%
  client.log(request.url(), request.headers.findByName("content-type").value());
  client.log(response.cookies()[0].name, response.cookiesByName("session")[0].httpOnly);
%}

### Second
# @no-auto-encoding
# @connection-timeout 5 s
GET http://127.0.0.1:${port}/echo?x=a%20b
`;
  const p = parse(text);
  assert.strictEqual(p.requests[0].name, 'first');
  const globalHeaders = {};
  const ctx = {
    fileVars: p.fileVariables, envVars: {}, globals: {}, globalHeaders,
    baseDir: tmp, cookieJar: new CookieJar(), timeoutMs: 5000
  };
  const first = await runRequest(p.requests[0], ctx);
  assert.strictEqual(first.error, null, first.error);
  assert.deepStrictEqual(first.logs.slice(0, 3), ['string 36 aGk= hi a=1', 'me HS256', '64']);
  assert.ok(first.request.url.endsWith('/login?q=a%20b%40c&ok=%40'), first.request.url);
  assert.ok(first.logs[3].endsWith('/login?q=a b@c&ok=%40 application/json'), first.logs[3]);
  assert.strictEqual(first.logs[4], 'session true');
  const auth = first.request.headers.find(h => h.name === 'Authorization').value;
  assert.strictEqual(auth, `Basic ${Buffer.from('user:secret').toString('base64')}`);
  assert.strictEqual(ctx.globals.gv, 'from-file');
  assert.deepStrictEqual(globalHeaders, { 'X-Global': 'g1' });

  const second = await runRequest(p.requests[1], ctx);
  assert.strictEqual(second.error, null, second.error);
  assert.strictEqual(second.response.parsedBody.headers['x-global'], 'g1', 'global header sent');
  assert.strictEqual(second.response.parsedBody.query.x, 'a b');
});

test('redirects: cookies of redirect responses, POST becomes GET, loops', async () => {
  const port = server.address().port;
  const p = parse(`POST http://127.0.0.1:${port}/cookie-redirect
Content-Type: application/json

{"a": 1}

> {% client.log(response.cookies().map(c => c.name).join(",")); %}

###
GET http://127.0.0.1:${port}/echo

###
GET http://127.0.0.1:${port}/loop
`);
  const ctx = { fileVars: {}, envVars: {}, globals: {}, baseDir: tmp, cookieJar: new CookieJar(), timeoutMs: 5000 };
  const first = await runRequest(p.requests[0], ctx);
  assert.strictEqual(first.error, null, first.error);
  assert.strictEqual(first.response.status, 200);
  assert.strictEqual(first.response.parsedBody.method, 'GET', 'POST becomes GET after 302');
  assert.deepStrictEqual(first.response.parsedBody.query, { from: 'redirect' });
  assert.strictEqual(first.response.parsedBody.headers.cookie, 'flash=hi', 'cookie sent to the redirect target');
  assert.ok(first.response.url.endsWith('/echo?from=redirect'));
  assert.deepStrictEqual(first.logs, ['flash']);
  const second = await runRequest(p.requests[1], ctx);
  assert.strictEqual(second.response.parsedBody.headers.cookie, 'flash=hi', 'cookie stored in the jar');
  const loop = await runRequest(p.requests[2], ctx);
  assert.ok(/More than 20 redirects/.test(loop.error), loop.error);
});

test('intellisense: context at the cursor', () => {
  const text = '### A\n# @na\n@host = x\nPO\n\n### B\nGET http://x\n  ?a=1\nContent-Type: appl\nAcc\n\n{"a":1}\n\n> {%\nclient.global.\n%}\n';
  const lines = text.split('\n');
  const at = (no, col = lines[no].length) => intellisense.contextAt(lines, no, col);
  assert.deepStrictEqual(at(1), { kind: 'tag', typed: 'na' });
  assert.deepStrictEqual(at(3), { kind: 'requestStart', typed: 'PO' });
  assert.strictEqual(at(6).kind, 'other', 'request line');
  assert.strictEqual(at(7).kind, 'other', 'URL continuation');
  assert.deepStrictEqual(at(8), { kind: 'headerValue', name: 'Content-Type', typed: 'appl' });
  assert.deepStrictEqual(at(9), { kind: 'headerName', typed: 'Acc' });
  assert.strictEqual(at(11).kind, 'other', 'body');
  assert.deepStrictEqual(at(14), { kind: 'script', scriptKind: 'handler', before: 'client.global.' });
  assert.strictEqual(at(15).kind, 'other', 'after the script');
  assert.deepStrictEqual(intellisense.contextAt(['< {% req'], 0, 8), { kind: 'script', scriptKind: 'pre', before: ' req' });
});

test('intellisense: script API', () => {
  const names = (before, kind = 'handler') => {
    const found = intellisense.scriptCompletions(before, kind);
    return found && (found.members ? Object.keys(found.members) : found);
  };
  assert.ok(names('').includes('response') && !names('', 'pre').includes('response'));
  assert.deepStrictEqual(names('client.global.'), ['set', 'get', 'isEmpty', 'clear', 'clearAll', 'headers']);
  assert.deepStrictEqual(names('request.headers.findByName("a").'), ['name', 'getRawValue', 'tryGetSubstitutedValue', 'value']);
  assert.deepStrictEqual(intellisense.contextAt(['GET http://x H'], 0, 14), { kind: 'httpVersion', typed: 'H' });
  assert.ok(names('const id = response.headers.va').includes('valueOf'));
  assert.ok(names('crypto.hmac.sha256().withTextSecret(key).').includes('digest'));
  assert.deepStrictEqual(names('crypto.sha256().updateWithText("x").digest().'), ['toHex', 'toBase64', 'bytes']);
  assert.deepStrictEqual(names('client.global.get("to'), { names: 'global', typed: 'to' });
  assert.deepStrictEqual(names('request.environment.get(\'ho'), { names: 'environment', typed: 'ho' });
  assert.strictEqual(names('client.log("a.'), undefined, 'inside another string');
  assert.strictEqual(names('foo.'), undefined, 'unknown object');
  assert.strictEqual(intellisense.scriptEntryAt('client.global.set("a", 1)', 15, 'pre').entry.detail, 'set(name, value)');
});

test('intellisense: help and documentation links', () => {
  const lines = ['### A', '# @no-log', '@host = x', 'POST http://x HTTP/2', 'Authorization: Basic u p', '', '>>! out.json'];
  const help = (line, character) => {
    const h = intellisense.helpAt(lines, line, character);
    return h && [h.title, h.anchor];
  };
  assert.deepStrictEqual(help(0, 1), ['Request separator', 'separators-and-titles']);
  assert.deepStrictEqual(help(1, 5), ['`# @no-log`', '4-tags']);
  assert.deepStrictEqual(help(2, 1), ['In-place variable `host`', 'in-place-variables']);
  assert.deepStrictEqual(help(3, 2), ['`POST` (HTTP method)', 'request-line']);
  assert.deepStrictEqual(help(3, 17), ['`HTTP/2`', 'request-line']);
  assert.deepStrictEqual(help(4, 3), ['`Authorization` (header)', 'headers']);
  assert.deepStrictEqual(help(4, 18), ['`Basic`', 'basic-authentication']);
  assert.deepStrictEqual(help(6, 1), ['Save the response body (overwrite)', 'saving-the-response-body']);
  assert.strictEqual(help(3, 8), undefined, 'URL');
  // Every script API entry links to a section that exists in the documentation
  const docs = fs.readFileSync(path.join(__dirname, '..', 'docs', 'documentation.md'), 'utf8');
  const anchors = new Set(docs.split('\n').filter(l => /^#{2,4} /.test(l)).map(l =>
    l.replace(/^#+ /, '').toLowerCase().replace(/[^\w\s-]/g, '').trim().replace(/\s/g, '-')));
  const walk = members => Object.values(members).forEach(e => {
    assert.ok(anchors.has(e.anchor), `${e.detail}: #${e.anchor}`);
    if (e.members) walk(e.members);
  });
  walk(intellisense.scriptCompletions('', 'handler').members);
  for (const a of ['request-line', 'headers', 'basic-authentication', '4-tags', 'kinds-of-variables', 'dynamic-variables',
    'separators-and-titles', 'in-place-variables', 'body-from-a-file', 'response-handlers', 'saving-the-response-body',
    'multipart', 'form-data', 'graphql']) assert.ok(anchors.has(a), a);
});

test('moving files updates the paths in .http files', () => {
  const api = [
    '< ./scripts/pre.js',
    'POST https://example.com',
    '',
    '<@ ./data/payload.json',
    '',
    '> ../shared/check.js',
    '>> ./out/{{name}}.json',
    '>>! /tmp/abs/result.json'
  ].join('\n');
  assert.deepStrictEqual(fileReferences(api).map(r => [r.line, r.start, r.path]), [
    [0, 2, './scripts/pre.js'], [3, 3, './data/payload.json'], [5, 2, '../shared/check.js'], [7, 4, '/tmp/abs/result.json']
  ]);
  const files = [
    { fsPath: '/ws/api/api.http', text: api },
    { fsPath: '/ws/api/other.http', text: 'POST https://example.com\n\n< data/payload.json' }
  ];
  const edits = renames => movedReferenceEdits(files, renames.map(([oldPath, newPath]) => ({ oldPath, newPath })))
    .map(e => [e.fsPath, e.line, e.start, e.end, e.newText]);

  // A referenced file is renamed: ./ and the form without it are kept.
  assert.deepStrictEqual(edits([['/ws/api/data/payload.json', '/ws/api/data/body.json']]), [
    ['/ws/api/api.http', 3, 3, 22, './data/body.json'],
    ['/ws/api/other.http', 2, 2, 19, 'data/body.json']
  ]);
  // A referenced folder is moved; absolute paths stay absolute.
  assert.deepStrictEqual(edits([['/ws/shared', '/ws/lib/shared'], ['/tmp/abs', '/tmp/new']]), [
    ['/ws/api/api.http', 5, 2, 20, '../lib/shared/check.js'],
    ['/ws/api/api.http', 7, 4, 24, '/tmp/new/result.json']
  ]);
  // The .http file itself is moved, under its new name; paths that still fit, absolute ones and those with variables stay.
  assert.deepStrictEqual(edits([['/ws/api/api.http', '/ws/tests/api.http']]), [
    ['/ws/tests/api.http', 0, 2, 18, '../api/scripts/pre.js'],
    ['/ws/tests/api.http', 3, 3, 22, '../api/data/payload.json']
  ]);
  // A folder that is moved together with what it refers to needs no edits.
  assert.deepStrictEqual(edits([['/ws/api', '/ws/v2/api']]).map(e => e[4]), ['../../shared/check.js']);
  assert.deepStrictEqual(edits([['/ws/unrelated.json', '/ws/x.json']]), []);
});

test('visual editor: blocks are written back unchanged', () => {
  // Written from its fields, every block of the examples gives the same requests and almost the same text.
  const examples = path.join(__dirname, '..', 'examples');
  const comparable = text => {
    const p = parse(text);
    const noLines = o => o && Object.fromEntries(Object.entries(o).filter(([k]) => !/line$/i.test(k)));
    return p.requests.map(r => ({
      ...noLines(r), body: r.body.map(noLines), handlers: r.handlers.map(noLines),
      preScripts: r.preScripts.map(noLines), responseFile: noLines(r.responseFile)
    })).concat([p.fileVariables]);
  };
  for (const f of fs.readdirSync(examples).filter(f => f.endsWith('.http'))) {
    const text = fs.readFileSync(path.join(examples, f), 'utf8');
    const written = visual.toModel(text).flatMap(b => visual.serializeBlock(b)).join('\n');
    assert.deepStrictEqual(comparable(written), comparable(text), f);
    const changedLines = written.split('\n').filter((l, i) => l !== text.split('\n')[i]);
    // "{{baseUrl}}/uuid" gets its GET, "# @name = getUuid" becomes "# @name getUuid"
    assert.ok(changedLines.length <= 1, `${f}: ${changedLines}`);
  }
});

test('visual editor: fields of a block', () => {
  const text = '# file comment\n@host = localhost\n\n### Login\n# @name login\n# @no-log\n# @timeout 5 s\n< {%\n  request.variables.set("a", 1);\n%}\n' +
    'POST https://{{host}}/login\n    ?debug\n    &lang=de HTTP/1.1\nContent-Type: application/json\n# a comment\n\n{"user": "x"}\n\n' +
    '> {% client.global.set("token", response.body.token); %}\n>>! ./out.json\n\n### Empty\n';
  const blocks = visual.toModel(text);
  assert.strictEqual(blocks.length, 3);
  assert.deepStrictEqual(blocks[0].variables, [{ name: 'host', value: 'localhost' }]);
  assert.strictEqual(blocks[0].request, null);
  const b = blocks[1];
  assert.deepStrictEqual([b.title, b.name, b.tags], ['Login', 'login', [{ name: 'no-log', value: '' }, { name: 'timeout', value: '5 s' }]]);
  assert.strictEqual(b.preScript, '< {%\n  request.variables.set("a", 1);\n%}');
  assert.deepStrictEqual(b.request.query, [{ name: 'debug', value: '', eq: false }, { name: 'lang', value: 'de', eq: true }]);
  assert.deepStrictEqual([b.request.method, b.request.url, b.request.httpVersion, b.request.multilineQuery],
    ['POST', 'https://{{host}}/login', 'HTTP/1.1', true]);
  assert.deepStrictEqual(b.request.headers, [{ name: 'Content-Type', value: 'application/json' }]);
  assert.strictEqual(b.request.headerExtra, '# a comment');
  assert.strictEqual(b.request.body, '{"user": "x"}');
  assert.strictEqual(b.request.handlers, '> {% client.global.set("token", response.body.token); %}');
  assert.deepStrictEqual(b.request.responseFile, { path: './out.json', overwrite: true });
  assert.strictEqual(visual.serializeBlock(b).join('\n'), text.slice(text.indexOf('### Login'), text.indexOf('### Empty') - 1));
  assert.strictEqual(blocks[2].title, 'Empty');

  // Changed fields
  b.request.method = 'PUT';
  b.request.multilineQuery = false;
  b.request.query[0].value = '1';
  b.request.body = '';
  b.request.responseFile = { path: '', overwrite: false };
  b.tags = b.tags.filter(t => t.name !== 'no-log');
  b.variables.push({ name: 'x', value: '2' });
  assert.deepStrictEqual(visual.serializeBlock(b), [
    '### Login', '# @name login', '# @timeout 5 s', '@x = 2', '< {%', '  request.variables.set("a", 1);', '%}',
    'PUT https://{{host}}/login?debug=1&lang=de HTTP/1.1', 'Content-Type: application/json', '# a comment', '',
    '> {% client.global.set("token", response.body.token); %}', ''
  ]);
});

test('visual editor: add, delete, duplicate and move blocks', () => {
  const text = '@a = 1\n\n### A\n# @name a\nGET http://a\n\n### B\nGET http://b\n';
  const op = (o, i) => visual.applyOperation(text, o, i);
  assert.deepStrictEqual(op('add', 0), { text: `${text}\n### New request\nGET https://\n`, index: 3 });
  assert.deepStrictEqual(op('delete', 1), { text: '@a = 1\n\n### B\nGET http://b\n', index: -1 });
  assert.deepStrictEqual(op('duplicate', 1), {
    text: '@a = 1\n\n### A\n# @name a\nGET http://a\n\n### A\n# @name a-copy\nGET http://a\n\n### B\nGET http://b\n', index: 2
  });
  const swapped = { text: '@a = 1\n\n### B\nGET http://b\n\n### A\n# @name a\nGET http://a\n' };
  assert.deepStrictEqual(op('up', 2), { ...swapped, index: 1 });
  assert.deepStrictEqual(op('down', 1), { ...swapped, index: 2 });
  assert.deepStrictEqual(op('down', 2), { text, index: 2 });
  // The first request of a file without ### gets one when it is moved.
  assert.strictEqual(visual.applyOperation('GET http://x\n\n### B\nGET y\n', 'down', 0).text, '### B\nGET y\n\n###\nGET http://x\n');
  assert.deepStrictEqual(visual.applyOperation('', 'add', 0), { text: '### New request\nGET https://\n', index: 0 });
});

test('environment editor: table of the public and private file', () => {
  const pub = { $shared: { user: 'u', size: 10 }, dev: { host: 'localhost', ssl: { verify: false } }, prod: { host: 'api' } };
  const priv = { dev: { password: 'p', host: 'secret-host' }, prod: { password: 'q' } };
  const m = envs.envModel(pub, priv);
  assert.deepStrictEqual(m.environments, ['$shared', 'dev', 'prod']);
  assert.deepStrictEqual(m.variables, ['user', 'size', 'host', 'ssl', 'password']);
  assert.deepStrictEqual(m.cells.size.$shared, { value: '10', private: false, kind: 'number', shadowsPublic: false });
  assert.deepStrictEqual(m.cells.host.dev, { value: 'secret-host', private: true, kind: 'string', shadowsPublic: true });
  assert.strictEqual(m.cells.ssl.dev.kind, 'json');
  assert.deepStrictEqual(envs.envModel(null, undefined), { environments: [], variables: [], cells: {} });

  const op = change => envs.applyEnvOperation(pub, priv, change);
  // Values keep their type where they can; the input objects are not changed.
  assert.strictEqual(op({ op: 'set', env: '$shared', name: 'size', value: '20', private: false }).pub.$shared.size, 20);
  assert.strictEqual(op({ op: 'set', env: '$shared', name: 'size', value: 'all', private: false }).pub.$shared.size, 'all');
  assert.strictEqual(pub.$shared.size, 10);
  assert.deepStrictEqual(op({ op: 'set', env: 'prod', name: 'token', value: 't', private: true }).priv.prod, { password: 'q', token: 't' });
  const moved = op({ op: 'move', env: 'prod', name: 'host', private: true });
  assert.deepStrictEqual([moved.pub.prod, moved.priv.prod], [{}, { password: 'q', host: 'api' }]);
  const deleted = op({ op: 'delete', env: 'dev', name: 'host' });
  assert.deepStrictEqual([deleted.pub.dev, deleted.priv.dev], [{ ssl: { verify: false } }, { password: 'p' }]);
  assert.deepStrictEqual(op({ op: 'addVariable', name: 'apiKey' }).pub.prod, { host: 'api', apiKey: '' });
  assert.ok(!('password' in op({ op: 'addVariable', name: 'password' }).pub.dev), 'already private: not added again');
  // A renamed variable or environment keeps its position.
  assert.deepStrictEqual(Object.keys(op({ op: 'renameVariable', from: 'host', to: 'baseUrl' }).pub.dev), ['baseUrl', 'ssl']);
  const renamed = op({ op: 'renameEnvironment', from: 'dev', to: 'local' });
  assert.deepStrictEqual([Object.keys(renamed.pub), Object.keys(renamed.priv)], [['$shared', 'local', 'prod'], ['local', 'prod']]);
  assert.deepStrictEqual(Object.keys(op({ op: 'deleteEnvironment', env: 'prod' }).priv), ['dev']);
  assert.deepStrictEqual(op({ op: 'deleteVariable', name: 'password' }).priv, { dev: { host: 'secret-host' }, prod: {} });
  assert.deepStrictEqual(op({ op: 'addEnvironment', env: 'test' }).pub.test, {});
  // Missing files are created only when something is written to them.
  assert.deepStrictEqual(envs.applyEnvOperation(null, null, { op: 'addVariable', name: 'host' }), { pub: { dev: { host: '' } }, priv: null });
  // JSON in the style of the file
  assert.strictEqual(envs.formatJson({ a: { b: 1 } }, '{\r\n    "x": {}\r\n}\r\n'), '{\r\n    "a": {\r\n        "b": 1\r\n    }\r\n}\r\n');
  assert.strictEqual(envs.formatJson({}, null), '{}\n');
});

// ---------- definition, references and rename of variables

// An index over files given as { path: text }. .http files use the env files in `envDirs[path]` (default: /w).
function variableIndex(files, envDirs = {}) {
  const isEnv = f => /http-client(\.private)?\.env\.json$/.test(f);
  const all = Object.keys(files);
  return buildIndex({
    httpFiles: all.filter(f => f.endsWith('.http')).map(f => ({ fsPath: f, text: files[f], envDir: envDirs[f] || '/w' })),
    envFiles: all.filter(isEnv).map(f => ({ fsPath: f, text: files[f] })),
    readLinked: f => files[f]
  });
}
// The occurrence at the first (or n-th) place where `text` is found, at `offset` characters into it.
function occurrenceIn(index, files, file, text, n = 0) {
  let at = -1;
  for (let i = 0; i <= n; i++) at = files[file].indexOf(text, at + 1);
  assert.ok(at >= 0, `${text} in ${file}`);
  const before = files[file].slice(0, at).split('\n');
  return index.occurrenceAt(file, before.length - 1, before[before.length - 1].length);
}
function renamed(files, edits) {
  const out = { ...files };
  for (const file of Object.keys(files)) {
    const lines = files[file].split('\n');
    for (const e of edits.filter(x => x.fsPath === file).sort((a, b) => b.line - a.line || b.start - a.start)) {
      lines[e.line] = lines[e.line].slice(0, e.start) + e.newText + lines[e.line].slice(e.end);
    }
    out[file] = lines.join('\n');
  }
  return out;
}
const rename = (files, file, text, newName, n = 0, envDirs) => {
  const index = variableIndex(files, envDirs);
  return renamed(files, index.renameEdits(occurrenceIn(index, files, file, text, n), newName));
};
const places = list => list.map(o => `${path.basename(o.fsPath)}:${o.line}:${o.start}`).sort();

test('parser: positions of variables, scripts and substituted lines', () => {
  const text = '@a = 1\r\n\r\n### T {{no}}\r\n  @b = 2\r\n< {%\r\n  x();\r\n%}\r\n# {{no}}\r\nGET http://x/{{a}}\r\n  ?q={{b}}\r\nH: {{a}}\r\n\r\n# {{b}}\r\n<@ ./{{a}}.json\r\n\r\n> {% y(); %}\r\n>> ./{{a}}.txt\r\n';
  const { blocks } = parse(text);
  assert.deepStrictEqual(blocks.map(b => [b.startLine, b.endLine, b.fileScope]), [[0, 1, true], [2, 17, false]]);
  assert.deepStrictEqual(blocks[0].variables, [{ name: 'a', line: 0, start: 1, end: 2 }]);
  assert.deepStrictEqual(blocks[1].variables, [{ name: 'b', line: 3, start: 3, end: 4 }]);
  assert.deepStrictEqual(blocks[1].scripts.map(s => [s.code, s.line, s.character]), [['\n  x();\n', 4, 4], [' y(); ', 15, 4]]);
  assert.deepStrictEqual(blocks[1].substituted.filter(no => text.split('\r\n')[no]), [8, 9, 10, 12, 13, 16]);
});

test('variables: request variables are separate from those of the file', () => {
  const files = { '/w/a.http': '@host = a\n\n### A\nGET http://{{host}}/\n\n### B\n@host = {{host}}/v2\nGET http://{{ host }}/\n' };
  const index = variableIndex(files);
  const local = occurrenceIn(index, files, '/w/a.http', 'host }}');
  assert.deepStrictEqual(places(index.definitions(local)), ['a.http:6:1']);
  assert.deepStrictEqual(places(index.references(local)), ['a.http:6:1', 'a.http:7:14']);
  assert.strictEqual(rename(files, '/w/a.http', 'host }}', 'own')['/w/a.http'],
    '@host = a\n\n### A\nGET http://{{host}}/\n\n### B\n@own = {{host}}/v2\nGET http://{{ own }}/\n');
  assert.strictEqual(rename(files, '/w/a.http', 'host', 'base')['/w/a.http'],
    '@base = a\n\n### A\nGET http://{{base}}/\n\n### B\n@host = {{base}}/v2\nGET http://{{ host }}/\n');
});

test('variables: values are resolved in the request that uses them', () => {
  // {{id}} in @url is the one of the request
  const files = { '/w/a.http': '@url = http://x/{{id}}\n\n### A\n@id = 1\nGET {{url}}\n\n### B\n< {% request.variables.set("id", 2); %}\nGET {{url}}\n' };
  assert.strictEqual(rename(files, '/w/a.http', 'id', 'item')['/w/a.http'], files['/w/a.http'].replace(/\bid\b/g, 'item'));
});

const ENV = {
  '/w/http-client.env.json': '{\n  "$shared": { "host": "s" },\n  "dev": {\n    "host": "d",\n    "url": "http://{{host}}",\n    "Security": { "Auth": { "host": { "Scope": "{{host}}" } } }\n  }, "prod": { "n": [1, -2e3, true, null] }\n}\n',
  '/w/http-client.private.env.json': '{"dev":{"host":"p"},"prod":{"other":"host"}}',
  '/w/a.http': 'GET {{url}}/{{host}}\n\n> {%\n  // client.global.set("host", 1)\n  client.log(request.environment.get("host"), client.variables.environment.get(\'host\'));\n  client.global.headers.set("host", "x");\n%}\n',
  '/w/sub/b.http': '### B {{host}}\n# {{host}}\nPOST http://{{host}}\n\n<@ ./body.json\n',
  '/w/sub/body.json': '{"h": "{{host}}", "host": 1}'
};

test('variables: environment variables in all files', () => {
  const index = variableIndex(ENV);
  const usage = occurrenceIn(index, ENV, '/w/sub/b.http', 'host', 2);
  assert.deepStrictEqual(places(index.definitions(usage, 'dev')), ['http-client.private.env.json:0:9'], 'the value that is used');
  assert.deepStrictEqual(places(index.definitions(usage, 'prod')), ['http-client.env.json:1:16'], '$shared');
  assert.deepStrictEqual(places(index.definitions(usage, null)), ['http-client.env.json:1:16']);
  const url = occurrenceIn(index, ENV, '/w/a.http', 'url');
  assert.deepStrictEqual(places(index.definitions(url, 'prod')), ['http-client.env.json:4:5'], 'only in another environment');

  const result = rename(ENV, '/w/http-client.env.json', 'host', 'server');
  assert.strictEqual(result['/w/http-client.env.json'], ENV['/w/http-client.env.json']
    .replace('"host": "s"', '"server": "s"').replace('"host": "d"', '"server": "d"').replace('http://{{host}}', 'http://{{server}}'));
  assert.strictEqual(result['/w/http-client.private.env.json'], '{"dev":{"server":"p"},"prod":{"other":"host"}}');
  assert.strictEqual(result['/w/a.http'], ENV['/w/a.http'].replace('/{{host}}', '/{{server}}')
    .replace('environment.get("host")', 'environment.get("server")').replace("get('host')", "get('server')"));
  assert.strictEqual(result['/w/sub/b.http'], ENV['/w/sub/b.http'].replace('http://{{host}}', 'http://{{server}}'));
  assert.strictEqual(result['/w/sub/body.json'], '{"h": "{{server}}", "host": 1}');
});

test('variables: environments of other folders are separate', () => {
  const files = {
    '/w/http-client.env.json': '{"dev":{"host":"1"}}', '/w/a.http': 'GET {{host}}\n',
    '/x/http-client.env.json': '{"dev":{"host":"2"}}', '/x/b.http': 'GET {{host}}\n', '/y/c.http': 'GET {{host}}\n'
  };
  const dirs = { '/x/b.http': '/x', '/y/c.http': '/y' };
  const result = rename(files, '/w/a.http', 'host', 'h', 0, dirs);
  assert.deepStrictEqual(Object.keys(files).filter(f => result[f] !== files[f]), ['/w/http-client.env.json', '/w/a.http']);
});

test('variables: global variables and external scripts', () => {
  const files = {
    '/w/a.http': '### A\nGET http://x\n\n> {% client.global.set("id", 1); client.global.set("id" + 1, 2); %}\n',
    '/w/b.http': '### B\n< ./sign.js\nGET http://x/{{id}}\nX: {{sig}}\n\n### C\nGET http://x/{{sig}}\n',
    '/w/sign.js': 'request.variables.set("sig",\n  client.global.get("id"));\n'
  };
  const byId = rename(files, '/w/b.http', 'id', 'itemId');
  assert.strictEqual(byId['/w/a.http'], files['/w/a.http'].replace('"id", 1', '"itemId", 1'));
  assert.strictEqual(byId['/w/b.http'], files['/w/b.http'].replace('{{id}}', '{{itemId}}'));
  assert.strictEqual(byId['/w/sign.js'], files['/w/sign.js'].replace('"id"', '"itemId"'));
  const bySig = rename(files, '/w/b.http', 'sig', 'signature', 1);
  assert.strictEqual(bySig['/w/b.http'], files['/w/b.http'].replace('X: {{sig}}', 'X: {{signature}}'), 'not in the other request');
  assert.ok(bySig['/w/sign.js'].includes('set("signature"'));
  const index = variableIndex(files);
  assert.deepStrictEqual(index.scriptNames('/w/b.http', 2), { request: ['sig'], global: ['id'] });
  assert.deepStrictEqual(index.scriptNames('/w/a.http', 1), { request: [], global: ['id'] });
});

test('variables: renames that are refused', () => {
  const files = { ...ENV, '/w/a.http': '@mine = 1\nGET {{url}}/{{host}}/{{nope}}/{{$uuid}}\n' };
  const refused = (text, newName, reason, n = 0, f = files) => assert.throws(() => rename(f, '/w/a.http', text, newName, n), reason);
  assert.strictEqual(occurrenceIn(variableIndex(files), files, '/w/a.http', '$uuid'), undefined);
  refused('nope', 'x', /not defined/);
  for (const bad of ['', 'a b', '$x', '{{x}}', 'a"b']) refused('host', bad, /not a valid/);
  refused('host', 'url', /already/);
  refused('host', 'mine', /already/);
  refused('host', 'Security', /not a valid/);
  refused('host', 'x', /http-client\.env\.json/, 0, { ...files, '/w/http-client.env.json': '{"dev": {"host": "x",' });
  assert.deepStrictEqual(rename(files, '/w/a.http', 'host', 'host'), files, 'the same name: nothing to do');
});

test('variables: a rename does not change what is sent', () => {
  const files = {
    '/w/http-client.env.json': '{"$shared":{"host":"h"},"dev":{"base":"http://{{host}}/{{path}}"}}',
    '/w/a.http': '@path = p\n@url = {{base}}?{{q}}\n\n### A\n@q = 1\nGET {{url}}\nX: {{path}}\n\n### B\n@path = {{path}}/b\n@q = 2\nPOST {{url}}\n\n{"p":"{{path}}","h":{"a":"{{host}}"}}\n'
  };
  const sent = f => {
    const env = JSON.parse(f['/w/http-client.env.json']);
    const parsed = parse(f['/w/a.http']);
    return parsed.requests.map(r => buildRequest(r, { envVars: { ...env.$shared, ...env.dev }, fileVars: parsed.fileVariables, localVars: r.variables }, '/w'));
  };
  const index = variableIndex(files);
  for (const occurrence of index.occurrences) {
    assert.deepStrictEqual(sent(renamed(files, index.renameEdits(occurrence, 'renamed'))), sent(files), JSON.stringify(occurrence.name));
  }
  assert.ok(index.occurrences.length > 15);
});

test('intellisense: variable names in scripts', () => {
  const names = before => (intellisense.scriptCompletions(before, 'pre') || {}).names;
  assert.strictEqual(names('client.variables.global.get("'), 'global');
  assert.strictEqual(names('client.variables.file.get("a'), 'file');
  assert.strictEqual(names('client.variables.environment.get("'), 'environment');
  assert.strictEqual(names("client.variables.request.set('"), 'request');
  assert.strictEqual(names('request.variables.get("'), 'request');
  assert.strictEqual(names('client.global.headers.set("'), undefined);
});

// ---------- tools for AI agents

const AGENT_DIR = path.join(tmp, 'agent');
fs.mkdirSync(path.join(AGENT_DIR, 'ws', 'sub'), { recursive: true });
fs.writeFileSync(path.join(AGENT_DIR, 'outside.http'), 'GET http://x\n');
fs.symlinkSync(path.join(AGENT_DIR, 'outside.http'), path.join(AGENT_DIR, 'ws', 'link.http'));
fs.writeFileSync(path.join(AGENT_DIR, 'ws', 'note.txt'), '');
fs.writeFileSync(path.join(AGENT_DIR, 'ws', 'sub', 'a.http'),
  '### Login\n# @name login\nPOST {{base}}/login\n\n### Same\nGET {{base}}/1\n\n### Same\nGET {{base}}/2\n\n###\nDELETE {{base}}/3\n');

const okResult = (over = {}, response = {}) => ({
  title: 'login', tests: [], logs: [], missing: [], error: null, savedTo: null,
  request: { method: 'POST', url: 'http://x/login', headers: [] },
  response: { status: 200, statusText: 'OK', headers: [], setCookies: [], durationMs: 1, mimeType: 'text/plain', text: 'ok', parsedBody: 'ok', bodyBuffer: Buffer.from('ok'), ...response },
  ...over
});
function agentTools(over = {}) {
  const ws = path.join(AGENT_DIR, 'ws');
  const calls = { approve: [], send: [] };
  const tools = createAgentTools({
    isTrusted: () => true, folders: () => [ws], listFiles: async () => [path.join(ws, 'sub', 'a.http')],
    readFile: f => fs.readFileSync(f, 'utf8'), hasUnsavedChanges: () => false,
    environments: () => ({ names: ['dev', 'prod'], selected: 'dev', variables: env => (env === 'dev' ? ['base', 'password'] : ['base']), secrets: () => [] }),
    approve: async r => { calls.approve.push(r); return true; },
    send: async r => { calls.send.push(r); return { result: okResult(), tokens: [] }; },
    ...over
  });
  return { tools, calls, send: (request, more) => tools.call('httpclient_send_request', { file: 'sub/a.http', request, ...more }) };
}

test('agents: list requests and environments', async () => {
  const { tools } = agentTools();
  const list = await tools.call('httpclient_list_requests', {});
  assert.deepStrictEqual(list, { isError: false, text: 'sub/a.http\n  line 3: login – POST {{base}}/login\n  line 6: Same – GET {{base}}/1\n  line 9: Same – GET {{base}}/2\n  line 12: DELETE {{base}}/3' });
  assert.strictEqual((await tools.call('httpclient_list_requests', { file: 'sub/a.http' })).text, list.text);
  assert.strictEqual((await tools.call('httpclient_list_environments', { file: 'sub/a.http' })).text,
    'dev (selected): base, password\nprod: base');
});

test('agents: which request is sent', async () => {
  const { send, calls } = agentTools();
  const sent = async (...args) => {
    const r = await send(...args);
    return r.isError ? r.text : `${calls.send[calls.send.length - 1].req.method} ${calls.send[calls.send.length - 1].environment}`;
  };
  assert.strictEqual(await sent('login'), 'POST dev');
  assert.strictEqual(await sent('Login'), 'POST dev', 'the title');
  assert.strictEqual(await sent('12', { environment: 'prod' }), 'DELETE prod');
  assert.strictEqual(await sent(6), 'GET dev');
  assert.ok(/more than one.*line 6.*line 9/is.test(await sent('Same')));
  assert.ok(/no request.*line 3: login/is.test(await sent('nope')));
  assert.ok(/no request/i.test(await sent('99')));
  assert.ok(/not found.*dev, prod/i.test(await sent('login', { environment: 'test' })));
  assert.ok(/"request"/.test(await sent(undefined)));
});

test('agents: files outside the workspace, untrusted workspaces and denied requests', async () => {
  const { tools, calls } = agentTools();
  const refused = async (file, reason) => {
    const r = await tools.call('httpclient_send_request', { file, request: '1' });
    assert.ok(r.isError && reason.test(r.text), r.text);
  };
  await refused('../outside.http', /not in the workspace/);
  await refused(path.join(AGENT_DIR, 'outside.http'), /not in the workspace/);
  await refused('link.http', /not in the workspace/);
  await refused('note.txt', /\.http/);
  await refused('missing.http', /not found/i);
  await refused(undefined, /"file"/);
  assert.deepStrictEqual(calls, { approve: [], send: [] });
  assert.ok((await tools.call('nope', {})).isError);
  assert.ok(/trust/.test((await agentTools({ isTrusted: () => false }).send('login')).text));
  const denied = agentTools({ approve: async () => false });
  const r = await denied.send('login');
  assert.ok(r.isError && /not allow/.test(r.text) && denied.calls.send.length === 0);
});

test('agents: one request at a time', async () => {
  let running = 0, most = 0;
  const { send } = agentTools({ send: async () => {
    most = Math.max(most, ++running);
    await new Promise(r => setTimeout(r, 5));
    running--;
    if (most === 1 && !send.failed) { send.failed = true; throw new Error('boom'); }
    return { result: okResult(), tokens: [] };
  } });
  const results = await Promise.all([send('login'), send('login'), send('login')]);
  assert.strictEqual(most, 1);
  assert.deepStrictEqual(results.map(r => r.isError), [true, false, false], 'a failure does not block the next one');
});

test('agents: secrets are not in the output', async () => {
  const secret = 'p/w "ä"';
  const body = JSON.stringify({ echo: secret, url: encodeURIComponent(secret), basic: 'dXNlcjpwdw==', t: 'oauth-token', sid: 'cookie-1', short: 'abc' });
  const { send } = agentTools({
    environments: () => ({ names: ['dev'], selected: 'dev', variables: () => [], secrets: () => [secret, 'abc'] }),
    send: async () => ({
      tokens: ['oauth-token'],
      result: okResult({
        logs: [`log ${secret}`], tests: [{ name: 't', passed: false, error: `got ${secret}` }],
        request: { method: 'GET', url: `http://x/?p=${encodeURIComponent(secret)}`, headers: [{ name: 'authorization', value: 'Basic dXNlcjpwdw==' }] }
      }, {
        headers: [{ name: 'x-echo', value: 'oauth-token' }, { name: 'set-cookie', value: 'sid=cookie-1; Path=/' }, { name: 'set-cookie', value: 'a=b' }],
        setCookies: ['sid=cookie-1; Path=/', 'a=b'], text: body, parsedBody: JSON.parse(body), mimeType: 'application/json', bodyBuffer: Buffer.from(body)
      })
    })
  });
  const { text } = await send('login');
  for (const leaked of [secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret), 'dXNlcjpwdw==', 'oauth-token', 'cookie-1', 'a=b']) {
    assert.ok(!text.includes(leaked), `${leaked} in\n${text}`);
  }
  assert.ok(text.includes('set-cookie: sid=***; Path=/') && text.includes('"short": "abc"'), text);
  const failed = await agentTools({
    environments: () => ({ names: [], selected: null, variables: () => [], secrets: () => [secret] }),
    send: async () => { throw new Error(`cannot reach ${secret}`); }
  }).send('login');
  assert.strictEqual(failed.text, 'cannot reach ***');

  assert.deepStrictEqual(secretValues({
    dev: { password: 'secret', pin: 12345, ok: true, nested: { a: ['deep'] }, full: 'x-{{password}}',
      Security: { Auth: { a: { Type: 'OAuth2', 'Token URL': 'http://t', 'Client Secret': 'cs-1' } } } }
  }, v => v.replace('{{password}}', 'secret')).sort(), ['12345', 'cs-1', 'deep', 'secret', 'x-secret']);
});

test('agents: long bodies are cut, unsaved changes are mentioned', async () => {
  const text = 'x'.repeat(50000);
  const { send } = agentTools({ hasUnsavedChanges: () => true, send: async () => ({ tokens: [], result: okResult({}, { text, parsedBody: text, bodyBuffer: Buffer.from(text) }) }) });
  const r = await send('login');
  assert.ok(r.text.length < 21000 && /20000 of 50000 characters/.test(r.text) && /unsaved/.test(r.text) && r.text.includes('HTTP/1.1 200 OK'));
});

const RPC_TOOLS = [{ name: 'echo', description: 'd', inputSchema: { type: 'object' } }];
const rpcHandler = label => createRpcHandler({
  version: '1.2.3', tools: RPC_TOOLS,
  call: async (name, args) => {
    if (args.wait) await new Promise(r => setTimeout(r, args.wait));
    return { text: `${label}:${name}:${args.v}`, isError: false };
  }
});

test('mcp: protocol', async () => {
  const handle = rpcHandler('w');
  const rpc = async m => JSON.parse(await handle(typeof m === 'string' ? m : JSON.stringify({ jsonrpc: '2.0', id: 1, ...m })));
  const init = (await rpc({ method: 'initialize', params: { protocolVersion: '2025-03-26' } })).result;
  assert.deepStrictEqual([init.protocolVersion, init.capabilities, init.serverInfo.version], ['2025-03-26', { tools: {} }, '1.2.3']);
  assert.strictEqual((await rpc({ method: 'initialize', params: { protocolVersion: '1999-01-01' } })).result.protocolVersion, '2025-06-18');
  assert.deepStrictEqual((await rpc({ method: 'ping' })).result, {});
  assert.deepStrictEqual((await rpc({ method: 'tools/list' })).result, { tools: RPC_TOOLS });
  assert.deepStrictEqual((await rpc({ method: 'tools/call', params: { name: 'echo', arguments: { v: 1 } } })).result,
    { content: [{ type: 'text', text: 'w:echo:1' }], isError: false });
  assert.strictEqual((await rpc({ method: 'nope' })).error.code, -32601);
  assert.strictEqual((await rpc('{')).error.code, -32700);
  assert.strictEqual((await rpc('[]')).error.code, -32600);
  assert.strictEqual((await rpc({ method: 'tools/call' })).error.code, -32602);
  assert.strictEqual(await handle('{"jsonrpc":"2.0","method":"notifications/initialized"}'), undefined);
});

// The bridge as the agent starts it, with a line-based client.
function startBridge(dir, cwd) {
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(__dirname, '..', 'mcp', 'bridge.js'), path.join(dir, 'bridge.js'));
  const env = { ...process.env, HTTP_CLIENT_MCP_WAIT_MS: '1500' };
  delete env.CLAUDE_PROJECT_DIR;
  const child = require('child_process').spawn(process.execPath, [path.join(dir, 'bridge.js')], { cwd, env, stdio: ['pipe', 'pipe', 'inherit'] });
  const waiting = new Map();
  require('readline').createInterface({ input: child.stdout }).on('line', l => { const m = JSON.parse(l); waiting.get(m.id)(m); });
  let id = 0;
  const call = args => new Promise(resolve => {
    waiting.set(++id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'echo', arguments: args } })}\n`);
  });
  return { child, call, text: async args => { const m = await call(args); return m.result ? m.result.content[0].text : `error: ${m.error.message}`; } };
}

test('mcp: the bridge finds the window of the folder and reconnects', async () => {
  const dir = path.join(tmp, 'mcp');
  const outer = path.join(AGENT_DIR, 'ws');
  const inner = path.join(outer, 'sub');
  const open = (folder, label) => startServer({ dir, folders: [folder], handle: rpcHandler(label) });
  fs.mkdirSync(dir, { recursive: true });
  // Left over from a window that crashed
  fs.writeFileSync(path.join(dir, 'dead.json'), JSON.stringify({ pid: process.pid, socket: path.join(dir, 'gone.sock'), token: 'x', folders: [inner] }));
  fs.writeFileSync(path.join(dir, 'dead2.json'), JSON.stringify({ pid: 2 ** 22 + 1, socket: 'x', token: 'x', folders: [inner] }));
  const bridge = startBridge(dir, inner);
  try {
    const first = bridge.text({ v: 'ä' }); // sent before VS Code is ready
    await new Promise(r => setTimeout(r, 300));
    const a = await open(outer, 'outer');
    if (process.platform !== 'win32') assert.strictEqual(fs.statSync(dir).mode & 0o777, 0o700);
    assert.ok(!fs.existsSync(path.join(dir, 'dead2.json')), 'the process is gone');
    assert.strictEqual(await first, 'outer:echo:ä');
    const b = await open(inner, 'inner');
    const cut = bridge.text({ v: 2, wait: 3000 });
    await new Promise(r => setTimeout(r, 100));
    a.dispose(); // the window is closed or reloaded during a call
    assert.ok(/error: .*closed/.test(await cut));
    assert.strictEqual(await bridge.text({ v: 3 }), 'inner:echo:3');
    b.setFolders([path.join(AGENT_DIR, 'other')]);
    b.dispose();
    assert.deepStrictEqual(fs.readdirSync(dir).filter(f => !/^dead|bridge/.test(f)), []);
    assert.ok(/error: .*VS Code/.test(await bridge.text({ v: 4 })));
  } finally {
    bridge.child.kill();
  }
});

test('mcp: a connection without the token is closed', async () => {
  const dir = path.join(tmp, 'mcp2');
  const s = await startServer({ dir, folders: ['/w'], handle: rpcHandler('w') });
  const record = JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir).find(f => f.endsWith('.json'))), 'utf8'));
  const received = await new Promise((resolve, reject) => {
    let data = '';
    const c = require('net').connect(record.socket, () => c.write('{"token":"wrong"}\n{"jsonrpc":"2.0","id":1,"method":"ping"}\n'));
    c.on('data', d => { data += d; }).on('close', () => resolve(data)).on('error', reject);
  });
  assert.strictEqual(received, '');
  s.dispose();
});

server.listen(0, '127.0.0.1', async () => {
  let failed = 0;
  for (const t of tests) {
    try { await t.fn(); console.log(`✓ ${t.name}`); }
    catch (e) { failed++; console.log(`✗ ${t.name}\n  ${e.stack}`); }
  }
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(failed ? `${failed} failed` : 'all passed');
  process.exit(failed ? 1 : 0);
});
