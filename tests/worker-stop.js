// Run inside the tests folder against the freshly built binaries in ../dist.
// What a worker thread's handlers do when the thread stops (process.exit(), an uncaught exception):
// - http: a request handler that is cut short has neither responded nor attached an abort handler. uWS took that
//   for misuse and aborted the whole process (exit code 134, "Returning from a request handler without responding").
// - after: no handler may run any more, whoever called process.exit(). v1.0.13 to v1.0.18 kept calling them for
//   the rest of the loop turn, and after a timer called it for the whole next one.
// - alive: a worker that catches its exceptions ('uncaughtException') is not stopping: it must get every message.
// Each case runs in its own process, which must outlive its worker and exit with code 0.
const { Worker, isMainThread, workerData, parentPort } = require('worker_threads');
const { spawnSync } = require('child_process');
const net = require('net');

const CASES = {
  http: [ 'exit', 'throw', 'caught', 'write', 'cork', 'upgrade', 'post' ],
  after: [ 'client', 'server', 'client-timer', 'server-timer', 'client-caught', 'server-caught' ],
  alive: [ 'throws' ],
};
const MESSAGES = 5000;
const REQUESTS = {
  post: 'POST / HTTP/1.1\r\nHost: a\r\nContent-Length: 3\r\n\r\nabc',
  upgrade: 'GET / HTTP/1.1\r\nHost: a\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
};

if (!isMainThread) {
  const uWS = require('../dist/uws.js');
  const { kind, how, counts } = workerData; // counts: [ handler calls, handler calls after process.exit() ]
  const listen = (app, then) => app.listen('127.0.0.1', 0, (token) => then(uWS.us_socket_local_port(token)));
  let exited = false;
  const exit = () => { exited = true; process.exit(0); };
  // A common way to end after an exception: the thread stops a moment after the handler returned
  const throwThenExit = () => { process.on('uncaughtException', () => process.nextTick(exit)); throw new Error('caught'); };

  if (kind === 'http') {
    const handler = (res) => {
      counts[0]++;
      if (how === 'throw') throw new Error('thrown in a handler');
      if (how === 'caught') throwThenExit();
      if (how === 'write') res.write('partial');
      if (how === 'cork') res.cork(exit);
      exit();
    };
    const app = uWS.App();
    if (how === 'upgrade') app.ws('/*', { upgrade: handler, message: () => {} });
    else app.any('/*', handler);
    listen(app, (port) => parentPort.postMessage(port));
  } else if (kind === 'after') {
    const [ side, when ] = how.split('-');
    // Six connections that keep both sides busy, so that messages are waiting when the thread stops
    const burst = (ws) => { for (let i = 0; i < 40; i++) ws.send(`message ${i}`); };
    const received = (ws, from) => {
      if (from === side) {
        if (exited) { counts[1]++; return; }
        if (++counts[0] === 400) {
          if (when === 'timer') setTimeout(exit, 1);
          else if (when === 'caught') throwThenExit();
          else exit();
        }
      }
      ws.received = (ws.received || 0) + 1;
      if (ws.received % 40 === 0) burst(ws);
    };
    listen(uWS.App().ws('/*', { maxBackpressure: 1 << 24, open: burst, message: (ws) => received(ws, 'server') }), (port) => {
      for (let i = 0; i < 6; i++) {
        const client = uWS.CliApp();
        client.ws({ open: () => {}, message: (ws) => received(ws, 'client'), close: () => {} });
        client.connect(`ws://127.0.0.1:${port}/`);
      }
    });
  } else {
    let caught = 0;
    process.on('uncaughtException', () => caught++);
    listen(uWS.App().ws('/*', { maxBackpressure: 1 << 24, open: (ws) => { for (let i = 0; i < MESSAGES; i++) ws.send(String(i)); } }), (port) => {
      const client = uWS.CliApp();
      client.ws({ open: () => {}, close: () => {}, message: (ws, message) => {
        if (Number(Buffer.from(message).toString()) === counts[0]) counts[0]++; // in order, none missing
        if (counts[0] === 1000) process.emit('exit'); // some libraries do this without stopping anything
        if (counts[0] === MESSAGES) setImmediate(() => process.exit(caught === MESSAGES / 10 ? 0 : 6));
        if (counts[0] % 10 === 0) throw new Error('caught');
      } });
      client.connect(`ws://127.0.0.1:${port}/`);
    });
  }
} else if (process.argv[2]) {
  const [ , , kind, how ] = process.argv;
  const counts = new Int32Array(new SharedArrayBuffer(8));
  const worker = new Worker(__filename, { workerData: { kind, how, counts } });
  let error;
  worker.on('error', (e) => { error = e; });
  worker.on('message', (port) => net.connect(port, '127.0.0.1').on('error', () => {}).write(REQUESTS[how] || 'GET / HTTP/1.1\r\nHost: a\r\n\r\n'));
  worker.on('exit', (code) => setTimeout(() => {
    const thrown = how === 'throw';
    const problems = [];
    if (code !== (thrown ? 1 : 0)) problems.push(`worker exit code ${code}`);
    if (thrown ? error?.message !== 'thrown in a handler' : error) problems.push(`worker error: ${error}`);
    if (counts[0] < { http: 1, after: 400, alive: MESSAGES }[kind]) problems.push(`only ${counts[0]} handler calls`);
    if (counts[1]) problems.push(`${counts[1]} handler calls after process.exit()`);
    if (problems.length) console.error(problems.join(', '));
    process.exit(problems.length ? 4 : 0);
  }, 100));
} else {
  let failed = false;
  for (const kind in CASES) for (const how of CASES[kind]) {
    const r = spawnSync(process.execPath, [ __filename, kind, how ], { timeout: 20000, encoding: 'utf8' });
    const ok = r.status === 0;
    if (!ok) failed = true;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${kind} ${how}: exit code ${r.status}${r.signal ? ` (${r.signal})` : ''}${ok ? '' : `\n${r.stderr.trim().slice(0, 600)}`}`);
  }
  console.log(failed ? 'worker-stop: FAILED' : 'worker-stop: OK');
  process.exit(failed ? 1 : 0);
}
