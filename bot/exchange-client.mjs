import net from 'node:net';

export class ExchangeError extends Error {
  constructor(reason) {
    super('Attachment exchange failed');
    this.reason = reason;
  }
}

export class ExchangeClient {
  constructor(socketPath, { timeoutMs = 60000 } = {}) {
    this.socketPath = socketPath;
    this.timeoutMs = timeoutMs;
  }

  request(payload) {
    return new Promise((resolve, reject) => {
      const socket = net.connect(this.socketPath);
      let buffer = '';
      let settled = false;
      const finish = (callback, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        callback(value);
      };
      const timer = setTimeout(() => finish(reject, new ExchangeError('timeout')), this.timeoutMs);
      socket.setEncoding('utf8');
      socket.on('connect', () => socket.write(JSON.stringify(payload) + '\n'));
      socket.on('data', (chunk) => {
        buffer += chunk;
        if (buffer.length > 40 * 1024 * 1024) return finish(reject, new ExchangeError('frame'));
        const index = buffer.indexOf('\n');
        if (index < 0) return;
        let response;
        try { response = JSON.parse(buffer.slice(0, index)); } catch { return finish(reject, new ExchangeError('protocol')); }
        if (response?.ok !== true) return finish(reject, new ExchangeError(String(response?.error ?? 'request')));
        finish(resolve, response);
      });
      socket.on('error', () => finish(reject, new ExchangeError('socket')));
      socket.on('close', () => finish(reject, new ExchangeError('closed')));
    });
  }
}
