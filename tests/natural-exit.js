// Run inside the tests folder against the freshly built binaries in ../dist.
// A process whose event loop runs empty ends by itself, with exit code 0, after a
// 'messageView' client received messages: the environment cleanup hook detaches the
// receive-buffer views, and it aborted there (exit code 134, "Cannot create a handle
// without a HandleScope") up to v1.0.18. Ending with process.exit() never did.
// Each case runs in its own process.
const { spawnSync } = require('child_process');

if (process.argv[2]) {
  const uWS = require('../dist/uws.js');
  const [ , , messageView, how ] = process.argv;
  let token, received = 0;
  uWS.App().ws('/*', { open: (ws) => { ws.send('first'); ws.send('second'); } }).listen('127.0.0.1', 0, (t) => {
    token = t;
    const client = uWS.CliApp();
    client.ws({ messageView: messageView === 'view',
      message: (ws, m) => {
        if (ArrayBuffer.isView(m) !== (messageView === 'view')) process.exit(3);
        if (++received === 2) setImmediate(() => { ws.end(); uWS.us_listen_socket_close(token); });
      },
      close: () => { if (how === 'exit') process.exit(0); },
    });
    client.connect(`ws://127.0.0.1:${uWS.us_socket_local_port(t)}/`);
  });
  process.on('exit', () => { if (received !== 2) process.exitCode = 4; });
} else {
  let failed = false;
  for (const args of [ [ 'view', 'natural' ], [ 'view', 'exit' ], [ 'arraybuffer', 'natural' ] ]) {
    const r = spawnSync(process.execPath, [ __filename, ...args ], { timeout: 20000, encoding: 'utf8' });
    const ok = r.status === 0;
    if (!ok) failed = true;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${args.join(' ')}: exit code ${r.status}${r.signal ? ` (${r.signal})` : ''}${ok ? '' : `\n${r.stderr.slice(0, 600)}`}`);
  }
  console.log(failed ? 'natural-exit: FAILED' : 'natural-exit: OK');
  process.exit(failed ? 1 : 0);
}
