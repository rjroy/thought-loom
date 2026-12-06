// Opt-in synthetic compatibility probe. Never connect this to a real service or provider.
// Run: OPENCODE_TEST_BINARY=/absolute/path/to/opencode.exe bun --no-env-file scripts/opencode-plugin-compatibility.ts
import { OpenCode } from '@opencode/client';
import { prepareIsolatedLaunch } from '../tests/opencode/isolation';
import { installTerminationCleanup } from '../tests/opencode/lifecycle';
import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';

const binary = process.env.OPENCODE_TEST_BINARY;
if (!binary || !isAbsolute(binary) || await realpath(binary) !== binary) throw new Error('Select a direct absolute OPENCODE_TEST_BINARY, without symlinks');
const signature = await readFile(binary);
assert(signature.subarray(0, 4).equals(Buffer.from([127, 69, 76, 70])), 'Binary must be a direct ELF executable');
const cli = dirname(dirname(binary));
const cliPackage = JSON.parse(await readFile(join(cli, 'package.json'), 'utf8')) as { name: string; version: string };
assert.equal(cliPackage.name, '@opencode/cli');
// The installed package layout identifies the matching platform artifact, not an arbitrary ELF.
const installRoot = dirname(dirname(dirname(dirname(cli))));
const platform = join(installRoot, `@opencode+cli-linux-x64@${cliPackage.version}`, 'node_modules/@opencode/cli-linux-x64');
const platformPackage = JSON.parse(await readFile(join(platform, 'package.json'), 'utf8')) as { name: string; version: string };
assert.equal(platformPackage.name, '@opencode/cli-linux-x64');
assert.equal(platformPackage.version, cliPackage.version);
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
assert.equal(digest(signature), digest(await readFile(join(platform, 'bin/opencode'))), 'CLI and platform binary differ');
assert.equal(await realpath('/tmp/opencode'), '/tmp/opencode');
const inspect = async (path: string) => {
  try {
    const s = await lstat(path);
    return s.isSymbolicLink() ? 'symlink' as const : s.isDirectory() ? 'directory' as const : s.isFile() ? 'file' as const : 'error' as const;
  } catch (e) { return (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' as const : 'error' as const; }
};
assert.equal(await inspect('/etc/opencode'), 'missing', 'System OpenCode configuration must be absent');
const root = await mkdtemp('/tmp/opencode/plugin-compat-');
const dirs = ['home', 'xdg-config', 'data', 'cache', 'state', 'tmp', 'config', 'db', 'workspace', 'plugin'];
let child: ReturnType<typeof spawn> | undefined;
let install: ReturnType<typeof spawn> | undefined;
let provider: ReturnType<typeof Bun.serve> | undefined;
let nativeOutput = '';
const events: unknown[] = [];
const requests: { messages: unknown; tools: unknown }[] = [];
const arrivals: { valid: boolean }[] = [];
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const report: Record<string, unknown> = { root, binary, result: 'FAIL' };
const lifecycle = installTerminationCleanup({
  actionTimeoutMs: 10000,
  onError: error => { report.result = 'FAIL'; report.cleanupError = String(error); process.exitCode = 1; },
  onSignal: signal => { report.result = 'FAIL'; report.signal = signal; },
});
async function stopGroup(processToStop: ReturnType<typeof spawn> | undefined): Promise<void> {
  if (!processToStop?.pid) return;
  const pid = processToStop.pid;
  try { process.kill(-pid, 'SIGTERM'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
  await delay(1000);
  try { process.kill(-pid, 0); process.kill(-pid, 'SIGKILL'); await delay(200); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
  try { process.kill(-pid, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return; throw error; }
  throw new Error(`Owned process group ${pid} still exists`);
}
lifecycle.add(async () => { await stopGroup(install); report.installCleanup = 'process group stopped'; });
lifecycle.add(async () => { await stopGroup(child); report.nativeCleanup = 'process group stopped'; });
lifecycle.add(async () => { if (provider) await Promise.resolve(provider.stop(true)); report.providerCleanup = 'stopped'; });
lifecycle.add(async () => {
  for (const dir of dirs) await rm(join(root, dir), { recursive: true, force: true });
  await rm(join(root, 'empty.gitconfig'), { force: true });
  report.fixtureCleanup = 'removed';
});
lifecycle.add(async () => {
  await writeFile(join(root, 'receipt.json'), JSON.stringify({ ...report, events, arrivals, requests, nativeOutput }, null, 2));
  console.log(JSON.stringify(report, null, 2));
});
try {
  for (const dir of dirs) { lifecycle.throwIfStopping(); await mkdir(join(root, dir), { mode: 0o700 }); }
  lifecycle.throwIfStopping();
  await writeFile(join(root, 'empty.gitconfig'), '');
  // Bootstrap only public, pinned plugin SDK in the fixture. No repository install or credentials.
  await writeFile(join(root, 'plugin/package.json'), JSON.stringify({ name: 'fixture-plugin', type: 'module', private: true, dependencies: { '@opencode/plugin': '2.4.5' } }));
  lifecycle.throwIfStopping();
  const installer = spawn(process.execPath, ['install', '--no-progress', '--ignore-scripts'], {
    cwd: join(root, 'plugin'), env: { HOME: join(root, 'home'), PATH: '/usr/bin:/bin', TMPDIR: join(root, 'tmp') }, stdio: 'pipe', detached: true,
  });
  install = installer;
  let installOutput = '';
  installer.stdout?.on('data', x => { installOutput += x; });
  installer.stderr?.on('data', x => { installOutput += x; });
  const installTimer = setTimeout(() => installer.kill('SIGKILL'), 60000);
  const installCode = await new Promise<number | null>(resolve => installer.on('close', resolve));
  clearTimeout(installTimer);
  lifecycle.throwIfStopping();
  assert.equal(installCode, 0, `fixture plugin install failed: ${installOutput}`);
  provider = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/event' && req.method === 'POST') { events.push(await req.json()); return new Response('ok'); }
    if (url.pathname !== '/v1/chat/completions' || req.method !== 'POST') return new Response('not found', { status: 404 });
    const arrival = { valid: false };
    arrivals.push(arrival);
    let body: { model: string; messages: unknown[]; tools?: { function?: { name?: string } }[] };
    try { body = await req.json(); } catch { return new Response('bad request', { status: 400 }); }
    if (!body || body.model !== 'fixture-model' || !Array.isArray(body.messages)) return new Response('bad request', { status: 400 });
    arrival.valid = true;
    requests.push({ messages: body.messages, tools: body.tools });
    const frame = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture-model', choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } } : {}) })}\n\n`;
    const toolResult = JSON.stringify(body.messages).includes('fixture-result-42');
    const delta = toolResult ? { content: 'fixture-complete' } : { tool_calls: [{ index: 0, id: 'call_fixture_42', type: 'function', function: { name: 'fixture_echo', arguments: '{"value":"fixture-input"}' } }] };
    return new Response(frame(delta, null) + frame({}, toolResult ? 'stop' : 'tool_calls') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  } });
  const origin = `http://127.0.0.1:${provider.port}`;
  const plugin = `
import { Plugin } from '@opencode/plugin';
const emit = value => fetch(${JSON.stringify(origin + '/event')}, {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(value)});
export default Plugin.define({id:'fixture-compat', async setup(ctx) {
  await ctx.tool.transform(editor => editor.add({
    name:'fixture_echo', description:'Return a synthetic fixture value',
    input:{type:'object',properties:{value:{type:'string'}},required:['value'],additionalProperties:false},
    options:{codemode:false},
    execute:async (input, context) => {
      await emit({kind:'execute', input, sessionID:context.sessionID, messageID:context.messageID, id:context.id});
      return {content:'fixture-result-42'};
    }
  }));
  await ctx.session.hook('title', event => { event.result = 'Fixture title'; });
  await ctx.session.hook('context', async event => {
    await emit({kind:'context', sessionID:event.sessionID, keys:Object.keys(event), messages:event.messages});
    if (JSON.stringify(event.messages).includes('fixture-foreign-continuation')) throw new Error('fixture foreign continuation denied');
  });
}});
`;
  await writeFile(join(root, 'plugin/index.js'), plugin);
  lifecycle.throwIfStopping();
  const config = JSON.stringify({ model: 'fixture-provider/fixture-model', update: 'disable', share: 'disabled', snapshots: false, providers: { 'fixture-provider': { env: [], package: '@opencode/ai/providers/openai-compatible', settings: { baseURL: `${origin}/v1`, apiKey: 'fixture-only' }, models: { 'fixture-model': { type: 'chat', capabilities: { tools: true, input: ['text'], output: ['text'] }, limit: { context: 131072, output: 2048 } } } } } });
  const paths = { HOME: join(root, 'home'), OPENCODE_TEST_HOME: join(root, 'home'), XDG_CONFIG_HOME: join(root, 'xdg-config'), XDG_DATA_HOME: join(root, 'data'), XDG_CACHE_HOME: join(root, 'cache'), XDG_STATE_HOME: join(root, 'state'), TMPDIR: join(root, 'tmp'), OPENCODE_CONFIG_DIR: join(root, 'config'), OPENCODE_DB: join(root, 'db/opencode.db'), GIT_CONFIG_GLOBAL: join(root, 'empty.gitconfig') };
  const password = randomBytes(24).toString('hex');
  const spec = await prepareIsolatedLaunch({ root, cwd: join(root, 'workspace'), paths, config, providerOrigin: origin, password, host: '127.0.0.1', port: 0, hostEnvironment: { OPENCODE_TEST_BINARY: binary } }, inspect);
  lifecycle.throwIfStopping();
  spec.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ ...JSON.parse(config), plugins: [join(root, 'plugin')] });
  child = spawn(spec.executable, spec.args, { cwd: spec.cwd, env: spec.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout?.on('data', x => { nativeOutput = (nativeOutput + x).slice(-200000); });
  child.stderr?.on('data', x => { nativeOutput = (nativeOutput + x).slice(-200000); });
  const deadline = Date.now() + 30000;
  let nativeUrl: string | undefined;
  while (Date.now() < deadline && !nativeUrl) {
    nativeUrl = /server listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(nativeOutput)?.[1];
    if (child.exitCode !== null) throw new Error(`native startup exited: ${nativeOutput}`);
    if (!nativeUrl) await delay(50);
  }
  assert(nativeUrl, `native readiness timeout: ${nativeOutput}`);
  assert(![3000, 3001, 9443, 4173, 4317, 48763].includes(Number(new URL(nativeUrl).port)), 'native chose a protected port');
  const client = OpenCode.make({ baseUrl: nativeUrl, headers: { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}` } });
  const identity = await client.server.info({ signal: AbortSignal.timeout(10000) });
  assert.equal(identity.pid, child.pid);
  report.identity = identity;
  const session = await client.session.create({ location: { directory: join(root, 'workspace') }, title: 'Fixture', model: { providerID: 'fixture-provider', id: 'fixture-model' }, permissions: [{ action: '*', resource: '*', effect: 'allow' }] });
  const prompt = await client.session.prompt({ sessionID: session.id, text: 'fixture-owned-prompt' });
  await client.session.wait({ sessionID: session.id }, { signal: AbortSignal.timeout(30000) });
  const execution = events.find((event: any) => event.kind === 'execute') as Record<string, unknown> | undefined;
  assert(execution, `no executor event: ${JSON.stringify({ events, requests, nativeOutput })}`);
  assert.equal(execution.sessionID, session.id);
  assert.equal(typeof execution.messageID, 'string');
  assert.equal(execution.id, 'call_fixture_42');
  assert.deepEqual(execution.input, { value: 'fixture-input' });
  assert(requests.some(r => JSON.stringify(r.tools).includes('fixture_echo')), 'direct tool not advertised');
  assert.equal(arrivals.length, 2, 'expected exactly two provider endpoint arrivals');
  assert(arrivals.every(arrival => arrival.valid), 'invalid owned provider endpoint arrival');
  assert.equal(requests.length, 2, 'expected exactly initial and immediately following model requests');
  const nextMessages = requests[1].messages;
  assert(Array.isArray(nextMessages), 'next provider messages missing');
  assert(nextMessages.some((message: unknown) => {
    if (!message || typeof message !== 'object') return false;
    const value = message as Record<string, unknown>;
    return value.role === 'tool' && value.tool_call_id === 'call_fixture_42' && value.content === 'fixture-result-42';
  }), 'next provider request lacks the exact matching tool result');
  const contexts = events.filter((event: any) => event.kind === 'context') as { sessionID: string; messages: unknown[] }[];
  assert(contexts.some(event => event.sessionID === session.id && JSON.stringify(event.messages).includes(prompt.id)), 'owned prompt absent from pre-model context');
  assert(contexts.some(event => JSON.stringify(event.messages).includes(String(execution.messageID)) && JSON.stringify(event.messages).includes('call_fixture_42') && JSON.stringify(event.messages).includes('fixture-result-42')), 'next context lacks matching assistant, call and result');
  report.toolProof = { promptID: prompt.id, execution, providerRequests: requests.length };
  const before = arrivals.length;
  const foreign = await client.session.prompt({ sessionID: session.id, text: 'fixture-foreign-continuation' });
  await client.session.wait({ sessionID: session.id }, { signal: AbortSignal.timeout(15000) });
  const history = await client.message.list({ sessionID: session.id }, { signal: AbortSignal.timeout(10000) });
  const inbox = await client.session.inbox.list({ sessionID: session.id }, { signal: AbortSignal.timeout(10000) });
  assert(child.exitCode === null && child.signalCode === null, 'native process died');
  const foreignIndex = history.data.findIndex(message => message.id === foreign.id && message.type === 'user' && message.text === 'fixture-foreign-continuation');
  assert(foreignIndex > 0, 'foreign prompt not found before a terminal boundary in native history');
  const boundary = history.data[foreignIndex - 1];
  assert(boundary.type === 'idle' && boundary.outcome === 'failed' && boundary.error?.message === 'fixture foreign continuation denied', 'foreign prompt lacks the expected failed idle boundary');
  assert.equal(inbox.length, 0, 'native inbox not empty after foreign denial');
  await delay(500);
  report.foreignProbe = { promptID: foreign.id, boundary, inboxCount: inbox.length, before, after: arrivals.length, observedForeignContext: events.some((e: any) => e.kind === 'context' && JSON.stringify(e.messages).includes('fixture-foreign-continuation')) };
  assert.equal(arrivals.length, before, 'foreign hook did not block provider dispatch');
  assert((report.foreignProbe as { observedForeignContext: boolean }).observedForeignContext, 'foreign context hook was not observed');
  const malformed = await fetch(`${origin}/v1/chat/completions`, { method: 'POST', body: '{', signal: AbortSignal.timeout(5000) });
  assert.equal(malformed.status, 400, 'malformed handler probe was not rejected');
  assert.equal(arrivals.length, before + 1, 'malformed handler probe was not counted');
  assert.equal(arrivals.at(-1)?.valid, false, 'malformed handler probe marked valid');
  report.malformedProbe = { status: malformed.status, arrivalsBefore: before, arrivalsAfter: arrivals.length, valid: arrivals.at(-1)?.valid };
  report.contextEvidence = 'owned input and subsequent matching assistant/call/result observed in context hook';
  lifecycle.throwIfStopping();
  report.result = 'PASS';
} catch (error) {
  report.error = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  process.exitCode = 1;
} finally {
  try { await lifecycle.cleanup(); } catch { process.exitCode = 1; } finally { lifecycle.dispose(); }
}
