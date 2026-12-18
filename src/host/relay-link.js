// The host's outbound connection to the relay: a tunnel for remote browsers.
// Protocol: relay→host {t:'open'|'msg'|'close', id, data?}; host→relay
// {t:'msg', id, data} (to a single client) and {t:'cast', data} (to all of its own).
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';

// A frame over the relay's limit does not fail by itself: the relay drops the
// whole tunnel, every chat on this machine with it, and the browser that asked
// asks again the moment it is back. Such a frame is stopped here, and said.
const MAX_FRAME = 24 * 1024 * 1024;
const mb = (data) => (data.length / 1048576).toFixed(1);
function tooBig(data) {
  if (data.length <= MAX_FRAME) return false;
  const kind = /"type":"([a-z_]+)"/.exec(data.slice(0, 200))?.[1] ?? '?';
  console.error(`relay: not sending ${kind}, ${mb(data)} MB is over the limit`);
  return true;
}

// A tunnel that went quiet is not the same as a tunnel that closed. When the
// home connection drops, nothing arrives from the other side at all: no FIN, no
// RST, and the socket sits in ESTABLISHED for as long as the kernel lets it,
// which on Windows is hours. The relay notices (its own writes fail, and it logs
// the host offline), the host does not, and never reconnects: every remote
// browser sees a machine that is switched off until somebody restarts the host.
// So the host pings, and a ping that gets no pong before the next one is due
// ends the connection by force, which is the only path that leads back here.
const HEARTBEAT_MS = 25_000;

export class RelayLink extends EventEmitter {
  #ws = null;
  #stopped = false;
  #heartbeat = null;
  connected = false;

  constructor(baseUrl, token, { heartbeatMs = HEARTBEAT_MS, retryMs = 5000 } = {}) {
    super();
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.token = token;
    this.heartbeatMs = heartbeatMs;
    this.retryMs = retryMs;
    this.#connect();
  }

  #connect() {
    if (this.#stopped) return;
    const wsUrl = this.baseUrl.replace(/^http/, 'ws') + '/host?token=' + encodeURIComponent(this.token);
    // a handshake to a network that is down must fail, not hang, or the retry never comes
    const ws = new WebSocket(wsUrl, { maxPayload: 32 * 1024 * 1024, handshakeTimeout: 15_000 }); // files come through in pieces
    this.#ws = ws;

    let alive = true;
    ws.on('open', () => {
      this.connected = true;
      this.emit('status', true);
      this.#heartbeat = setInterval(() => {
        if (!alive) {
          console.log('relay: no answer to the last ping, dropping the tunnel');
          ws.terminate(); // 'close' follows, and with it the reconnect
          return;
        }
        alive = false;
        ws.ping();
      }, this.heartbeatMs);
    });
    ws.on('pong', () => {
      alive = true;
    });
    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (msg.t === 'open') this.emit('client_open', msg.id, msg.guest ?? null);
      else if (msg.t === 'msg') this.emit('client_msg', msg.id, msg.data);
      else if (msg.t === 'close') this.emit('client_close', msg.id);
      else if (msg.t === 'device_approved') this.emit('device_approved', msg.code, msg.ok);
    });
    const onDown = () => {
      clearInterval(this.#heartbeat);
      this.#heartbeat = null;
      if (this.connected) {
        this.connected = false;
        this.emit('status', false);
        this.emit('down'); // every tunnelled client is now invalid
      }
      if (!this.#stopped) setTimeout(() => this.#connect(), this.retryMs);
    };
    ws.on('close', onDown);
    ws.on('error', () => ws.close());
  }

  sendTo(id, data) {
    if (tooBig(data)) data = JSON.stringify({ type: 'error', message: `a reply of ${mb(data)} MB is too big to pass through the relay` });
    if (this.#ws?.readyState === WebSocket.OPEN) this.#ws.send(JSON.stringify({ t: 'msg', id, data }));
  }

  cast(data) {
    if (tooBig(data)) return;
    if (this.#ws?.readyState === WebSocket.OPEN) this.#ws.send(JSON.stringify({ t: 'cast', data }));
  }

  /** Ask the relay to send a push notification to the host owner. */
  push(payload) {
    if (this.#ws?.readyState === WebSocket.OPEN) this.#ws.send(JSON.stringify({ t: 'push', payload }));
  }

  /** Approve a new device's code (entered on an already trusted device). */
  approveDevice(code) {
    if (this.#ws?.readyState === WebSocket.OPEN) this.#ws.send(JSON.stringify({ t: 'approve_device', code }));
    else throw new Error('no connection to the relay');
  }

  /**
   * Tell the relay which emails have any access here. Which chats they end up
   * seeing is the host's decision, so the relay never learns the grants.
   */
  setShares(emails) {
    if (this.#ws?.readyState === WebSocket.OPEN) this.#ws.send(JSON.stringify({ t: 'shares', emails }));
  }

  stop() {
    this.#stopped = true;
    clearInterval(this.#heartbeat);
    this.#heartbeat = null;
    this.#ws?.close();
  }
}
