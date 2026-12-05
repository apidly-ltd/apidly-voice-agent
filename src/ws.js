// A small RFC 6455 WebSocket server: enough for ConversationRelay (text frames, fragmentation, ping/pong, close).
// No dependencies, so the whole agent installs with nothing but Node.

import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_MESSAGE_BYTES = 1 << 20; // ConversationRelay messages are small; refuse anything over 1 MB.

export function acceptKey(key) {
  return createHash("sha1").update(key + GUID).digest("base64");
}

/** Completes the handshake on an HTTP `upgrade` event and returns a connection, or null after refusing it. */
export function acceptUpgrade(req, socket) {
  const key = req.headers["sec-websocket-key"];
  const version = req.headers["sec-websocket-version"];
  if (!key || version !== "13" || String(req.headers.upgrade).toLowerCase() !== "websocket") {
    socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    return null;
  }
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`
  );
  return new WsConnection(socket);
}

export class WsConnection extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentBytes = 0;
    this.closed = false;
    socket.setNoDelay?.(true);
    socket.on("data", (chunk) => this.#onData(chunk));
    socket.on("close", () => this.#finish(1006, ""));
    socket.on("error", (err) => {
      this.emit("error", err);
      this.#finish(1006, "");
    });
  }

  get open() {
    return !this.closed;
  }

  send(text) {
    if (this.closed) return false;
    this.socket.write(encodeFrame(0x1, Buffer.from(text, "utf8")));
    return true;
  }

  sendJson(obj) {
    return this.send(JSON.stringify(obj));
  }

  close(code = 1000, reason = "") {
    if (this.closed) return;
    const r = Buffer.from(reason, "utf8");
    const payload = Buffer.alloc(2 + r.length);
    payload.writeUInt16BE(code, 0);
    r.copy(payload, 2);
    this.socket.write(encodeFrame(0x8, payload));
    this.socket.end();
    this.#finish(code, reason);
  }

  #finish(code, reason) {
    if (this.closed) return;
    this.closed = true;
    this.emit("close", code, reason);
  }

  #onData(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    for (;;) {
      const frame = decodeFrame(this.buffer);
      if (frame === null) return;
      if (frame.error) {
        this.close(frame.error, frame.reason);
        return;
      }
      this.buffer = this.buffer.subarray(frame.consumed);
      this.#onFrame(frame);
      if (this.closed) return;
    }
  }

  #onFrame({ fin, opcode, payload }) {
    if (opcode === 0x8) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
      this.close(code === 1005 || code === 1006 ? 1000 : code);
      return;
    }
    if (opcode === 0x9) {
      if (!this.closed) this.socket.write(encodeFrame(0xa, payload));
      return;
    }
    if (opcode === 0xa) return;
    if (opcode !== 0x0 && opcode !== 0x1 && opcode !== 0x2) {
      this.close(1002, "unknown opcode");
      return;
    }
    if (opcode !== 0x0 && this.fragments.length) {
      this.close(1002, "expected continuation");
      return;
    }
    if (opcode === 0x0 && !this.fragments.length) {
      this.close(1002, "unexpected continuation");
      return;
    }
    this.fragments.push(payload);
    this.fragmentBytes += payload.length;
    if (this.fragmentBytes > MAX_MESSAGE_BYTES) {
      this.close(1009, "message too big");
      return;
    }
    if (opcode !== 0x0) this.fragmentOpcode = opcode;
    if (!fin) return;
    const data = Buffer.concat(this.fragments);
    const isText = this.fragmentOpcode === 0x1;
    this.fragments = [];
    this.fragmentBytes = 0;
    this.emit("message", isText ? data.toString("utf8") : data, isText);
  }
}

export function encodeFrame(opcode, payload, mask = false) {
  const len = payload.length;
  const headerLen = len < 126 ? 2 : len < 65536 ? 4 : 10;
  const maskLen = mask ? 4 : 0;
  const out = Buffer.alloc(headerLen + maskLen + len);
  out[0] = 0x80 | opcode;
  if (len < 126) out[1] = len;
  else if (len < 65536) {
    out[1] = 126;
    out.writeUInt16BE(len, 2);
  } else {
    out[1] = 127;
    out.writeBigUInt64BE(BigInt(len), 2);
  }
  if (mask) {
    out[1] |= 0x80;
    const key = Buffer.from([0x12, 0x34, 0x56, 0x78]);
    key.copy(out, headerLen);
    for (let i = 0; i < len; i++) out[headerLen + 4 + i] = payload[i] ^ key[i & 3];
  } else {
    payload.copy(out, headerLen);
  }
  return out;
}

/** Returns null when more bytes are needed, a frame, or `{error, reason}` for a protocol violation. */
export function decodeFrame(buf) {
  if (buf.length < 2) return null;
  const fin = (buf[0] & 0x80) !== 0;
  if (buf[0] & 0x70) return { error: 1002, reason: "reserved bits set" };
  const opcode = buf[0] & 0x0f;
  const masked = (buf[1] & 0x80) !== 0;
  let len = buf[1] & 0x7f;
  let offset = 2;
  if (len === 126) {
    if (buf.length < 4) return null;
    len = buf.readUInt16BE(2);
    offset = 4;
  } else if (len === 127) {
    if (buf.length < 10) return null;
    const big = buf.readBigUInt64BE(2);
    if (big > BigInt(MAX_MESSAGE_BYTES)) return { error: 1009, reason: "frame too big" };
    len = Number(big);
    offset = 10;
  }
  if (len > MAX_MESSAGE_BYTES) return { error: 1009, reason: "frame too big" };
  if (opcode >= 0x8 && (len > 125 || !fin)) return { error: 1002, reason: "bad control frame" };
  // Clients must mask (RFC 6455 5.1). Twilio does; unmasked client frames are refused.
  if (!masked) return { error: 1002, reason: "client frames must be masked" };
  if (buf.length < offset + 4 + len) return null;
  const key = buf.subarray(offset, offset + 4);
  const payload = Buffer.alloc(len);
  for (let i = 0; i < len; i++) payload[i] = buf[offset + 4 + i] ^ key[i & 3];
  return { fin, opcode, payload, consumed: offset + 4 + len };
}
