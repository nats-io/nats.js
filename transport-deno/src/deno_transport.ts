/*
 * Copyright 2020-2024 The NATS Authors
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

import {
  checkOptions,
  checkUnsupportedOption,
  DataBuffer,
  debugFrame,
  deferred,
  Empty,
  errors,
  extractProtocolMessage,
  INFO,
  protoLen,
  stripTrailingDot,
  tlsUpgradeError,
} from "@nats-io/nats-core/internal";

import type {
  ConnectionOptions,
  Deferred,
  ServerInfo,
  TlsOptions,
  Transport,
} from "@nats-io/nats-core/internal";

import { writeAll } from "@std/io";
import { version } from "./version.ts";

const VERSION = version;
const LANG = "nats.deno";

const ReadBufferSize = 1024 * 256;

export class DenoTransport implements Transport {
  version: string = VERSION;
  lang: string = LANG;
  closeError?: Error;
  stale?: boolean;
  tlsUpgraded = false;
  private options!: ConnectionOptions;
  private buf: Uint8Array;
  private encrypted = false;
  private done = false;
  private closedNotification: Deferred<void | Error> = deferred();
  private conn!: Deno.TcpConn | Deno.TlsConn;
  private frames: Array<Uint8Array>;
  private pendingWrite: Promise<void> | null;

  constructor() {
    this.buf = new Uint8Array(ReadBufferSize);
    this.frames = [];
    this.pendingWrite = null;
  }

  async connect(
    hp: { hostname: string; port: number; tlsName: string },
    options: ConnectionOptions,
  ) {
    this.options = options;

    const { tls } = this.options;
    const handshakeFirst = tls?.handshakeFirst === true;

    try {
      this.conn = await Deno.connect(hp);
      // Don't hold a small write behind the delayed ACK for a previous one.
      this.conn.setNoDelay(true);
      if (handshakeFirst === true) {
        // start tls before reading anything, so the name
        // verified is the inherited tls name or the host, not the address
        await this.startTLS(
          stripTrailingDot(hp.tlsName ? hp.tlsName : hp.hostname),
        );
      }
      if (this.done) {
        this.conn.close();
      }
      const info = await this.peekInfo();
      checkOptions(info, this.options);
      const { tls_required, tls_available: tlsAvailable } = info;
      // tls: null never uses tls, so a server that requires it is refused
      // before anything is sent
      if (options.tls === null && !!tls_required) {
        throw new errors.ConnectionError(
          "client disabled tls ('tls: null'), but server requires tls",
        );
      }
      // tls option makes tls mandatory
      const tlsRequired = !!tls_required || !!options.tls;
      const desired = tlsAvailable === true && options.tls !== null;
      if (!handshakeFirst && (tlsRequired || desired)) {
        // only the plaintext info line is kept across the upgrade
        const dropped = this.buf.subarray(protoLen(this.buf));
        this.buf = this.buf.slice(0, protoLen(this.buf));
        this.tlsUpgraded = true;
        const tlsn = stripTrailingDot(hp.tlsName ? hp.tlsName : hp.hostname);
        try {
          await this.startTLS(tlsn);
        } catch (err) {
          throw tlsUpgradeError(err as Error, dropped);
        }
      }
      if (this.done) {
        this.conn.close();
      }
      if (tlsRequired && !this.encrypted) {
        throw errors.InvalidArgumentError.format(
          "tls",
          "is not available on this server",
        );
      }
    } catch (err) {
      this.conn?.close();
      // already a connection error, it may quote server text that must
      // stay as it was sent
      if (err instanceof errors.ConnectionError) {
        throw err;
      }
      const _err = err as Error;
      throw new errors.ConnectionError(_err.message.toLowerCase(), {
        cause: err,
      });
    }
  }

  get isClosed(): boolean {
    return this.done;
  }

  async peekInfo(): Promise<ServerInfo> {
    const inbound = new DataBuffer();
    let pm: string;
    while (true) {
      const c = await this.conn.read(this.buf);
      if (c === null) {
        // EOF
        throw new Error("socket closed while expecting INFO");
      } else if (c) {
        const frame = this.buf.subarray(0, c);
        debugFrame(this.options, ">", frame);
        inbound.fill(frame);
        const raw = inbound.peek();
        pm = extractProtocolMessage(raw);
        if (pm !== "") {
          break;
        }
      }
    }
    // reset the buffer to previously read, so the client
    // can validate the info matches the connection
    this.buf = new Uint8Array(inbound.drain());
    // expecting the info protocol
    const m = INFO.exec(pm);
    if (!m) {
      throw new Error("unexpected response from server");
    }
    return JSON.parse(m[1]) as ServerInfo;
  }

  async loadTlsOptions(hostname: string): Promise<Deno.StartTlsOptions> {
    const tls = this.options && this.options.tls
      ? this.options.tls
      : {} as TlsOptions;

    // these options are not available in Deno
    checkUnsupportedOption("tls.ca", tls.ca);
    checkUnsupportedOption("tls.cert", tls.cert);
    checkUnsupportedOption("tls.certFile", tls.certFile);
    checkUnsupportedOption("tls.key", tls.key);
    checkUnsupportedOption("tls.keyFile", tls.keyFile);

    const sto = { hostname } as Deno.StartTlsOptions;
    if (tls.caFile) {
      const ca = await Deno.readTextFile(tls.caFile);
      sto.caCerts = [ca];
    }
    return sto;
  }

  async startTLS(hostname: string): Promise<void> {
    const sto = await (this.loadTlsOptions(hostname));
    this.conn = await Deno.startTls(
      //@ts-ignore: just the conn
      this.conn as Deno.TcpConn,
      sto,
    );
    // this is necessary because the startTls process doesn't
    // reject a bad certificate, however the next write will.
    // to identify this as the error, we force it
    await this.conn.write(Empty);
    this.encrypted = true;
  }

  async *[Symbol.asyncIterator](): AsyncIterableIterator<Uint8Array> {
    let reason: Error | undefined;
    // yield what we initially read
    yield this.buf;

    while (!this.done) {
      try {
        this.buf = new Uint8Array(ReadBufferSize);
        const c = await this.conn.read(this.buf);
        if (c === null) {
          break;
        }
        if (c) {
          const frame = this.buf.subarray(0, c);
          debugFrame(this.options, ">", frame);
          yield frame;
        }
      } catch (err) {
        reason = err as Error;
        break;
      }
    }
    this._closed(reason).then().catch();
  }

  maybeWriteFrame(): void {
    if (this.pendingWrite) {
      return;
    }

    const frame = this.frames.shift();
    if (!frame) {
      return;
    }
    this.pendingWrite = writeAll(this.conn, frame).then(() => {
      this.pendingWrite = null;
      this.maybeWriteFrame();
    }).then(() => {
      debugFrame(this.options, "<", frame);
    }).catch((err) => {
      debugFrame(this.options, "<", frame, err);
    });
  }

  send(frame: Uint8Array): void {
    // if we are closed, don't do anything
    if (this.done) {
      return;
    }
    // push the frame
    this.frames.push(frame);
    this.maybeWriteFrame();
  }

  isEncrypted(): boolean {
    return this.encrypted;
  }

  close(err?: Error): Promise<void> {
    return this._closed(err, false);
  }

  disconnect() {
    this._closed(undefined, true)
      .then().catch();
  }

  async _closed(err?: Error, internal = true): Promise<void> {
    if (this.done) {
      // it is possible for close to be called before the connection
      // ever happens or after the protocol requested a close (async connection/upgrade)
      // so even if we already cleaned up, attempt to close the connection
      try {
        this.conn?.close();
      } catch (_err) {
        // ignored
      }
      return;
    }
    this.done = true;
    this.closeError = err;
    // a client close() flushes pending data, unless the connection failed.
    // a disconnect (stale, forced reconnect, errors) doesn't - callers that
    // care can flush first. a stale connection may never drain, so don't
    // wait on it
    if (!err && !internal && !this.stale) {
      try {
        // this is a noop but gives us a place to hang
        // a close and ensure that we sent all before closing
        // we wait for the operation to fail or succeed
        this.frames.push(Empty);
        this.maybeWriteFrame();
        // each write starts the next frame's write when it completes, so
        // wait until no new write follows (a failed write leaves it set).
        // this relies on maybeWriteFrame() clearing pendingWrite only on
        // success and replacing it with the next write in the same callback
        let p = this.pendingWrite;
        while (p) {
          await p;
          if (p === this.pendingWrite) {
            break;
          }
          p = this.pendingWrite;
        }
      } catch (err) {
        if (this.options.debug === true) {
          console.log("transport close terminated with an error", err);
        }
      }
    }
    try {
      this.conn?.close();
    } catch (_err) {
      // ignored
    }

    if (internal) {
      this.closedNotification.resolve(err);
    }
  }

  closed(): Promise<void | Error> {
    return this.closedNotification;
  }

  discard() {
    // ignored - this is not required, as there's no throttling
  }
}

export async function denoResolveHost(s: string): Promise<string[]> {
  const a = Deno.resolveDns(s, "A");
  const aaaa = Deno.resolveDns(s, "AAAA");
  const ips: string[] = [];
  const w = await Promise.allSettled([a, aaaa]);
  if (w[0].status === "fulfilled") {
    ips.push(...w[0].value);
  }
  if (w[1].status === "fulfilled") {
    ips.push(...w[1].value);
  }
  if (ips.length === 0) {
    ips.push(s);
  }
  return ips;
}
