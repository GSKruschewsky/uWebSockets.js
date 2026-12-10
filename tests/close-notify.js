// Run inside the tests folder against the freshly built binaries in ../dist.
// A TLS peer's last data and its close_notify usually arrive in one read. uSockets used to close the
// socket on the close_notify and drop the plaintext it had already decrypted in that read, so the
// client lost the server's last message and its close frame, and saw 1006 instead of the close code.
// Two servers end a connection that way, and each time the client must get the last message, then
// the close code and reason the server sent:
//  1. a Node.js tls server writes a text frame and a close frame, then ends the TLS socket, all in one tick;
//  2. a uWS SSLApp server sends a message and calls end(1000, 'bye') from open, so the 101 response,
//     both frames and the close_notify leave in one burst.
// The self-signed test certificate lives next to this file.
const uWS = require('../dist/uws.js');
const tls = require('tls');
const fs = require('fs');
const crypto = require('crypto');

const nodePort = 9018;
const uwsPort = 9019;
let failed = false;
const fail = (msg) => { console.error('FAIL:', msg); failed = true; };

// Unmasked server frame with a payload under 126 bytes
const frame = (opcode, payload) => Buffer.concat([Buffer.from([0x80 | opcode, payload.length]), payload]);
const closePayload = (code, reason) => {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(code);
  return Buffer.concat([b, Buffer.from(reason)]);
};

const nodeServer = tls.createServer({ key: fs.readFileSync('test-key.pem'), cert: fs.readFileSync('test-cert.pem') }, (socket) => {
  let buffered = Buffer.alloc(0);
  let upgraded = false;
  socket.on('error', () => {});
  socket.on('data', (data) => {
    if (upgraded) {
      // The client's first message: answer with the last message and the close frame, then the
      // TLS shutdown, without waiting for the client's close frame
      socket.write(Buffer.concat([
        frame(0x1, Buffer.from('last words from node')),
        frame(0x8, closePayload(1000, 'node says bye')),
      ]));
      socket.end();
      return;
    }
    buffered = Buffer.concat([buffered, data]);
    const head = buffered.toString('latin1');
    if (!head.includes('\r\n\r\n')) return;
    const key = /sec-websocket-key:\s*(\S+)/i.exec(head);
    if (!key) { fail('the client sent no Sec-WebSocket-Key'); socket.destroy(); return; }
    const accept = crypto.createHash('sha1').update(key[1] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    upgraded = true;
  });
});

const uwsServer = uWS.SSLApp({ key_file_name: 'test-key.pem', cert_file_name: 'test-cert.pem' }).ws('/*', {
  open: (ws) => {
    ws.send('last words from uws');
    ws.end(1000, 'uws says bye');
  },
  message: () => {},
});

// Connects once and checks that the last message and the close code and reason arrive
function check (name, port, sendFirst, expectedMessage, expectedReason) {
  return new Promise((resolve) => {
    const messages = [];
    let opened = false;
    const client = uWS.CliSSLApp().ws({
      open: (ws) => {
        opened = true;
        if (sendFirst) ws.send('hello');
      },
      message: (ws, message) => { messages.push(Buffer.from(message).toString()); },
      close: (ws, code, message) => {
        const reason = Buffer.from(message).toString();
        console.log(`${name}: messages ${JSON.stringify(messages)}, close ${code} ${JSON.stringify(reason)}`);
        if (JSON.stringify(messages) !== JSON.stringify([expectedMessage])) fail(`${name}: got messages ${JSON.stringify(messages)}, expected [${JSON.stringify(expectedMessage)}]`);
        if (code !== 1000 || reason !== expectedReason) fail(`${name}: closed with ${code} ${JSON.stringify(reason)}, expected 1000 ${JSON.stringify(expectedReason)}`);
        resolve();
      },
      rejectedHandshake: (status, statusText) => { fail(`${name}: handshake rejected (${status} ${statusText}), opened ${opened}`); resolve(); },
      connectError: (code) => { fail(`${name}: connect error ${code}`); resolve(); },
    });
    client.connect(`wss://127.0.0.1:${port}/`);
  });
}

nodeServer.listen(nodePort, '127.0.0.1', () => {
  uwsServer.listen(uwsPort, async (token) => {
    if (!token) {
      console.error('Failed to listen to port', uwsPort);
      process.exit(1);
    }
    await check('node tls server', nodePort, true, 'last words from node', 'node says bye');
    await check('uWS server', uwsPort, false, 'last words from uws', 'uws says bye');
    console.log(failed ? 'FAILED' : 'OK');
    process.exit(failed ? 1 : 0);
  });
});

setTimeout(() => { fail('timed out'); process.exit(1); }, 15000);
