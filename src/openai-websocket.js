import WebSocket from 'ws';

const terminalEventTypes = new Set([
  'response.completed',
  'response.failed',
  'response.incomplete',
  'error',
]);

class AsyncEventQueue {
  constructor() {
    this.values = [];
    this.waiters = [];
    this.ended = false;
    this.error = null;
  }

  push(value) {
    if (this.ended || this.error) {
      return;
    }
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve({ value, done: false });
    } else {
      this.values.push(value);
    }
  }

  end() {
    if (this.ended || this.error) {
      return;
    }
    this.ended = true;
    for (const waiter of this.waiters.splice(0)) {
      waiter.resolve({ value: undefined, done: true });
    }
  }

  fail(error) {
    if (this.ended || this.error) {
      return;
    }
    this.error = error;
    for (const waiter of this.waiters.splice(0)) {
      waiter.reject(error);
    }
  }

  [Symbol.asyncIterator]() {
    return this;
  }

  next() {
    if (this.values.length > 0) {
      return Promise.resolve({
        value: this.values.shift(),
        done: false,
      });
    }
    if (this.error) {
      return Promise.reject(this.error);
    }
    if (this.ended) {
      return Promise.resolve({ value: undefined, done: true });
    }
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }
}

export const resolveOpenAIWebSocketURL = ({
  baseURL,
  websocketURL,
}) => {
  let url;
  try {
    if (websocketURL) {
      url = new URL(websocketURL);
      if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
        throw new Error('invalid protocol');
      }
      return url.toString();
    }

    url = new URL(baseURL || 'https://api.openai.com/v1');
    if (url.protocol === 'http:') {
      url.protocol = 'ws:';
    } else if (url.protocol === 'https:') {
      url.protocol = 'wss:';
    } else {
      throw new Error('invalid protocol');
    }
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/responses`;
    return url.toString();
  } catch {
    throw new Error('OPENAI_WEBSOCKET_URL_INVALID');
  }
};

export class OpenAIWebSocketSession {
  constructor({
    apiKey,
    url,
    timeout,
    WebSocketImpl = WebSocket,
  }) {
    this.apiKey = apiKey;
    this.url = url;
    this.timeout = timeout;
    this.WebSocketImpl = WebSocketImpl;
    this.socket = null;
    this.connecting = null;
    this.active = null;
  }

  async connect() {
    if (this.socket?.readyState === this.WebSocketImpl.OPEN) {
      return;
    }
    if (this.connecting) {
      await this.connecting;
      return;
    }

    this.connecting = new Promise((resolve, reject) => {
      const socket = new this.WebSocketImpl(this.url, {
        headers: {
          authorization: `Bearer ${this.apiKey}`,
        },
        handshakeTimeout: this.timeout,
      });
      this.socket = socket;

      const onOpen = () => {
        socket.off('error', onConnectError);
        this.attachSocket(socket);
        resolve();
      };
      const onConnectError = (error) => {
        socket.off('open', onOpen);
        if (this.socket === socket) {
          this.socket = null;
        }
        reject(error);
      };

      socket.once('open', onOpen);
      socket.once('error', onConnectError);
    });

    try {
      await this.connecting;
    } finally {
      this.connecting = null;
    }
  }

  attachSocket(socket) {
    socket.on('message', (data) => {
      if (this.socket !== socket || !this.active) {
        return;
      }

      let event;
      try {
        event = JSON.parse(data.toString('utf8'));
      } catch {
        this.failActive(new Error('OPENAI_WEBSOCKET_INVALID_EVENT'));
        socket.terminate();
        return;
      }

      this.active.queue.push(event);
      if (terminalEventTypes.has(event.type)) {
        this.finishActive();
      }
    });

    socket.on('error', (error) => {
      if (this.socket === socket) {
        this.failActive(error);
      }
    });

    socket.on('close', (code) => {
      if (this.socket === socket) {
        this.socket = null;
        this.failActive(new Error(`OPENAI_WEBSOCKET_CLOSED:${code}`));
      }
    });
  }

  finishActive() {
    if (!this.active) {
      return;
    }
    clearTimeout(this.active.timeoutId);
    this.active.queue.end();
    this.active = null;
  }

  failActive(error) {
    if (!this.active) {
      return;
    }
    clearTimeout(this.active.timeoutId);
    this.active.queue.fail(error);
    this.active = null;
  }

  async createEventStream(payload) {
    if (this.active) {
      throw new Error('OPENAI_WEBSOCKET_RESPONSE_IN_PROGRESS');
    }
    await this.connect();
    if (this.active) {
      throw new Error('OPENAI_WEBSOCKET_RESPONSE_IN_PROGRESS');
    }

    const queue = new AsyncEventQueue();
    const active = { queue, timeoutId: null };
    const timeoutId = setTimeout(() => {
      if (this.active === active) {
        this.failActive(new Error('OPENAI_WEBSOCKET_TIMEOUT'));
        this.socket?.terminate();
      }
    }, this.timeout);
    active.timeoutId = timeoutId;
    this.active = active;

    const event = {
      type: 'response.create',
      ...payload,
    };
    delete event.stream;
    delete event.background;

    this.socket.send(JSON.stringify(event), (error) => {
      if (error && this.active === active) {
        this.failActive(error);
      }
    });

    return queue;
  }

  async close() {
    this.failActive(new Error('OPENAI_WEBSOCKET_SESSION_CLOSED'));
    const socket = this.socket;
    this.socket = null;
    if (!socket) {
      return;
    }
    if (
      socket.readyState === this.WebSocketImpl.CLOSED
      || socket.readyState === this.WebSocketImpl.CLOSING
    ) {
      return;
    }
    await new Promise((resolve) => {
      const timeoutId = setTimeout(() => {
        socket.terminate();
        resolve();
      }, 1000);
      socket.once('close', () => {
        clearTimeout(timeoutId);
        resolve();
      });
      socket.close(1000);
    });
  }
}
