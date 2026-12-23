'use strict';
// Just enough of the D-Bus wire protocol to be called: connects to the
// session bus and hands over method calls that carry one string. Sending calls
// is left to `gdbus`; it cannot receive them, which KWin scripts need to
// answer (callDBus).
// https://dbus.freedesktop.org/doc/dbus-specification.html

const net = require('net');

const METHOD_CALL = 1;
const METHOD_RETURN = 2;
const FIELD = { path: 1, interface: 2, member: 3, replySerial: 5, destination: 6, signature: 8 };

/** DBUS_SESSION_BUS_ADDRESS -> path for net.connect, or null. */
function socketPath(env = process.env) {
  for (const address of String(env.DBUS_SESSION_BUS_ADDRESS || '').split(';')) {
    const [, kind, value] = /^unix:(?:.*,)?(path|abstract)=([^,]+)/.exec(address) || [];
    if (kind) return (kind === 'abstract' ? '\0' : '') + decodeURIComponent(value);
  }
  return env.XDG_RUNTIME_DIR ? `${env.XDG_RUNTIME_DIR}/bus` : null;
}

const align = (n, to) => Math.ceil(n / to) * to;

/** Message without body. fields: [[code, type, value]], types: s, o, u. */
function encode(type, serial, fields) {
  const parts = [];
  let size = 0;
  const push = (buf) => {
    parts.push(buf);
    size += buf.length;
  };
  const u32 = (n) => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n);
    return b;
  };
  for (const [code, t, value] of fields) {
    push(Buffer.alloc(align(size, 8) - size));
    push(Buffer.from([code, 1, t.charCodeAt(0), 0]));
    if (t === 'u') push(u32(value));
    else {
      push(u32(Buffer.byteLength(value)));
      push(Buffer.from(`${value}\0`));
    }
  }
  const head = Buffer.concat([Buffer.from(['l'.charCodeAt(0), type, 0, 1]), u32(0), u32(serial), u32(size), ...parts]);
  return Buffer.concat([head, Buffer.alloc(align(head.length, 8) - head.length)]);
}

/** First message in `buf`: { size, type, serial, fields, text } or null if it is not complete. */
function decode(buf) {
  if (buf.length < 16) return null;
  const le = buf[0] === 'l'.charCodeAt(0);
  const u32 = (at) => (le ? buf.readUInt32LE(at) : buf.readUInt32BE(at));
  const bodyLength = u32(4);
  const fieldsEnd = 16 + u32(12);
  const body = align(fieldsEnd, 8);
  const size = body + bodyLength;
  if (buf.length < size) return null;
  const fields = {};
  for (let at = 16; at < fieldsEnd;) {
    at = align(at, 8);
    const code = buf[at];
    const type = String.fromCharCode(buf[at + 2]); // a one-letter signature
    at += 4;
    if (type === 'u') {
      fields[code] = u32(at);
      at += 4;
    } else if (type === 'g') {
      fields[code] = buf.toString('utf8', at + 1, at + 1 + buf[at]);
      at += buf[at] + 2;
    } else {
      const n = u32(at);
      fields[code] = buf.toString('utf8', at + 4, at + 4 + n);
      at += n + 5;
    }
  }
  const isText = String(fields[FIELD.signature] || '').startsWith('s') && bodyLength >= 5;
  return { size, type: buf[1], serial: u32(8), fields, text: isText ? buf.toString('utf8', body + 4, body + 4 + u32(body)) : null };
}

/**
 * Listen for method calls. Resolves { name, close } with the unique bus name
 * callers have to use. onCall(member, text) runs for every call.
 */
function listen(onCall, { path = socketPath(), timeoutMs = 3000 } = {}) {
  return new Promise((resolve, reject) => {
    if (!path) {
      reject(new Error('no D-Bus session bus'));
      return;
    }
    const socket = net.connect({ path });
    let buf = Buffer.alloc(0);
    let ready = false;
    let serial = 1;
    const fail = (e) => {
      clearTimeout(timer);
      socket.destroy();
      reject(e);
    };
    const timer = setTimeout(() => fail(new Error('the D-Bus session bus does not answer')), timeoutMs);
    socket.on('error', fail);
    socket.on('close', () => fail(new Error('the D-Bus session bus closed the connection')));
    socket.on('connect', () => {
      socket.write(`\0AUTH EXTERNAL ${Buffer.from(String(process.getuid())).toString('hex')}\r\n`);
    });
    socket.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (!ready) {
        const end = buf.indexOf('\r\n');
        if (end < 0) return;
        const line = buf.toString('latin1', 0, end);
        if (!line.startsWith('OK')) {
          fail(new Error(`D-Bus refused the login: ${line}`));
          return;
        }
        buf = buf.subarray(end + 2);
        ready = true;
        socket.write('BEGIN\r\n');
        const bus = 'org.freedesktop.DBus';
        socket.write(encode(METHOD_CALL, serial++, [[FIELD.path, 'o', '/org/freedesktop/DBus'], [FIELD.interface, 's', bus], [FIELD.member, 's', 'Hello'], [FIELD.destination, 's', bus]]));
      }
      for (let m; (m = decode(buf)); ) {
        buf = buf.subarray(m.size);
        if (m.type === METHOD_RETURN && m.fields[FIELD.replySerial] === 1) {
          clearTimeout(timer);
          socket.unref();
          resolve({ name: m.text, close: () => socket.destroy() });
        } else if (m.type === METHOD_CALL) {
          const sender = m.fields[7];
          socket.write(encode(METHOD_RETURN, serial++, [[FIELD.replySerial, 'u', m.serial], [FIELD.destination, 's', sender]]));
          onCall(m.fields[FIELD.member], m.text);
        }
      }
    });
  });
}

module.exports = { listen, socketPath, encode, decode };
