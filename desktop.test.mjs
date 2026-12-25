import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import { createProxy } from './server.mjs';
import { findExecutable, providerConfiguration } from './manage.mjs';

const execute = promisify(execFile);

test('Windows upload settings and restart-only preflight reject unsafe changes before touching the task',
  { skip: process.platform !== 'win32' }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'proxy restart '));
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    await execute(await findExecutable('pwsh.exe'), ['-NoProfile', '-NonInteractive', '-Command', `
      $ErrorActionPreference = 'Stop'
      $env:LOCALAPPDATA = $env:PROXY_TEST_ROOT
      $env:USERPROFILE = $env:PROXY_TEST_ROOT
      . .\\windows-task.ps1
      $data = (New-Item -Type Directory (Join-Path $env:LOCALAPPDATA 'CopilotProxy')).FullName
      $path = Join-Path $data 'upload.json'
      if ((Read-ProxyUploadSettings $data).Count) { throw 'Overrode the environment without settings' }
      $valid = '{"COPILOT_PROXY_UPSTREAM_GZIP":"1","COPILOT_PROXY_HISTORY_PREVIEWS":"0"}'
      $valid | Set-Content -LiteralPath $path
      $settings = Read-ProxyUploadSettings $data
      if ($settings.COPILOT_PROXY_UPSTREAM_GZIP -ne '1' -or $settings.COPILOT_PROXY_HISTORY_PREVIEWS -ne '0') {
          throw 'Unexpected settings'
      }
      $calls = [Collections.Generic.List[string]]::new()
      $action = @{ WorkingDirectory = $PWD.Path; Execute = $proxyTaskLauncher
          Arguments = $proxyTaskArguments + ' "' + (Join-Path $PSHOME 'pwsh.exe') + '"' }
      function Get-ScheduledTask {
          @{ Actions = @($action); State = 'Running'; TaskPath = '\\'; Principal = @{ UserId = $env:USERNAME } }
      }
      function Get-CimInstance {
          @{ ExecutablePath = (Get-Command node.exe).Source; CommandLine = 'node "' + (Join-Path $PWD 'server.mjs') + '"' }
      }
      function Get-NetTCPConnection {
          [pscustomobject]@{ State = 'Listen'; LocalAddress = '127.0.0.1'; OwningProcess = $owner }
          if ($busy) { [pscustomobject]@{ State = 'Established' } }
      }
      function Stop-ScheduledTask { $calls.Add('stop') }
      function Start-ScheduledTask { $calls.Add('start') }
      function Register-ScheduledTask { throw 'Must not reinstall' }
      function Expect-Rejection($expected) {
          try { & .\\install.ps1 -RestartOnly } catch {
              if ($_.Exception.Message -notlike $expected) { throw }
              return
          }
          throw 'Expected rejection'
      }
      @{ sourceDir = $PWD.Path; port = 39117 } | ConvertTo-Json | Set-Content (Join-Path $data 'installation.json')
      '123' | Set-Content (Join-Path $data 'worker.pid')
      $owner = 123
      foreach ($bad in @('{', '{}', $valid.Replace('"1"', '1'), $valid.Replace('"0"', '"yes"'),
          $valid.Replace('{', '{"NODE_OPTIONS":"1",'), $valid.Replace('{', '{"COPILOT_PROXY_UPSTREAM_GZIP":"0",'))) {
          $bad | Set-Content -LiteralPath $path
          Expect-Rejection 'Invalid upload.json*'
      }
      $valid | Set-Content -LiteralPath $path
      $busy = $true
      Expect-Rejection 'Proxy connections*'
      $busy = $false
      $owner = 456
      Expect-Rejection 'The managed worker*'
      $owner = 123
      & .\\install.ps1 -Desktop -RestartOnly
      if (($calls -join ',') -ne 'stop,start' -or (Test-Path (Join-Path $env:USERPROFILE '.codex'))) {
          throw 'Expected only one managed task restart'
      }
    `], { env: { ...process.env, PROXY_TEST_ROOT: root }, windowsHide: true, timeout: 15_000 });
  });

test('image preflight can recognize another managed checkout without giving this checkout ownership',
  { skip: process.platform !== 'win32' }, async () => {
    await execute(await findExecutable('pwsh.exe'), ['-NoProfile', '-NonInteractive', '-Command', `
      $ErrorActionPreference = 'Stop'
      . .\\windows-task.ps1
      $other = Join-Path $PWD 'other checkout'
      $action = @{ WorkingDirectory = $other; Execute = $proxyTaskLauncher
        Arguments = (Get-ProxyTaskArguments $other) + ' "' + (Join-Path $PSHOME 'pwsh.exe') + '"' }
      $task = @{ Actions = @($action) }
      if (Test-ProxyTaskOwnership $task) { throw 'Accepted another checkout' }
      if (-not (Test-ProxyTaskOwnership $task $other)) { throw 'Did not recognize the recorded owner' }
      $action.Arguments = $action.Arguments.Replace('run-hidden.js', 'other-run-hidden.js')
      if (Test-ProxyTaskOwnership $task $other) { throw 'Accepted a different task launcher' }
    `], { windowsHide: true, timeout: 15_000 });
  });

test('Windows task launcher runs the supervisor without a visible console and preserves its exit status',
  { skip: process.platform !== 'win32' }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'copilot-proxy hidden task '));
    try {
      await writeFile(join(root, 'run.ps1'), [
        'param([switch]$StopWithLauncher)',
        "$ErrorActionPreference = 'Stop'",
        "Add-Type -Name Console -Namespace Probe -MemberDefinition @'",
        '[DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();',
        '[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);',
        "'@",
        'if (-not $StopWithLauncher) { exit 92 }',
        'if ([Probe.Console]::IsWindowVisible([Probe.Console]::GetConsoleWindow())) { exit 91 }',
        'exit 23',
      ].join('\r\n'));
      const wscript = join(process.env.SystemRoot, 'System32', 'wscript.exe');
      const powershell = await findExecutable('pwsh.exe');
      await assert.rejects(execute(wscript, ['//B', '//NoLogo', '//E:JScript', resolve('run-hidden.js'), powershell],
        { cwd: root, timeout: 15_000 }), error => {
        assert.equal(error.code, 23);
        return true;
      });
    } finally { await rm(root, { recursive: true, maxRetries: 5, retryDelay: 100 }); }
  });

test('installed Codex recovers transient failures and recognizes oversized context',
  { skip: process.platform !== 'win32' }, async t => {
    const powershell = await findExecutable('pwsh.exe');
    const { stdout } = await execute(powershell, ['-NoProfile', '-NonInteractive', '-Command',
      "$app = Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1; " +
      "if ($app) { Join-Path $app.InstallLocation 'app\\resources\\codex.exe' }"],
    { windowsHide: true, timeout: 15_000 });
    const cli = stdout.trim();
    if (!cli) { t.skip('Codex desktop is not installed'); return; }
    const root = await mkdtemp(join(tmpdir(), 'copilot-proxy-codex-stream-test-'));
    const localToken = 'synthetic-proxy-protocol-test-key-only';
    let upstreamBodies;
    let responseIndex;
    let calls = 0;
    const server = createProxy({
      localToken, getProviderToken: async () => 'synthetic-provider-key',
      connectionRetryDelaysMs: [1, 2, 4, 8, 16],
      fetchImpl: async (url, init) => {
        if (url.endsWith('/models')) return Response.json({ data: [{ id: 'gpt-6.1-sol' }] });
        const request = JSON.parse(init.body);
        assert.equal(request.store, false);
        calls++;
        const upstreamBody = upstreamBodies[Math.min(responseIndex++, upstreamBodies.length - 1)];
        if (upstreamBody instanceof Response) return upstreamBody;
        if (upstreamBody?.errorCode) throw new TypeError('PRIVATE_TRANSPORT_DETAIL', {
          cause: Object.assign(new Error('PRIVATE_ADDRESS'), { code: upstreamBody.errorCode }),
        });
        return new Response(upstreamBody, { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const keyPath = join(root, 'synthetic-local-key');
      const configPath = join(root, 'synthetic-installation.json');
      await writeFile(keyPath, localToken);
      await writeFile(configPath, JSON.stringify({ port: server.address().port, localTokenPath: keyPath }));
      await writeFile(join(root, 'portable-stream-test.config.toml'), providerConfiguration({
        port: server.address().port, configPath,
      }));
      const event = data => `data: ${JSON.stringify(data)}\n\n`;
      const earlyEof = event({ type: 'response.created', response: { id: 'resp_discarded' } }) +
        event({ type: 'response.output_item.added', item: { id: 'reasoning_discarded', type: 'reasoning' } });
      const item = { id: 'msg_recovered', type: 'message', role: 'assistant',
        content: [{ type: 'output_text', text: 'RECOVERED', annotations: [] }] };
      const recovered = event({ type: 'response.created', response: { id: 'resp_recovered' } }) +
        event({ type: 'response.output_item.added', item: { ...item, content: [] }, output_index: 0 }) +
        event({ type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: 'RECOVERED' }) +
        event({ type: 'response.output_item.done', item, output_index: 0 }) +
        event({ type: 'response.completed', response: { id: 'resp_recovered' } });
      for (const { bodies, code, expectedCalls, contextOverflow } of [
        { bodies: [...Array.from({ length: 4 }, () => ({ errorCode: 'UND_ERR_CONNECT_TIMEOUT' })), recovered],
          expectedCalls: 5 },
        { bodies: [{ errorCode: 'UND_ERR_CONNECT_TIMEOUT' }], code: 'UND_ERR_CONNECT_TIMEOUT', expectedCalls: 6 },
        { bodies: [new Response('PRIVATE_PROVIDER_DETAIL', { status: 408 }), recovered], expectedCalls: 2 },
        { bodies: [new Response('PRIVATE_PROVIDER_DETAIL', { status: 413 })],
          code: 'context window', expectedCalls: 1, contextOverflow: true },
        { bodies: [earlyEof, recovered], expectedCalls: 2 },
        { bodies: [earlyEof], code: 'upstream_stream_incomplete', expectedCalls: 3 },
        { bodies: ['event: error\ndata: {"type":"error","code":"request_timeout","message":"PRIVATE_PROVIDER_DETAIL"}\n\n'],
          code: 'upstream_reported_error', expectedCalls: 1 },
      ]) {
        upstreamBodies = bodies;
        responseIndex = 0;
        const previousCalls = calls;
        const args = ['exec', '--skip-git-repo-check', '--ephemeral', '--json', '--profile', 'portable-stream-test',
          'Synthetic stream protocol test. Do not execute tools.'];
        const run = execute(cli, args, {
          cwd: root, windowsHide: true, timeout: 30_000,
          env: { ...process.env, CODEX_HOME: root },
        });
        run.child.stdin.end();
        if (code) {
          await assert.rejects(run, error => {
            const output = error.stdout + error.stderr;
            assert.equal(error.code, 1, output);
            assert.ok(output.includes(code), output);
            if (!contextOverflow) assert.match(output, /request id: [a-f0-9-]{36}/i);
            else assert.doesNotMatch(output, /unexpected status 413/i);
            assert.equal(output.includes('stream closed before response.completed'), false);
            assert.equal(output.includes('PRIVATE_'), false);
            return true;
          });
        } else {
          const { stdout } = await run;
          const events = stdout.trim().split('\n').map(line => JSON.parse(line));
          assert.ok(events.some(e => e.type === 'turn.completed'), stdout);
          assert.ok(events.some(e => e.type === 'item.completed' &&
            e.item.type === 'agent_message' && e.item.text === 'RECOVERED'), stdout);
          assert.equal(events.some(e => e.type === 'error' || e.type === 'turn.failed'), false);
          assert.equal(stdout.includes('resp_discarded'), false);
        }
        assert.equal(calls, previousCalls + expectedCalls);
      }
    } finally {
      server.closeAllConnections();
      await new Promise(resolveClose => server.close(resolveClose));
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

test('installed Codex stays connected across long silent reasoning pauses via proxy SSE keepalive events',
  { skip: process.platform !== 'win32' }, async t => {
    const powershell = await findExecutable('pwsh.exe');
    const { stdout } = await execute(powershell, ['-NoProfile', '-NonInteractive', '-Command',
      "$app = Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1; " +
      "if ($app) { Join-Path $app.InstallLocation 'app\\resources\\codex.exe' }"],
    { windowsHide: true, timeout: 15_000 });
    const cli = stdout.trim();
    if (!cli) { t.skip('Codex desktop is not installed'); return; }
    const root = await mkdtemp(join(tmpdir(), 'copilot-proxy-codex-keepalive-test-'));
    const localToken = 'synthetic-proxy-keepalive-test-key-only';
    const encoder = new TextEncoder();
    const sse = data => encoder.encode(`event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`);
    const server = createProxy({
      localToken, getProviderToken: async () => 'synthetic-provider-key',
      heartbeatMs: 250,
      fetchImpl: async url => {
        if (url.endsWith('/models')) return Response.json({ data: [{ id: 'gpt-6.1-sol' }] });
        const base = { id: 'resp_idle', object: 'response', status: 'in_progress', model: 'gpt-6.1-sol', output: [] };
        const msg = { id: 'msg_idle', type: 'message', status: 'completed', role: 'assistant',
          content: [{ type: 'output_text', text: 'STILL_CONNECTED', annotations: [] }] };
        let timer1;
        let timer2;
        return new Response(new ReadableStream({
          start(c) {
            // Pause longer than Codex's stream_idle_timeout_ms before first committed output,
            // then pause again mid-reasoning before emitting the final answer.
            timer1 = setTimeout(() => {
              c.enqueue(sse({ type: 'response.created', response: base }));
              c.enqueue(sse({ type: 'response.in_progress', response: base }));
              c.enqueue(sse({ type: 'response.output_item.added', output_index: 0, item: { id: 'rs_idle', type: 'reasoning', summary: [] } }));
              c.enqueue(sse({ type: 'response.reasoning_summary_part.added', item_id: 'rs_idle', output_index: 0, summary_index: 0, part: { type: 'summary_text', text: '' } }));
              c.enqueue(sse({ type: 'response.reasoning_summary_text.delta', item_id: 'rs_idle', output_index: 0, summary_index: 0, delta: 'Thinking...' }));
              timer2 = setTimeout(() => {
                c.enqueue(sse({ type: 'response.reasoning_summary_text.done', item_id: 'rs_idle', output_index: 0, summary_index: 0, text: 'Thinking...' }));
                c.enqueue(sse({ type: 'response.reasoning_summary_part.done', item_id: 'rs_idle', output_index: 0, summary_index: 0, part: { type: 'summary_text', text: 'Thinking...' } }));
                c.enqueue(sse({ type: 'response.output_item.done', output_index: 0, item: { id: 'rs_idle', type: 'reasoning', summary: [{ type: 'summary_text', text: 'Thinking...' }] } }));
                c.enqueue(sse({ type: 'response.output_item.added', output_index: 1, item: { ...msg, status: 'in_progress', content: [] } }));
                c.enqueue(sse({ type: 'response.output_text.delta', item_id: 'msg_idle', output_index: 1, content_index: 0, delta: 'STILL_CONNECTED' }));
                c.enqueue(sse({ type: 'response.output_item.done', output_index: 1, item: msg }));
                c.enqueue(sse({ type: 'response.completed', response: { ...base, status: 'completed', output: [msg] } }));
                c.close();
              }, 1600);
            }, 1600);
          },
          cancel() {
            clearTimeout(timer1);
            clearTimeout(timer2);
          },
        }), { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const keyPath = join(root, 'synthetic-local-key');
      const configPath = join(root, 'synthetic-installation.json');
      await writeFile(keyPath, localToken);
      await writeFile(configPath, JSON.stringify({ port: server.address().port, localTokenPath: keyPath }));
      const profile = providerConfiguration({ port: server.address().port, configPath })
        .replace('stream_max_retries = 0\n', 'stream_max_retries = 0\nstream_idle_timeout_ms = 1100\n');
      await writeFile(join(root, 'keepalive-test.config.toml'), profile);
      const args = ['exec', '--skip-git-repo-check', '--ephemeral', '--json', '--profile', 'keepalive-test',
        'Synthetic SSE keepalive test. Do not execute tools.'];
      const run = execute(cli, args, {
        cwd: root, windowsHide: true, timeout: 30_000,
        env: { ...process.env, CODEX_HOME: root },
      });
      run.child.stdin.end();
      const { stdout } = await run;
      const events = stdout.trim().split('\n').map(line => JSON.parse(line));
      assert.ok(events.some(e => e.type === 'turn.completed'), stdout);
      assert.ok(events.some(e => e.type === 'item.completed' &&
        e.item.type === 'agent_message' && e.item.text === 'STILL_CONNECTED'), stdout);
      assert.equal(events.some(e => e.type === 'error' || e.type === 'turn.failed'), false, stdout);
    } finally {
      server.closeAllConnections();
      await new Promise(resolveClose => server.close(resolveClose));
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

test('desktop integration backs up config, is idempotent, and restores only owned top-level settings',
  { skip: process.platform !== 'win32' }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'copilot-proxy-desktop-test-'));
    try {
      const home = join(root, 'user');
      const local = join(root, 'local');
      const codex = join(home, '.codex');
      const data = join(local, 'CopilotProxy');
      await mkdir(codex, { recursive: true });
      await mkdir(data, { recursive: true });
      const original = 'model = "test-model"\r\nmodel_provider = "previous" # keep comment\r\n' +
        'web_search = "live"\r\n\r\n[unrelated]\r\nmodel_provider = "nested-untouched"\r\nvalue = 123\r\n';
      const config = join(codex, 'config.toml');
      await writeFile(config, original);
      const profile = '[model_providers.copilot-local]\nname = "Synthetic"\nbase_url = "http://127.0.0.1:39117/v1"\n';
      await writeFile(join(codex, 'copilot-local.config.toml'), profile);
      const powershell = await findExecutable('pwsh.exe');
      const run = async (...args) => {
        await execute(powershell,
          ['-NoProfile', '-NonInteractive', '-File', resolve('configure-desktop.ps1'), ...args],
          { env: { ...process.env, USERPROFILE: home, LOCALAPPDATA: local }, timeout: 15000, windowsHide: true });
      };
      await run();
      const enabled = await readFile(config, 'utf8');
      assert.match(enabled, /^model_provider = "copilot-local"\r?$/m);
      assert.match(enabled, /^web_search = "disabled"\r?$/m);
      assert.ok(enabled.includes('[unrelated]\r\nmodel_provider = "nested-untouched"\r\nvalue = 123'));
      const backup = (await readdir(data)).find(name => name.startsWith('codex-config-backup-'));
      assert.equal(await readFile(join(data, backup), 'utf8'), original);
      await writeFile(join(codex, 'copilot-local.config.toml'), profile.replaceAll('\n', '\r\n'));
      await run();
      assert.equal(await readFile(config, 'utf8'), enabled);
      await run('-Remove');
      assert.equal((await readFile(config, 'utf8')).trimEnd(), original.trimEnd());
      await run();
      await writeFile(config, (await readFile(config, 'utf8')).replace('model_provider = "copilot-local"', 'model_provider = "user-changed"'));
      await run('-Remove');
      const removed = await readFile(config, 'utf8');
      assert.match(removed, /^model_provider = "user-changed"\r?$/m);
      assert.match(removed, /^web_search = "live"\r?$/m);
      assert.equal(removed.includes('[model_providers.copilot-local]'), false);
    } finally { await rm(root, { recursive: true, maxRetries: 5, retryDelay: 100 }); }
  });
