// Run inside the tests folder against the freshly built binaries in ../dist.
// The client's ipFamily option and the family a localAddress implies, against one port listening on
// 127.0.0.1 and on ::1 (the server's open handler records the client's address family):
//   - ipFamily 4, and localAddress '127.0.0.1', reach ws://localhost over IPv4; ipFamily 6, and
//     localAddress '::1', over IPv6 (before v1.0.20 a local address of the other family than the
//     name's first address failed in bind);
//   - ipFamily 6 to a numeric IPv4 host, or with an IPv4 localAddress, fails with EAFNOSUPPORT;
//   - ipFamily other than 0, 4 or 6 (or not a number) throws a TypeError from ws().
// The IPv6 cases are skipped where the host has no IPv6 loopback or 'localhost' does not resolve to ::1 first for
// IPv6 (some containers answer an IPv6 lookup of it with the IPv4-mapped ::ffff:127.0.0.1, which reaches the
// IPv4 listener).
const uWS = require('../dist/uws.js');
const os = require('os');
const dns = require('dns');
const net = require('net');

const port = 9031;
let failed = false;
const fail = (msg) => { console.error('FAIL:', msg); failed = true; };
const EAFNOSUPPORT = os.constants.errno.EAFNOSUPPORT;

for (const bad of [5, '4', 4.5, -4, null]) {
  try {
    uWS.CliApp().ws({ ipFamily: bad, open: () => {} });
    fail(`ipFamily ${JSON.stringify(bad)} did not throw`);
  } catch (e) {
    if (!(e instanceof TypeError)) fail(`ipFamily ${JSON.stringify(bad)} threw ${e} (want a TypeError)`);
  }
}
for (const good of [0, 4, 6, undefined]) {
  try { uWS.CliApp().ws({ ipFamily: good, open: () => {} }); } catch (e) { fail(`ipFamily ${good} threw ${e}`); }
}

// The address family the server saw for each client, in arrival order of the opens
const seen = [];
const app = uWS.App().ws('/*', {
  open: (ws) => {
    const text = Buffer.from(ws.getRemoteAddressAsText()).toString();
    seen.push({ family: text.includes(':') ? 6 : 4, text });
  },
  message: () => {},
});

const steps = [];
function step (name, url, opts, want) {
  steps.push({ name, url, opts, want });
}

function run () {
  let i = 0;
  const next = () => {
    if (i === steps.length) {
      console.log(failed ? 'FAILED' : `OK (${steps.length} attempts)`);
      process.exit(failed ? 1 : 0);
    }
    const st = steps[i++];
    let done = false;
    const before = seen.length;
    const finish = (got, detail = '') => {
      if (done) return fail(`${st.name}: second outcome ${got}`);
      done = true;
      if (got !== st.want) fail(`${st.name}: ${got}${detail} (want ${st.want})`);
      else console.log(`${st.name}: ${got}${detail}`);
      setImmediate(next);
    };
    const client = uWS.CliApp().ws({
      ...st.opts,
      // The server's open runs in the same loop turn as the client's or the one before it
      open: (ws) => { setTimeout(() => { const s = seen[seen.length - 1]; finish(seen.length > before ? `open IPv${s.family}` : 'open, server saw nothing', seen.length > before ? ` (server saw ${s.text})` : ''); ws.end(1000); }, 20); },
      message: () => {},
      close: () => {},
      rejectedHandshake: (status) => finish(`rejectedHandshake ${status}`),
      connectError: (code) => finish(code === EAFNOSUPPORT ? 'EAFNOSUPPORT' : `connectError ${code}`),
    });
    client.connect(st.url);
  };
  next();
}

app.listen('127.0.0.1', port, (token) => {
  if (!token) { console.error('Failed to listen on 127.0.0.1 port', port); process.exit(1); }
  step('ipFamily 4 to localhost', `ws://localhost:${port}/`, { ipFamily: 4 }, 'open IPv4');
  step('localAddress 127.0.0.1 to localhost', `ws://localhost:${port}/`, { localAddress: '127.0.0.1' }, 'open IPv4');
  step('ipFamily 6 to 127.0.0.1', `ws://127.0.0.1:${port}/`, { ipFamily: 6 }, 'EAFNOSUPPORT');
  step('ipFamily 6 with localAddress 127.0.0.1', `ws://localhost:${port}/`, { ipFamily: 6, localAddress: '127.0.0.1' }, 'EAFNOSUPPORT');
  // The library looks the name up for IPv6 like this lookup does, and dials the first answer
  dns.lookup('localhost', { family: 6, all: true }, (err, addrs) => {
    if (err) { console.log('localhost has no IPv6 address here: IPv6 cases skipped'); return run(); }
    console.log(`localhost for IPv6: ${addrs.map(a => a.address).join(', ')}`);
    if (addrs[0].address !== '::1') { console.log('IPv6 cases skipped'); return run(); }
    app.listen('::1', port, (token6) => {
      if (!token6) { console.log('no IPv6 loopback here: IPv6 cases skipped'); return run(); }
      // Node's own IPv6 connection to the same name, for comparison
      const s = net.connect({ host: 'localhost', port, family: 6 }, () => { console.log(`node net family 6 to localhost: from ${s.localAddress} to ${s.remoteAddress}`); s.destroy(); });
      s.on('error', (e) => console.log(`node net family 6 to localhost: ${e.code}`));
      step('ipFamily 6 to localhost', `ws://localhost:${port}/`, { ipFamily: 6 }, 'open IPv6');
      step('localAddress ::1 to localhost', `ws://localhost:${port}/`, { localAddress: '::1' }, 'open IPv6');
      run();
    });
  });
});

setTimeout(() => { fail('timed out'); process.exit(1); }, 20000);
