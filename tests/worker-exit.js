// Run inside the tests folder against the freshly built binaries in ../dist.
// A worker thread that uses uWS can end in any way without taking the process down: by itself,
// with process.exit() inside a handler, or with worker.terminate(), the last two with sockets
// still listening, open, connecting and resolving. Up to v1.0.18 those ended the process with
// exit code 134 ("uv_loop_close() while having open handles") or 139: the environment cleanup
// hook freed the apps but left their sockets on the worker's loop. Ending by itself aborted
// there as well after a 'messageView' client received data (see natural-exit.js).
// Each case runs in its own process, which must outlive its worker and exit with code 0.
const { Worker, isMainThread, workerData, parentPort } = require('worker_threads');
const { spawnSync } = require('child_process');
const path = require('path');

const MESSAGES = 50;

if (!isMainThread) {
  const uWS = require('../dist/uws.js');
  const { kind, how } = workerData;
  const tls = kind === 'tls';
  const scheme = tls ? 'wss' : 'ws';
  let token, received = 0;
  const server = tls
    ? uWS.SSLApp({ key_file_name: path.join(__dirname, 'test-key.pem'), cert_file_name: path.join(__dirname, 'test-cert.pem') })
    : uWS.App();
  server.ws('/*', { open: (ws) => { for (let i = 0; i < MESSAGES; i++) ws.send(`message ${i}`); } }).listen('127.0.0.1', 0, (t) => {
    token = t;
    const client = tls ? uWS.CliSSLApp() : uWS.CliApp();
    client.ws({ messageView: kind !== 'arraybuffer',
      message: (ws) => {
        received++;
        if (received === 1 && how === 'message') process.exit(0);
        if (received < MESSAGES) return;
        if (how === 'terminate') parentPort.postMessage('terminate');
        else ws.end();
      },
      close: () => {
        if (how === 'close') process.exit(0);
        uWS.us_listen_socket_close(token);
      },
      connectError: () => {},
    });
    client.connect(`${scheme}://127.0.0.1:${uWS.us_socket_local_port(t)}/`);
    if (how !== 'natural') {
      client.connect(`${scheme}://192.0.2.1:81/`); // stays connecting (TEST-NET-1)
      client.connect(`${scheme}://name.invalid/`); // stays resolving for a while
    }
  });
  // Tells the main thread that the messages did arrive: without them the case proves nothing
  process.on('exit', () => { if (!received) process.exitCode = 5; });
} else if (process.argv[2]) {
  const [ , , kind, how ] = process.argv;
  const worker = new Worker(__filename, { workerData: { kind, how } });
  worker.on('error', (e) => { console.error(e); process.exit(3); });
  worker.on('message', () => worker.terminate());
  // The abort came right after 'exit', so the test is to still be here a moment later
  worker.on('exit', (code) => setTimeout(() => process.exit(code === (how === 'terminate' ? 1 : 0) ? 0 : 4), 100));
} else {
  let failed = false;
  for (const kind of [ 'view', 'arraybuffer', 'tls' ]) for (const how of [ 'natural', 'message', 'close', 'terminate' ]) {
    const r = spawnSync(process.execPath, [ __filename, kind, how ], { timeout: 20000, encoding: 'utf8' });
    const ok = r.status === 0;
    if (!ok) failed = true;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${kind} ${how}: exit code ${r.status}${r.signal ? ` (${r.signal})` : ''}${ok ? '' : `\n${r.stderr.trim().slice(0, 600)}`}`);
  }
  console.log(failed ? 'worker-exit: FAILED' : 'worker-exit: OK');
  process.exit(failed ? 1 : 0);
}
