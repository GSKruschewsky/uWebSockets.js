// Run inside the tests folder against the freshly built binaries in ../dist.
// A refused handshake over TLS hands rejectedHandshake a readable req: the server answers the upgrade with
// "429 Too Many Requests" and a retry-after header, and a uWS.CliSSLApp reads req.getHeader('retry-after')
// and req.forEach. Before v1.0.20 the TLS client got the HTTP/3 request wrapper there and the first method
// call crashed the process (a segmentation fault, nothing JavaScript could catch). The same over plain TCP
// (uWS.CliApp) worked before and must keep working. The self-signed test certificate lives next to this file.
const uWS = require('../dist/uws.js');

const tlsPort = 9032, tcpPort = 9033;
let failed = false;
const fail = (msg) => { console.error('FAIL:', msg); failed = true; };

const refuse = {
  upgrade: (res) => { res.writeStatus('429 Too Many Requests').writeHeader('retry-after', '7').end('slow down'); },
  open: () => fail('the server upgraded a connection it should refuse'),
  message: () => {},
};

let pending = 2;
function client (name, app, url) {
  app.ws({
    open: (ws) => { fail(`${name}: opened`); ws.end(1000); },
    message: () => {},
    close: () => {},
    rejectedHandshake: (status, statusText, body, req, attempt) => {
      const retryAfter = req.getHeader('retry-after');
      const headers = [];
      req.forEach((k, v) => headers.push(`${k}: ${v}`));
      if (status !== '429') fail(`${name}: status ${status}, want 429`);
      if (retryAfter !== '7') fail(`${name}: retry-after ${JSON.stringify(retryAfter)}, want "7"`);
      if (!headers.includes('retry-after: 7')) fail(`${name}: forEach gave ${JSON.stringify(headers)}`);
      console.log(`${name}: rejected ${status} ${statusText}, retry-after ${retryAfter}, ${headers.length} headers`);
      if (--pending === 0) {
        console.log(failed ? 'FAILED' : 'OK');
        process.exit(failed ? 1 : 0);
      }
    },
    connectError: (code) => fail(`${name}: connectError ${code}`),
  }).connect(url);
}

uWS.SSLApp({ key_file_name: 'test-key.pem', cert_file_name: 'test-cert.pem' }).ws('/*', refuse).listen(tlsPort, (token) => {
  if (!token) { console.error('Failed to listen to port', tlsPort); process.exit(1); }
  uWS.App().ws('/*', refuse).listen(tcpPort, (token2) => {
    if (!token2) { console.error('Failed to listen to port', tcpPort); process.exit(1); }
    client('TCP', uWS.CliApp(), `ws://127.0.0.1:${tcpPort}/`);
    client('TLS', uWS.CliSSLApp(), `wss://127.0.0.1:${tlsPort}/`);
  });
});

setTimeout(() => { fail('timed out'); process.exit(1); }, 15000);
