/*
 * Copyright 2018-2024 The NATS Authors
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
import { decode, Empty, encode, TE } from "./encoders.ts";
import type { Transport, TransportFactory } from "./transport.ts";
import { CR_LF, CRLF, getTransportFactory } from "./transport.ts";
import type { Deferred, Delay, Timeout } from "./util.ts";
import { deferred, delay, extend, timeout } from "./util.ts";
import { DataBuffer } from "./databuffer.ts";
import type { ServerImpl } from "./servers.ts";
import { checkConnectUrls, Servers } from "./servers.ts";
import { QueuedIteratorImpl } from "./queued_iterator.ts";
import { MsgHdrsImpl } from "./headers.ts";
import { MuxSubscription } from "./muxsubscription.ts";
import type { PH } from "./heartbeats.ts";
import { Heartbeat } from "./heartbeats.ts";
import type { MsgArg, ParserEvent } from "./parser.ts";
import { Kind, Parser } from "./parser.ts";
import { MsgImpl } from "./msg.ts";
import { Features, tryParseSemVer } from "./semver.ts";
import type {
  Auth,
  ConnectionOptions,
  Dispatcher,
  FirstConnectFn,
  Msg,
  MsgHdrs,
  Payload,
  Publisher,
  PublishOptions,
  Replier,
  Request,
  Server,
  ServerInfo,
  Status,
  Subscription,
  SubscriptionOptions,
  TraceOptions,
} from "./core.ts";

import {
  DEFAULT_MAX_PING_OUT,
  DEFAULT_PING_INTERVAL,
  DEFAULT_RECONNECT_TIME_WAIT,
} from "./options.ts";
import {
  ensureError,
  errors,
  InvalidArgumentError,
  reportCallbackError,
} from "./errors.ts";
import { isAsyncAuth } from "./authenticator.ts";
import { RequestOne } from "./request.ts";

import type {
  AuthorizationError,
  PermissionViolationError,
  UserAuthenticationExpiredError,
} from "./errors.ts";

const FLUSH_THRESHOLD = 1024 * 32;

export const INFO = /^INFO\s+([^\r\n]+)\r\n/i;

const PONG_CMD = encode("PONG\r\n");
const PING_CMD = encode("PING\r\n");
// how long close() waits for pending data to flush
const DEFAULT_CLOSE_TIMEOUT = 2000;

const ERR_RECONNECT_HANDLER_FAILED =
  "client option reconnectToServer handler failed";
const ERR_RECONNECT_HANDLER_NOT_IN_POOL = "returned server is not in the pool";

function isDelayedServer(
  x: unknown,
): x is { server: Server; delay: number } {
  return (
    x !== null && typeof x === "object" &&
    "server" in x && "delay" in x
  );
}

export class Connect {
  echo?: boolean;
  no_responders?: boolean;
  protocol: number;
  verbose?: boolean;
  pedantic?: boolean;
  jwt?: string;
  nkey?: string;
  sig?: string;
  user?: string;
  pass?: string;
  auth_token?: string;
  tls_required?: boolean;
  name?: string;
  lang: string;
  version: string;
  headers?: boolean;

  constructor(
    transport: { version: string; lang: string },
    opts: ConnectionOptions,
    auth?: Auth,
  ) {
    this.protocol = 1;
    this.version = transport.version;
    this.lang = transport.lang;
    this.echo = opts.noEcho ? false : undefined;
    this.verbose = opts.verbose;
    this.pedantic = opts.pedantic;
    this.tls_required = opts.tls ? true : undefined;
    this.name = opts.name;
    extend(this, auth || {});
  }
}

class SlowNotifier {
  slow: number;
  cb: (pending: number) => void;
  notified: boolean;

  constructor(slow: number, cb: (pending: number) => void) {
    this.slow = slow;
    this.cb = cb;
    this.notified = false;
  }

  maybeNotify(pending: number): void {
    // if we are below the threshold reset the ability to notify
    if (pending <= this.slow) {
      this.notified = false;
    } else {
      if (!this.notified) {
        // crossed the threshold, notify and silence.
        this.cb(pending);
        this.notified = true;
      }
    }
  }
}

export class SubscriptionImpl extends QueuedIteratorImpl<Msg>
  implements Subscription {
  sid!: number;
  queue?: string;
  draining: boolean;
  max?: number;
  subject: string;
  drained?: Promise<void>;
  protocol: ProtocolHandler;
  timer?: Timeout<void>;
  info?: unknown;
  cleanupFn?: (sub: Subscription, info?: unknown) => void;
  closed: Deferred<void | Error>;
  requestSubject?: string;
  slow?: SlowNotifier;

  constructor(
    protocol: ProtocolHandler,
    subject: string,
    opts: SubscriptionOptions = {},
  ) {
    super();
    extend(this, opts);
    this.protocol = protocol;
    this.subject = subject;
    this.draining = false;
    this.noIterator = typeof opts.callback === "function";
    this.closed = deferred<void | Error>();

    const asyncTraces = !(protocol.options?.noAsyncTraces || false);

    if (opts.timeout) {
      this.timer = timeout<void>(opts.timeout, asyncTraces);
      this.timer
        .then(() => {
          // timer was cancelled
          this.timer = undefined;
        })
        .catch((err) => {
          // timer fired - unless a message cancelled it meanwhile
          if (!this.timer) {
            return;
          }
          this.stop(err);
          if (this.noIterator) {
            this.protocol.guardedCallback(this, err, {} as Msg);
            // an iterator does this when it closes - a callback
            // subscription is done too, so it settles and unsubscribes
            this.closed.resolve(err);
            // unless the callback already did
            if (this.protocol.subscriptions.get(this.sid) === this) {
              this.unsubscribe();
            }
          }
        });
    }
    if (!this.noIterator) {
      // cleanup - they used break or return from the iterator
      // make sure we clean up, if they didn't call unsub
      this.iterClosed.then((err: void | Error) => {
        this.closed.resolve(err);
        this.unsubscribe();
      });
    }
  }

  setSlowNotificationFn(slow: number, fn?: (pending: number) => void): void {
    this.slow = undefined;
    if (fn) {
      if (this.noIterator) {
        throw new Error("callbacks don't support slow notifications");
      }
      this.slow = new SlowNotifier(slow, fn);
    }
  }

  callback(err: Error | null, msg: Msg) {
    this.cancelTimeout();
    err ? this.stop(err) : this.push(msg);
    if (!err && this.slow) {
      this.slow.maybeNotify(this.getPending());
    }
  }

  close(err?: Error): void {
    if (!this.isClosed()) {
      this.cancelTimeout();
      const fn = () => {
        this.stop();
        if (this.cleanupFn) {
          try {
            this.cleanupFn(this, this.info);
          } catch (_err) {
            // ignoring
          }
        }
        this.closed.resolve(err);
      };

      if (this.noIterator) {
        fn();
      } else {
        this.push(fn);
      }
    }
  }

  unsubscribe(max?: number): void {
    this.protocol.unsubscribe(this, max);
  }

  cancelTimeout(): void {
    if (this.timer) {
      this.timer.cancel();
      this.timer = undefined;
    }
  }

  drain(): Promise<void> {
    if (this.protocol.isClosed()) {
      return Promise.reject(new errors.ClosedConnectionError());
    }
    if (this.isClosed()) {
      return Promise.reject(
        new errors.InvalidOperationError("subscription is already closed"),
      );
    }
    if (!this.drained) {
      // a draining subscription is ending, it can't time out
      this.cancelTimeout();
      this.draining = true;
      this.protocol.unsub(this);
      this.drained = this.protocol.flush(deferred<void>())
        .then(() => {
          this.protocol.subscriptions.cancel(this);
        })
        .catch(() => {
          this.protocol.subscriptions.cancel(this);
        });
    }
    return this.drained;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    if (this.protocol.isClosed() || this.isClosed()) {
      return;
    }
    if (this.drained) {
      await this.drained;
      return;
    }
    await this.drain();
  }

  isDraining(): boolean {
    return this.draining;
  }

  isClosed(): boolean {
    return this.done;
  }

  getSubject(): string {
    return this.subject;
  }

  getMax(): number | undefined {
    return this.max;
  }

  getID(): number {
    return this.sid;
  }
}

export class Subscriptions {
  mux: SubscriptionImpl | null;
  subs: Map<number, SubscriptionImpl>;
  sidCounter: number;

  constructor() {
    this.sidCounter = 0;
    this.mux = null;
    this.subs = new Map<number, SubscriptionImpl>();
  }

  size(): number {
    return this.subs.size;
  }

  add(s: SubscriptionImpl): SubscriptionImpl {
    this.sidCounter++;
    s.sid = this.sidCounter;
    this.subs.set(s.sid, s);
    return s;
  }

  setMux(s: SubscriptionImpl | null): SubscriptionImpl | null {
    this.mux = s;
    return s;
  }

  getMux(): SubscriptionImpl | null {
    return this.mux;
  }

  get(sid: number): SubscriptionImpl | undefined {
    return this.subs.get(sid);
  }

  resub(s: SubscriptionImpl): SubscriptionImpl {
    this.sidCounter++;
    this.subs.delete(s.sid);
    s.sid = this.sidCounter;
    this.subs.set(s.sid, s);
    return s;
  }

  all(): (SubscriptionImpl)[] {
    return Array.from(this.subs.values());
  }

  cancel(s: SubscriptionImpl): void {
    if (s) {
      s.close();
      this.subs.delete(s.sid);
    }
  }

  handleError(err: PermissionViolationError): boolean {
    const subs = this.all();
    let sub;
    if (err.operation === "subscription") {
      sub = subs.find((s) => {
        return s.subject === err.subject && s.queue === err.queue;
      });
    } else if (err.operation === "publish") {
      // we have a no mux subscription
      sub = subs.find((s) => {
        return s.requestSubject === err.subject;
      });
    }
    if (sub) {
      sub.protocol.guardedCallback(sub, err, {} as Msg);
      sub.close(err);
      this.subs.delete(sub.sid);
      return sub !== this.mux;
    }

    return false;
  }

  close() {
    this.subs.forEach((sub) => {
      sub.close();
    });
  }
}

// trace options are sent as headers - the caller's headers
// are copied only when they need to be modified
function traceHeaders(options?: PublishOptions): MsgHdrs | undefined {
  const dest = typeof options?.traceDestination === "string";
  const only = options?.traceOnly === true;
  if (!dest && !only) {
    return options?.headers;
  }
  const src = options?.headers as MsgHdrsImpl | undefined;
  const h = new MsgHdrsImpl(src?._code, src?._description);
  if (src) {
    for (const [k, v] of src) {
      h.headers.set(k, [...v]);
    }
  }
  if (only) {
    h.set("Nats-Trace-Only", "true");
  }
  if (dest) {
    h.set("Nats-Trace-Dest", options!.traceDestination!);
  }
  return h;
}

// parses a server info and checks all of it, so it either fails before
// anything is applied, or applies whole. with ignoreClusterUpdates its
// connect_urls are dropped, since they aren't used
export function parseInfo(
  m: Uint8Array,
  ignoreClusterUpdates: boolean,
): ServerInfo {
  const info = JSON.parse(decode(m)) as ServerInfo;
  // a missing or invalid version is treated as unknown rather than
  // failing the connection, like the other NATS clients. bad json and
  // bad connect_urls still fail below
  if (typeof info.version !== "string") {
    info.version = "";
  }
  if (ignoreClusterUpdates) {
    delete info.connect_urls;
  } else {
    checkConnectUrls(info.connect_urls);
  }
  return info;
}

type DialFailure = { server: string; error: Error };

function isRefusedDial(err: Error): boolean {
  return err instanceof errors.ConnectionError &&
    err.message.startsWith("connection refused");
}

// a refused dial says nothing about the server. when another address of the
// same name was reached and failed for a reason, such as localhost refused
// on ::1 and refusing tls on 127.0.0.1, that reason is the error, whichever
// order the addresses were tried in. the other addresses' errors are chained
// on it as `errors`, without the reason itself, so it isn't circular
export function dialError(
  failed: DialFailure[],
  lastErr: Error | null,
): Error | null {
  // an error that isn't from a dial, such as a waitOnFirstConnect callback
  // that threw, is reported as it is
  if (!lastErr || !failed.some((f) => f.error === lastErr)) {
    return lastErr;
  }
  if (failed.length < 2) {
    return lastErr;
  }
  const reason = failed.find((f) => !isRefusedDial(f.error))?.error ??
    lastErr;
  return Object.assign(reason, {
    errors: failed.filter((f) => f.error !== reason),
  });
}

export class ProtocolHandler implements Dispatcher<ParserEvent>, Replier {
  connected: boolean;
  connectedOnce: boolean;
  infoReceived: boolean;
  // when an async authenticator started, 0 if none is pending
  authPendingTs: number;
  // aborts the pending async authenticator's attempt
  authAbort?: AbortController;
  info?: ServerInfo;
  muxSubscriptions: MuxSubscription;
  options: ConnectionOptions;
  outbound: DataBuffer;
  pongs: Array<Deferred<void>>;
  subscriptions: Subscriptions;
  transport!: Transport;
  // fixed when the connection is created, so a later wsconnect() or
  // connect() in the same process doesn't change how this one dials
  transportFactory: TransportFactory;
  noMorePublishing: boolean;
  connectError?: (err?: Error) => void;
  publisher: Publisher;
  _closed: boolean;
  _closing: boolean;
  _draining: boolean;
  closed: Deferred<Error | void>;
  listeners: QueuedIteratorImpl<Status>[];
  heartbeats: Heartbeat;
  parser: Parser;
  outMsgs: number;
  inMsgs: number;
  outBytes: number;
  inBytes: number;
  pendingLimit: number;
  closeTimeout: number;
  lastError?: Error;
  abortReconnect: boolean;
  waitOnFirstConnect?: FirstConnectFn;
  firstConnectFailures: number;
  whyClosed: string;

  servers: Servers;
  server!: ServerImpl;
  features: Features;
  connectPromise: Promise<void> | null;
  dialDelay: Delay | null;
  raceTimer?: Timeout<void>;

  constructor(options: ConnectionOptions, publisher: Publisher) {
    this._closed = false;
    this._closing = false;
    this._draining = false;
    this.connected = false;
    this.connectedOnce = false;
    this.infoReceived = false;
    this.authPendingTs = 0;
    this.noMorePublishing = false;
    this.abortReconnect = false;
    // true keeps trying, a function decides after every failed dial
    const w = options.waitOnFirstConnect;
    this.waitOnFirstConnect = w === true
      ? () => true
      : typeof w === "function"
      ? w
      : undefined;
    this.firstConnectFailures = 0;
    this.listeners = [];
    this.pendingLimit = FLUSH_THRESHOLD;
    this.outMsgs = 0;
    this.inMsgs = 0;
    this.outBytes = 0;
    this.inBytes = 0;
    this.options = options;
    this.publisher = publisher;
    this.subscriptions = new Subscriptions();
    this.muxSubscriptions = new MuxSubscription();
    this.outbound = new DataBuffer();
    this.pongs = [];
    this.whyClosed = "";
    //@ts-ignore: options.pendingLimit is hidden
    this.pendingLimit = options.pendingLimit || this.pendingLimit;
    //@ts-ignore: options.closeTimeout is hidden
    this.closeTimeout = options.closeTimeout || DEFAULT_CLOSE_TIMEOUT;
    this.features = new Features({ major: 0, minor: 0, micro: 0 });
    this.connectPromise = null;
    this.dialDelay = null;

    const servers = typeof options.servers === "string"
      ? [options.servers]
      : options.servers;

    this.transportFactory = getTransportFactory();
    this.servers = new Servers({
      randomize: !options.noRandomize,
      urlParseFn: this.transportFactory?.urlParseFn,
    });
    this.servers.setServers(servers as string[]);
    this.closed = deferred<Error | void>();
    this.parser = new Parser(this);

    this.heartbeats = new Heartbeat(
      this as PH,
      this.options.pingInterval || DEFAULT_PING_INTERVAL,
      this.options.maxPingOut || DEFAULT_MAX_PING_OUT,
    );
  }

  resetOutbound(): void {
    this.outbound.reset();
    const pongs = this.pongs;
    this.pongs = [];
    // reject the pongs - the disconnect from here shouldn't have a trace
    // because that confuses API consumers
    const err = new errors.RequestError("connection disconnected");
    err.stack = "";
    pongs.forEach((p) => {
      p.reject(err);
    });
    this.parser = new Parser(this);
    this.infoReceived = false;
    this.abortAuth();
  }

  abortAuth(): void {
    this.authPendingTs = 0;
    this.authAbort?.abort();
    this.authAbort = undefined;
  }

  dispatchStatus(status: Status): void {
    this.listeners.forEach((q) => {
      q.push(status);
    });
  }

  private prepare(): Deferred<void> {
    if (this.transport) {
      this.transport.discard();
    }
    this.info = undefined;
    this.resetOutbound();

    const pong = deferred<void>();
    pong.catch(() => {
      // provide at least one catch - as pong rejection can happen before it is expected
    });
    this.pongs.unshift(pong);

    this.connectError = (err?: Error) => {
      pong.reject(err);
    };

    if (typeof this.transportFactory?.factory !== "function") {
      throw new Error("transport fn is not set");
    }
    const t = this.transportFactory.factory();
    this.transport = t;
    t.closed()
      .then(async (_err?) => {
        // transports that were replaced (discarded) may close late - ignore
        if (t !== this.transport) {
          return;
        }
        // closed during the handshake - fail the pending dial, the dial
        // loop handles retries. only a connected transport is a disconnect
        if (!this.connected) {
          this.connectError?.(
            t.closeError || this.lastError ||
              new errors.ConnectionError("connection closed"),
          );
          return;
        }
        this.connected = false;
        if (!this.isClosed()) {
          // if the transport gave an error use that, otherwise
          // we may have received a protocol error
          await this.disconnected(t.closeError || this.lastError);
          return;
        }
      });

    return pong;
  }

  public disconnect(): void {
    this.dispatchStatus({ type: "staleConnection" });
    this.transport.stale = true;
    this.transport.disconnect();
  }

  public reconnect(): Promise<void> {
    if (this.connected) {
      this.dispatchStatus({
        type: "forceReconnect",
      });
      this.transport.disconnect();
    }
    return Promise.resolve();
  }

  async disconnected(err?: Error): Promise<void> {
    this.dispatchStatus(
      {
        type: "disconnect",
        server: (this.server ?? this.servers.getCurrentServer()).toString(),
      },
    );
    if (this.options.reconnect) {
      await this.dialLoop()
        .then(() => {
          this.dispatchStatus(
            {
              type: "reconnect",
              server: this.servers.getCurrentServer().toString(),
            },
          );
          // if we are here we reconnected, but we have an authentication
          // that expired, we need to clean it up, otherwise we'll queue up
          // two of these, and the default for the client will be to
          // close, rather than attempt again - possibly they have an
          // authenticator that dynamically updates
          if (this.lastError instanceof errors.UserAuthenticationExpiredError) {
            this.lastError = undefined;
          }
        })
        .catch((err) => {
          this.close(err).catch();
        });
    } else {
      await this.close(err).catch();
    }
  }

  async dial(srv: Server): Promise<void> {
    const pong = this.prepare();
    try {
      this.raceTimer = timeout(this.options.timeout!);
      const t = this.transport;
      const cp = t.connect(srv, this.options);
      await Promise.race([cp, this.raceTimer]);
      (async () => {
        try {
          for await (const b of t) {
            // stop reading if this transport was replaced, so its late data
            // never reaches the new connection's parser
            if (t !== this.transport) {
              break;
            }
            this.parser.parse(b);
          }
        } catch (err) {
          console.log("reader closed", err);
        }
      })().then();
    } catch (err) {
      pong.reject(err);
    }

    try {
      await Promise.race([this.raceTimer, pong]);
      // close() was called while the handshake completed
      if (this._closing) {
        throw new errors.ClosedConnectionError();
      }
      if (this.transport.isClosed) {
        throw this.transport.closeError || this.lastError ||
          new errors.ConnectionError("connection closed");
      }
      this.raceTimer?.cancel();
      this.connected = true;
      this.connectError = undefined;
      // a protocol error belongs to the connection that failed, so it
      // isn't reported as the cause of a later, unrelated disconnect
      if (this.lastError instanceof errors.ProtocolError) {
        this.lastError = undefined;
      }
      this.sendSubscriptions();
      this.connectedOnce = true;
      this.server.didConnect = true;
      this.server.reconnects = 0;
      this.flushPending();
      this.heartbeats.start();
    } catch (err) {
      this.raceTimer?.cancel();
      // the attempt failed - an async authenticator still working on it
      // shouldn't continue, even if there's no other attempt
      this.abortAuth();
      await this.transport.close(err as Error);
      throw err;
    }
  }

  async _doDial(srv: ServerImpl): Promise<void> {
    const { resolve } = this.options;
    // a lookup that never settles would stall the dial loop, so it gets
    // the same timeout as a dial
    const dnsTimer = timeout<Server[]>(this.options.timeout!);
    let alts: Server[];
    try {
      alts = await Promise.race([
        srv.resolve({
          fn: this.transportFactory?.dnsResolveFn,
          debug: this.options.debug === true,
          randomize: !this.options.noRandomize,
          resolve,
        }),
        dnsTimer,
      ]);
    } finally {
      dnsTimer.cancel();
    }
    // close() was called during the lookup
    if (this._closing) {
      throw new errors.ClosedConnectionError();
    }

    let lastErr: Error | null = null;
    // the error of each address tried, for the error reported
    const failed: DialFailure[] = [];
    for (const a of alts) {
      try {
        lastErr = null;
        this.dispatchStatus(
          { type: "reconnecting" },
        );
        await this.dial(a);
        // if here we connected
        return;
      } catch (err) {
        lastErr = err as Error;
        failed.push({ server: a.toString(), error: lastErr });
        // closing - stop dialing
        if (this._closing) {
          break;
        }
        if (!this.connectedOnce && this.waitOnFirstConnect) {
          let keepTrying: boolean;
          try {
            keepTrying = this.waitOnFirstConnect({
              server: a.toString(),
              error: lastErr,
              attempts: ++this.firstConnectFailures,
            });
          } catch (err) {
            keepTrying = false;
            lastErr = ensureError("waitOnFirstConnect", err);
          }
          if (!keepTrying) {
            this.abortReconnect = true;
            break;
          }
        }
      }
    }
    // if we are here, we failed, and we have no additional
    // alternatives for this server
    throw dialError(failed, lastErr);
  }

  dialLoop(): Promise<void> {
    if (this.connectPromise === null) {
      this.connectPromise = this.dodialLoop();
      this.connectPromise
        .then(() => {})
        .catch(() => {})
        .finally(() => {
          this.connectPromise = null;
        });
    }
    return this.connectPromise;
  }

  // the user's handler failing fails the reconnect, as it always has, but
  // the client closes with an error
  reconnectDelay(): number {
    const fn = this.options.reconnectDelayHandler;
    if (!fn) {
      return DEFAULT_RECONNECT_TIME_WAIT;
    }
    try {
      return fn();
    } catch (err) {
      throw ensureError("reconnectDelayHandler", err);
    }
  }

  async dodialLoop(): Promise<void> {
    let lastError: Error | undefined;
    while (true) {
      if (this._closed || this._closing) {
        // if we are disconnected, and close is called, the client
        // still tries to reconnect - to match the reconnect policy
        // in the case of close, want to stop.
        this.servers.clear();
      }
      const wait = this.reconnectDelay();
      let maxWait = wait;
      const srv = this.selectServer();
      if (!srv || this.abortReconnect) {
        if (lastError) {
          throw lastError;
        } else if (this.lastError) {
          throw this.lastError;
        } else {
          throw new errors.ConnectionError("connection refused");
        }
      }
      const now = Date.now();
      if (srv.lastConnect === 0 || srv.lastConnect + wait <= now) {
        let target = srv;
        let extraDelay = 0;
        if (this.options.reconnectToServer) {
          try {
            const snap = this.servers.snapshotForHandler();
            const r = this.options.reconnectToServer(
              snap,
              this.info ?? null,
            );
            let picked: Server | null;
            if (isDelayedServer(r)) {
              picked = r.server;
              extraDelay = Number.isFinite(r.delay) && r.delay > 0
                ? Math.floor(r.delay)
                : 0;
            } else {
              picked = r;
            }
            if (picked !== null) {
              const found = this.servers.find(picked);
              if (!found) {
                throw new Error(ERR_RECONNECT_HANDLER_NOT_IN_POOL);
              }
              if (found !== srv) {
                target = found;
                this.servers.setCurrent(target);
                this.server = target;
              }
            }
          } catch (cause) {
            const c = ensureError("reconnectToServer", cause);
            throw new errors.ConnectionError(
              `${ERR_RECONNECT_HANDLER_FAILED}: ${c.message}`,
              { cause: c },
            );
          }
        }
        if (extraDelay > 0) {
          this.dialDelay = delay(extraDelay);
          await this.dialDelay;
        }
        target.lastConnect = Date.now();
        try {
          await this._doDial(target);
          break;
        } catch (err) {
          lastError = err as Error;
          if (!this.connectedOnce) {
            if (this.waitOnFirstConnect) {
              continue;
            }
            this.servers.removeCurrentServer();
          }
          target.reconnects++;
          const mra = this.options.maxReconnectAttempts || 0;
          if (mra !== -1 && target.reconnects >= mra) {
            this.servers.removeCurrentServer();
          }
        }
      } else {
        maxWait = Math.min(maxWait, srv.lastConnect + wait - now);
        this.dialDelay = delay(maxWait);
        await this.dialDelay;
      }
    }
  }

  public static async connect(
    options: ConnectionOptions,
    publisher: Publisher,
  ): Promise<ProtocolHandler> {
    const h = new ProtocolHandler(options, publisher);
    await h.dialLoop();
    return h;
  }

  static toError(s: string): Error {
    let err: Error | null = errors.PermissionViolationError.parse(s);
    if (err) {
      return err;
    }
    err = errors.UserAuthenticationExpiredError.parse(s);
    if (err) {
      return err;
    }
    err = errors.AuthorizationError.parse(s);
    if (err) {
      return err;
    }
    return new errors.ProtocolError(s);
  }

  // calls a subscription's callback with a message or an error. it can be
  // user code - if it fails, it is printed and the subscription continues
  guardedCallback(sub: SubscriptionImpl, err: Error | null, msg: Msg) {
    try {
      const r: unknown = sub.callback(err, msg);
      if (typeof (r as PromiseLike<unknown> | undefined)?.then === "function") {
        (r as PromiseLike<unknown>).then(undefined, (e) => {
          reportCallbackError(callbackName(sub), e);
        });
      }
    } catch (e) {
      reportCallbackError(callbackName(sub), e);
    }
  }

  processMsg(msg: MsgArg, data: Uint8Array) {
    this.inMsgs++;
    this.inBytes += data.length;
    if (!this.subscriptions.sidCounter) {
      return;
    }

    const sub = this.subscriptions.get(msg.sid);
    if (!sub) {
      return;
    }
    sub.received += 1;
    // the first message cancels the timeout - a user callback replaces the
    // subscription's own callback(), which is what cancelled it
    if (sub.timer) {
      sub.cancelTimeout();
    }

    this.guardedCallback(sub, null, new MsgImpl(msg, data, this));

    if (sub.max !== undefined && sub.received >= sub.max) {
      sub.unsubscribe();
    }
  }

  processError(m: Uint8Array) {
    let s = decode(m);
    if (s.startsWith("'") && s.endsWith("'")) {
      s = s.slice(1, s.length - 1);
    }
    const err = ProtocolHandler.toError(s);

    switch (err.constructor) {
      case errors.PermissionViolationError: {
        const pe = err as PermissionViolationError;
        const mux = this.subscriptions.getMux();
        const isMuxPermission = mux ? pe.subject === mux.subject : false;
        this.subscriptions.handleError(pe);
        this.muxSubscriptions.handleError(isMuxPermission, pe);
        if (isMuxPermission) {
          // remove the permission - enable it to be recreated
          this.subscriptions.setMux(null);
        }
      }
    }

    // the server gave up on us while the authenticator was still working
    if (err instanceof errors.AuthorizationError && this.authPendingTs) {
      this.dispatchStatus({
        type: "authenticatorPending",
        server: (this.server ?? this.servers.getCurrentServer()).toString(),
        pending: Date.now() - this.authPendingTs,
      });
    }
    this.dispatchStatus({ type: "error", error: err });
    this.handleError(err);
  }

  handleError(err: Error) {
    if (
      err instanceof errors.UserAuthenticationExpiredError ||
      err instanceof errors.AuthorizationError
    ) {
      this.handleAuthError(err);
    }

    if (!(err instanceof errors.PermissionViolationError)) {
      this.lastError = err;
    }
  }

  handleAuthError(err: UserAuthenticationExpiredError | AuthorizationError) {
    if (
      (this.lastError instanceof errors.UserAuthenticationExpiredError ||
        this.lastError instanceof errors.AuthorizationError) &&
      this.options.ignoreAuthErrorAbort === false
    ) {
      this.abortReconnect = true;
    }
    if (this.connectError) {
      this.connectError(err);
    } else {
      this.disconnect();
    }
  }

  processPing() {
    this.transport.send(PONG_CMD);
  }

  processPong() {
    const cb = this.pongs.shift();
    if (cb) {
      cb.resolve();
    }
  }

  // the info was checked whole by parseInfo, so applying it can't fail
  // part way
  processInfo(info: ServerInfo, ignoreClusterUpdates: boolean) {
    // infoReceived is set below, so this is the connection's first info
    const firstInfo = !this.infoReceived;
    this.info = info;
    // an info without connect_urls removes the servers gossiped earlier, so
    // an ignored info doesn't update the servers: on a reconnect, the ones
    // learned over tls on the previous connection are kept
    const updates = ignoreClusterUpdates
      ? undefined
      : this.servers.update(info, this.transport.isEncrypted());
    if (firstInfo) {
      this.features.update(tryParseSemVer(info.version));
      this.infoReceived = true;
      const ac = new AbortController();
      try {
        const auth = typeof this.options.authenticator === "function"
          ? this.options.authenticator(info.nonce, ac.signal)
          : undefined;
        if (isAsyncAuth(auth)) {
          // the CONNECT goes out when the authenticator resolves, unless the
          // attempt was abandoned in the meantime. an abort drops the
          // transport and info, so an authenticator that never resolves
          // doesn't keep them alive
          let t: Transport | null = this.transport;
          let i: ServerInfo | null = info;
          ac.signal.addEventListener("abort", () => {
            t = null;
            i = null;
          }, { once: true });
          const stale = () =>
            t === null || this.transport !== t || t.isClosed ||
            this._closing || this.isClosed();
          this.authPendingTs = Date.now();
          this.authAbort = ac;
          auth.then((a) => {
            if (!stale()) {
              this.authPendingTs = 0;
              this.authAbort = undefined;
              this.sendConnect(i!, a);
            }
          }).catch((err) => {
            if (!stale()) {
              this.abortAuth();
              this.close(ensureError("authenticator", err)).catch();
            }
          });
        } else {
          this.sendConnect(info, auth);
        }
      } catch (err) {
        // if we are dying here, this is likely some an authenticator blowing up
        // - cancel any async authenticator that already started (multi)
        ac.abort();
        this.close(ensureError("authenticator", err)).catch();
      }
    }
    if (updates) {
      const { added, deleted } = updates;

      this.dispatchStatus({ type: "update", added, deleted });
    }
    const ldm = info.ldm !== undefined ? info.ldm : false;
    if (ldm) {
      this.dispatchStatus(
        {
          type: "ldm",
          server: (this.server ?? this.servers.getCurrentServer()).toString(),
        },
      );
    }
  }

  sendConnect(info: ServerInfo, auth?: Auth): void {
    const { version, lang } = this.transport;
    const c = new Connect({ version, lang }, this.options, auth);
    if (info.headers) {
      c.headers = true;
      c.no_responders = true;
    }
    const cs = JSON.stringify(c);
    this.transport.send(
      encode(`CONNECT ${cs}${CR_LF}`),
    );
    this.transport.send(PING_CMD);
  }

  push(e: ParserEvent): void {
    switch (e.kind) {
      case Kind.MSG: {
        const { msg, data } = e;
        this.processMsg(msg!, data!);
        break;
      }
      case Kind.OK:
        break;
      case Kind.ERR:
        this.processError(e.data!);
        break;
      case Kind.PING:
        this.processPing();
        break;
      case Kind.PONG:
        this.processPong();
        break;
      case Kind.INFO: {
        // on a connection upgraded to tls, the first info was read in
        // cleartext, so its connect_urls are untrusted and ignored, nc.info
        // included. cluster updates are then taken only from infos that
        // arrive over the upgraded connection. a connection that never uses
        // tls uses every info
        const ignoreClusterUpdates =
          this.options.ignoreClusterUpdates === true ||
          (!this.infoReceived && this.transport.tlsUpgraded === true);
        // a bad info fails the connection, rather than ending the reader
        // and leaving the connection open. nothing from it is applied
        try {
          const info = parseInfo(e.data!, ignoreClusterUpdates);
          this.processInfo(info, ignoreClusterUpdates);
        } catch (err) {
          this.failConnection(err as Error);
        }
        break;
      }
    }
  }

  // an info that can't be parsed or applied fails the connection: an error
  // status, then the connect attempt rejects, or a live connection drops and
  // the normal disconnect/reconnect runs
  failConnection(cause: Error): void {
    const err = new errors.ProtocolError(
      `invalid server info: ${cause.message}`,
      { cause },
    );
    this.lastError = err;
    this.dispatchStatus({ type: "error", error: err });
    if (this.connectError) {
      this.connectError(err);
    } else {
      this.transport.disconnect();
    }
  }

  sendCommand(cmd: string | Uint8Array, ...payloads: Uint8Array[]) {
    const len = this.outbound.length();
    let buf: Uint8Array;
    if (typeof cmd === "string") {
      buf = encode(cmd);
    } else {
      buf = cmd as Uint8Array;
    }
    this.outbound.fill(buf, ...payloads);

    if (len === 0) {
      queueMicrotask(() => {
        this.flushPending();
      });
    } else if (this.outbound.size() >= this.pendingLimit) {
      // flush inline
      this.flushPending();
    }
  }

  publish(
    subject: string,
    payload: Payload = Empty,
    options?: PublishOptions,
  ): void {
    let data;
    if (payload instanceof Uint8Array) {
      data = payload;
    } else if (typeof payload === "string") {
      data = TE.encode(payload);
    } else {
      throw new TypeError(
        "payload types can be strings or Uint8Array",
      );
    }

    let len = data.length;
    const reply = options?.reply || "";
    const hdrs = traceHeaders(options);

    let headers = Empty;
    let hlen = 0;
    if (hdrs) {
      if (this.info && !this.info.headers) {
        InvalidArgumentError.format(
          "headers",
          "are not available on this server",
        );
      }
      headers = (hdrs as MsgHdrsImpl).encode();
      hlen = headers.length;
      len = data.length + hlen;
    }

    if (this.info && len > this.info.max_payload) {
      throw InvalidArgumentError.format("payload", "max_payload size exceeded");
    }
    this.outBytes += len;
    this.outMsgs++;

    let proto: string;
    if (hdrs) {
      if (reply) {
        proto = `HPUB ${subject} ${reply} ${hlen} ${len}\r\n`;
      } else {
        proto = `HPUB ${subject} ${hlen} ${len}\r\n`;
      }
      this.sendCommand(proto, headers, data, CRLF);
    } else {
      if (reply) {
        proto = `PUB ${subject} ${reply} ${len}\r\n`;
      } else {
        proto = `PUB ${subject} ${len}\r\n`;
      }
      this.sendCommand(proto, data, CRLF);
    }
  }

  request(r: Request): Request {
    this.initMux();
    this.muxSubscriptions.add(r);
    return r;
  }

  pubRequest(
    subject: string,
    data: Payload,
    opts: { timeout: number; headers?: MsgHdrs } & TraceOptions,
  ): Promise<Msg> {
    // the mux is closed or draining, so nothing would deliver the response
    if (this._closed || this._closing) {
      return Promise.reject(new errors.ClosedConnectionError());
    }
    if (this._draining) {
      return Promise.reject(new errors.DrainingConnectionError());
    }
    const trace = !(this.options?.noAsyncTraces || false);
    const r = new RequestOne(this.muxSubscriptions, subject, {
      timeout: opts.timeout,
    }, trace);
    this.request(r);
    try {
      this.publish(subject, data, {
        reply: `${this.muxSubscriptions.baseInbox}${r.token}`,
        headers: opts.headers,
        traceDestination: opts.traceDestination,
        traceOnly: opts.traceOnly,
      });
    } catch (err) {
      r.cancel(err as Error);
    }
    const p = Promise.race([r.timer, r.deferred]);
    p.catch(() => {
      // the caller already has the error from the race
      r.cleanup();
    });
    return p;
  }

  subscribe(s: SubscriptionImpl): Subscription {
    this.subscriptions.add(s);
    this._subunsub(s);
    return s;
  }

  _sub(s: SubscriptionImpl): void {
    if (s.queue) {
      this.sendCommand(`SUB ${s.subject} ${s.queue} ${s.sid}\r\n`);
    } else {
      this.sendCommand(`SUB ${s.subject} ${s.sid}\r\n`);
    }
  }

  _subunsub(s: SubscriptionImpl): SubscriptionImpl {
    this._sub(s);
    if (s.max) {
      this.unsubscribe(s, s.max);
    }
    return s;
  }

  unsubscribe(s: SubscriptionImpl, max?: number): void {
    this.unsub(s, max);
    if (s.max === undefined || s.received >= s.max) {
      this.subscriptions.cancel(s);
    }
  }

  unsub(s: SubscriptionImpl, max?: number): void {
    if (!s || this.isClosed()) {
      return;
    }
    if (max) {
      this.sendCommand(`UNSUB ${s.sid} ${max}\r\n`);
    } else {
      this.sendCommand(`UNSUB ${s.sid}\r\n`);
    }
    s.max = max;
  }

  resub(s: SubscriptionImpl, subject: string): void {
    if (!s || this.isClosed()) {
      return;
    }
    this.unsub(s);
    s.subject = subject;
    this.subscriptions.resub(s);
    // we don't auto-unsub here because we don't
    // really know "processed"
    this._sub(s);
  }

  flush(p?: Deferred<void>): Promise<void> {
    if (!p) {
      p = deferred<void>();
    }
    this.pongs.push(p);
    this.outbound.fill(PING_CMD);
    this.flushPending();
    return p;
  }

  sendSubscriptions(): void {
    const cmds: string[] = [];
    this.subscriptions.all().forEach((s) => {
      const sub = s;
      if (sub.queue) {
        cmds.push(`SUB ${sub.subject} ${sub.queue} ${sub.sid}${CR_LF}`);
      } else {
        cmds.push(`SUB ${sub.subject} ${sub.sid}${CR_LF}`);
      }
    });
    if (cmds.length) {
      this.transport.send(encode(cmds.join("")));
    }
  }

  async close(err?: Error): Promise<void> {
    if (this._closed || this._closing) {
      await this.closed;
      return;
    }
    this._closing = true;
    this.abortAuth();
    // concurrent close() calls wait on closed - always resolve it
    try {
      this.whyClosed = new Error("close trace").stack || "";
      this.heartbeats.cancel();
      if (this.connectError) {
        this.connectError(err);
        this.connectError = undefined;
      }
      this.muxSubscriptions.close();
      this.subscriptions.close();
      const proms = [];
      for (let i = 0; i < this.listeners.length; i++) {
        const qi = this.listeners[i];
        if (qi) {
          qi.push({ type: "close" });
          qi.stop();
          proms.push(qi.iterClosed);
        }
      }
      if (proms.length) {
        await Promise.all(proms);
      }
      // hand anything still buffered to the transport, which flushes it
      // before closing
      this.flushPending();
      // set before closing the transport, so its closed handler
      // doesn't treat this as a disconnect and reconnect
      this._closed = true;
      await this.closeTransport(err);
    } finally {
      // in case something above threw before the transport was closed
      this._closed = true;
      this.raceTimer?.cancel();
      this.dialDelay?.cancel();
      this.closed.resolve(err);
    }
  }

  // a transport may wait for pending data to drain before closing, which
  // never happens if the server stopped reading. give it a bounded time,
  // then mark it stale so it closes without waiting
  async closeTransport(err?: Error): Promise<void> {
    const t = this.transport;
    const wait = delay(this.closeTimeout);
    let closed: boolean;
    try {
      closed = await Promise.race([
        t.close(err).then(() => true),
        wait.then(() => false),
      ]);
    } finally {
      wait.cancel();
    }
    if (!closed) {
      t.stale = true;
      await t.close(err);
    }
  }

  isClosed(): boolean {
    return this._closed;
  }

  isDraining(): boolean {
    return this._draining;
  }

  async drain(): Promise<void> {
    this._draining = true;
    const subs = this.subscriptions.all();
    const promises: Promise<void>[] = [];
    subs.forEach((sub: Subscription) => {
      promises.push(sub.drain());
    });
    try {
      await Promise.allSettled(promises);
    } catch {
      // nothing we can do here
    } finally {
      this.noMorePublishing = true;
      await this.flush();
    }
    return this.close();
  }

  private flushPending() {
    if (!this.infoReceived || !this.connected) {
      return;
    }

    if (this.outbound.size()) {
      const d = this.outbound.drain();
      this.transport.send(d);
    }
  }

  private initMux(): void {
    const mux = this.subscriptions.getMux();
    if (!mux) {
      const inbox = this.muxSubscriptions.init(
        this.options.inboxPrefix,
      );
      // dot is already part of mux
      const sub = new SubscriptionImpl(this, `${inbox}*`);
      sub.callback = this.muxSubscriptions.dispatcher();
      this.subscriptions.setMux(sub);
      this.subscribe(sub);
    }
  }

  private selectServer(): ServerImpl | undefined {
    const server = this.servers.selectServer();
    if (server === undefined) {
      return undefined;
    }
    // Place in client context.
    this.server = server;
    return this.server;
  }

  getServer(): ServerImpl | undefined {
    return this.server;
  }
}

function callbackName(sub: SubscriptionImpl): string {
  const q = sub.queue ? ` (queue "${sub.queue}")` : "";
  return `subscription callback for "${sub.subject}"${q}`;
}
