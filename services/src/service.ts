/*
 * Copyright 2022-2023 The NATS Authors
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
  deferred,
  Empty,
  ensureError,
  headers,
  nanos,
  nuid,
  parseSemVer,
  QueuedIteratorImpl,
  reportCallbackError,
} from "@nats-io/nats-core/internal";
import type {
  ConnectionClosedListener,
  Deferred,
  Msg,
  MsgHdrs,
  Nanos,
  NatsConnection,
  NatsConnectionImpl,
  Payload,
  PublishOptions,
  QueuedIterator,
  RequestOptions,
  ReviverFn,
  Subscription,
} from "@nats-io/nats-core/internal";

import {
  ServiceError,
  ServiceErrorCodeHeader,
  ServiceErrorHeader,
  ServiceResponseType,
  ServiceVerb,
} from "./types.ts";

import type {
  Endpoint,
  EndpointInfo,
  EndpointOptions,
  NamedEndpointStats,
  Service,
  ServiceConfig,
  ServiceGroup,
  ServiceHandler,
  ServiceIdentity,
  ServiceInfo,
  ServiceMsg,
  ServiceStats,
} from "./types.ts";

function validateName(context: string, name = "") {
  if (name === "") {
    throw Error(`${context} name required`);
  }
  const m = validName(name);
  if (m.length) {
    throw new Error(`invalid ${context} name - ${context} name ${m}`);
  }
}

function validName(name = ""): string {
  if (!name) {
    throw Error(`name required`);
  }
  const RE = /^[-\w]+$/g;
  const m = name.match(RE);
  if (m === null) {
    for (const c of name.split("")) {
      const mm = c.match(RE);
      if (mm === null) {
        return `cannot contain '${c}'`;
      }
    }
  }
  return "";
}

/**
 * Services have common backplane subject pattern:
 *
 * `$SRV.PING|STATS|INFO` - pings or retrieves status for all services
 * `$SRV.PING|STATS|INFO.<name>` - pings or retrieves status for all services having the specified name
 * `$SRV.PING|STATS|INFO.<name>.<id>` - pings or retrieves status of a particular service
 *
 * Note that <name> and <id> are upper-cased.
 */
export const ServiceApiPrefix = "$SRV";

// oneLine joins the lines of an error description: header values cannot hold
// CR or LF
function oneLine(s: string): string {
  return s.replace(/[\r\n]+/g, " ");
}

export class ServiceMsgImpl implements ServiceMsg {
  msg: Msg;
  // the error response sent, as "code:description", counted in the endpoint
  // stats when the handler returns
  respondErr?: string;
  // counts an error response as soon as it is sent, for endpoints that have
  // no handler to return, iterators
  onError?: (err: string) => void;
  constructor(msg: Msg, onError?: (err: string) => void) {
    this.msg = msg;
    this.onError = onError;
  }

  get data(): Uint8Array {
    return this.msg.data;
  }

  get sid(): number {
    return this.msg.sid;
  }

  get subject(): string {
    return this.msg.subject;
  }

  get reply(): string {
    return this.msg.reply || "";
  }

  get headers(): MsgHdrs | undefined {
    return this.msg.headers;
  }

  respond(data?: Payload, opts?: PublishOptions): boolean {
    return this.msg.respond(data, opts);
  }

  respondRequest(
    data?: Payload,
    opts?: Partial<Omit<RequestOptions, "noMux" | "reply">>,
  ): Promise<Msg> {
    return this.msg.respondRequest(data, opts);
  }

  respondError(
    code: number,
    description: string,
    data?: Payload,
    opts?: PublishOptions,
  ): boolean {
    // a request gets at most one error response
    if (this.respondErr !== undefined) {
      return false;
    }
    opts = opts || {};
    opts.headers = opts.headers || headers();
    opts.headers?.set(ServiceErrorCodeHeader, `${code}`);
    opts.headers?.set(ServiceErrorHeader, oneLine(description));
    const ok = this.msg.respond(data, opts);
    if (ok) {
      this.respondErr = `${code}:${description}`;
      this.onError?.(this.respondErr);
    }
    return ok;
  }

  json<T = unknown>(reviver?: ReviverFn): T {
    return this.msg.json(reviver);
  }

  string(): string {
    return this.msg.string();
  }
}

export class ServiceGroupImpl implements ServiceGroup {
  subject: string;
  // undefined uses the service's queue, "" is no queue
  queue?: string;
  srv: ServiceImpl;
  constructor(parent: ServiceGroup, name = "", queue?: string) {
    if (name !== "") {
      validInternalToken("service group", name);
    }
    let root = "";
    if (parent instanceof ServiceImpl) {
      this.srv = parent as ServiceImpl;
      root = "";
    } else if (parent instanceof ServiceGroupImpl) {
      const sg = parent as ServiceGroupImpl;
      this.srv = sg.srv;
      if (queue === undefined) {
        queue = sg.queue;
      }
      root = sg.subject;
    } else {
      throw new Error("unknown ServiceGroup type");
    }
    this.subject = this.calcSubject(root, name);
    this.queue = queue;
  }

  calcSubject(root: string, name = ""): string {
    if (name === "") {
      return root;
    }
    return root !== "" ? `${root}.${name}` : name;
  }
  addEndpoint(
    name = "",
    opts?: ServiceHandler | EndpointOptions,
  ): QueuedIterator<ServiceMsg> {
    opts = opts || { subject: name } as EndpointOptions;
    const args: EndpointOptions = typeof opts === "function"
      ? { handler: opts, subject: name }
      : opts;
    validateName("endpoint", name);
    let { subject, handler, metadata, queue } = args;
    subject = subject || name;
    // each level uses its own queue if it sets one, "" included, otherwise
    // its parent's
    queue = queue ?? this.queue ?? this.srv.config.queue ?? "";
    // the same check the service queue gets, wherever the queue was set
    if (queue !== "") {
      validateName("queue", queue);
    }
    // the endpoint keeps its own copy, so changing the caller's map does not
    // change what INFO reports
    if (metadata) {
      metadata = Object.freeze({ ...metadata });
    }
    validSubjectName("endpoint subject", subject);
    subject = this.calcSubject(this.subject, subject);
    // subjects under the service's prefix ($SRV unless configured) are
    // reserved for its internal handlers; the check is on the full subject,
    // so a group named after the prefix is caught too
    const prefix = this.srv.config.prefix ?? ServiceApiPrefix;
    if (subject === prefix || subject.startsWith(`${prefix}.`)) {
      throw new Error(
        `invalid endpoint subject - ${prefix} is reserved for internal handlers`,
      );
    }

    const ne = { name, subject, queue, handler, metadata };
    return this.srv._addEndpoint(ne);
  }

  addGroup(name = "", queue?: string): ServiceGroup {
    if (queue === undefined) {
      queue = this.queue;
    }
    return new ServiceGroupImpl(this, name, queue);
  }
}

function validSubjectName(context: string, subj: string) {
  if (subj === "") {
    throw new Error(`${context} cannot be empty`);
  }
  if (subj.indexOf(" ") !== -1) {
    throw new Error(`${context} cannot contain spaces: '${subj}'`);
  }
  const tokens = subj.split(".");
  tokens.forEach((v, idx) => {
    if (v === ">" && idx !== tokens.length - 1) {
      throw new Error(`${context} cannot have internal '>': '${subj}'`);
    }
  });
}

// validPrefix checks a discovery prefix: one or more literal subject tokens
function validPrefix(prefix: string) {
  if (/\s/.test(prefix)) {
    throw new Error(`invalid prefix - prefix cannot contain whitespace`);
  }
  for (const t of prefix.split(".")) {
    if (t === "" || t === "*" || t === ">") {
      throw new Error(
        `invalid prefix - prefix must be literal subject tokens: '${prefix}'`,
      );
    }
  }
}

function validInternalToken(context: string, subj: string) {
  if (subj.indexOf(" ") !== -1) {
    throw new Error(`${context} cannot contain spaces: '${subj}'`);
  }
  const tokens = subj.split(".");
  tokens.forEach((v) => {
    if (v === ">") {
      throw new Error(`${context} name cannot contain internal '>': '${subj}'`);
    }
  });
}

type NamedEndpoint = {
  name: string;
} & Endpoint;

type ServiceSubscription<T = unknown> =
  & NamedEndpoint
  & {
    sub: Subscription;
    qi?: QueuedIterator<T>;
    stats: NamedEndpointStatsImpl;
    metadata?: Record<string, string>;
  };

// answers a $SRV request
type InternalHandler = (msg: Msg) => void | Promise<void>;

type InternalSubscription = {
  sub: Subscription;
  // settles once the subscription ended and the requests it held were answered
  loop: Promise<void>;
};

export class ServiceImpl implements Service {
  nc: NatsConnection;
  _id: string;
  config: ServiceConfig;
  handlers: ServiceSubscription[];
  internal: InternalSubscription[];
  _stopped: boolean;
  _done: Deferred<Error | null>;
  started: string;
  closeListener: ConnectionClosedListener;

  /**
   * @param verb
   * @param name
   * @param id
   * @param prefix - this is only supplied by tooling when building control subject that crosses an account
   */
  static controlSubject(
    verb: ServiceVerb,
    name = "",
    id = "",
    prefix?: string,
  ) {
    // the prefix is used as is, because it is an
    // account boundary permission
    const pre = prefix ?? ServiceApiPrefix;
    if (name === "" && id === "") {
      return `${pre}.${verb}`;
    }
    validateName("control subject name", name);
    if (id !== "") {
      validateName("control subject id", id);
      return `${pre}.${verb}.${name}.${id}`;
    }
    return `${pre}.${verb}.${name}`;
  }

  constructor(
    nc: NatsConnection,
    config: ServiceConfig = { name: "", version: "" },
  ) {
    this.nc = nc;
    this.config = Object.assign({}, config);
    if (this.config.queue === undefined) {
      this.config.queue = "q";
    }
    if (this.config.prefix === undefined) {
      this.config.prefix = ServiceApiPrefix;
    }
    validPrefix(this.config.prefix);

    // don't allow changing metadata: keep a frozen copy, so the caller's map
    // is neither frozen nor able to change what INFO reports
    if (config.metadata) {
      this.config.metadata = Object.freeze({ ...config.metadata });
    }

    // this will throw if no name
    validateName("name", this.config.name);
    if (this.config.queue) {
      validateName("queue", this.config.queue);
    }

    // this will throw if not semver
    parseSemVer(this.config.version);
    this._id = nuid.next();
    this.internal = [];
    this._done = deferred();
    this._stopped = false;
    this.handlers = [];
    this.started = new Date().toISOString();
    // initialize the stats
    this.reset();

    // close if the connection closes
    this.closeListener = {
      connectionClosedCallback: (err) => {
        this.close(err).catch();
      },
    };
    (this.nc as NatsConnectionImpl).addCloseListener(this.closeListener);
  }

  get subjects(): string[] {
    return this.handlers.map((s) => s.subject);
  }

  get id(): string {
    return this._id;
  }

  get name(): string {
    return this.config.name;
  }

  get description(): string {
    return this.config.description ?? "";
  }

  get version(): string {
    return this.config.version;
  }

  get metadata(): Record<string, string> | undefined {
    return this.config.metadata;
  }

  errorToHeader(err: Error): MsgHdrs {
    const h = headers();
    if (err instanceof ServiceError) {
      const se = err as ServiceError;
      h.set(ServiceErrorHeader, oneLine(se.message));
      h.set(ServiceErrorCodeHeader, `${se.code}`);
    } else {
      // a runtime error the handler didn't turn into a service error -
      // its details are internal, they are only in the stats
      h.set(ServiceErrorHeader, "internal error");
      h.set(ServiceErrorCodeHeader, "500");
    }
    return h;
  }

  // sends the error reply for a request that failed
  respondFailure(msg: Msg, err: Error): void {
    try {
      msg.respond(Empty, { headers: this.errorToHeader(err) });
    } catch {
      // the connection closed or is draining: no one to answer
    }
  }

  setupHandler(h: NamedEndpoint): ServiceSubscription {
    const queue = h.queue ?? this.config.queue ?? "";
    const { name, subject } = h;
    const handler = h.handler!;
    const sv = h as ServiceSubscription;
    sv.stats = new NamedEndpointStatsImpl(name, subject, queue);
    sv.queue = queue;

    // handlers are synchronous: a promise one returns is not awaited. the
    // request is counted once the handler returned: its latency, then one
    // error, the one it threw, else an error response it sent
    const callback = (err: Error | null, msg: Msg) => {
      if (err) {
        this.close(err);
        return;
      }
      const start = Date.now();
      const smsg = new ServiceMsgImpl(msg);
      try {
        handler(null, smsg);
      } catch (reason) {
        sv.stats.countLatency(start);
        // handlers can throw anything, not only errors. a service error is
        // the handler's answer, anything else is a failure in user code, it
        // is printed
        const where = handlerName(this.name, name, subject, queue, handler);
        if (!(reason instanceof ServiceError)) {
          reportCallbackError(where, reason);
        }
        const e = ensureError(where, reason);
        sv.stats.countError(e);
        // data responses may precede it, but an error response is sent once:
        // not when the handler already sent one
        if (smsg.respondErr === undefined) {
          this.respondFailure(msg, e);
        }
        return;
      }
      sv.stats.countLatency(start);
      if (smsg.respondErr !== undefined) {
        sv.stats.countError(new Error(smsg.respondErr));
      }
    };

    sv.sub = this.nc.subscribe(subject, { callback, queue });
    sv.sub.closed
      .then(() => {
        if (!this._stopped) {
          this.close(new Error(`required subscription ${h.subject} stopped`))
            .catch();
        }
      })
      .catch((err) => {
        if (!this._stopped) {
          const ne = new Error(
            `required subscription ${h.subject} errored: ${err.message}`,
          );
          ne.stack = err.stack;
          this.close(ne).catch();
        }
      });
    return sv;
  }

  info(): ServiceInfo {
    return {
      type: ServiceResponseType.INFO,
      name: this.name,
      id: this.id,
      version: this.version,
      description: this.description,
      metadata: this.metadata,
      endpoints: this.endpoints(),
    } as ServiceInfo;
  }

  endpoints(): EndpointInfo[] {
    return this.handlers.map((v) => {
      const { subject, metadata, name, queue } = v;
      return { subject, metadata, name, queue_group: queue };
    });
  }

  async stats(): Promise<ServiceStats> {
    const endpoints: NamedEndpointStats[] = [];
    for (const h of this.handlers) {
      if (typeof this.config.statsHandler === "function") {
        // user code the stats need a value from - if it fails, it is
        // printed, and the stats fail with it
        try {
          h.stats.data = await this.config.statsHandler(h);
        } catch (err) {
          const where =
            `service "${this.name}" stats handler for endpoint "${h.name}"`;
          reportCallbackError(where, err);
          throw ensureError(where, err);
        }
      }
      endpoints.push(h.stats.stats(h.qi));
    }
    return {
      type: ServiceResponseType.STATS,
      name: this.name,
      id: this.id,
      version: this.version,
      started: this.started,
      metadata: this.metadata,
      endpoints,
    };
  }

  addInternalHandler(verb: ServiceVerb, handler: InternalHandler) {
    this._doAddInternalHandler(verb, handler);
    this._doAddInternalHandler(verb, handler, this.name);
    this._doAddInternalHandler(verb, handler, this.name, this.id);
  }

  _doAddInternalHandler(
    verb: ServiceVerb,
    handler: InternalHandler,
    kind = "",
    id = "",
  ) {
    const subject = ServiceImpl.controlSubject(
      verb,
      kind,
      id,
      this.config.prefix,
    );
    // no callback: the subscription is an iterator, and its loop can await
    // the handler, one request at a time. internals don't use a queue
    const sub = this.nc.subscribe(subject);
    this.internal.push({ sub, loop: this.serveInternal(sub, handler) });
  }

  async serveInternal(
    sub: Subscription,
    handler: InternalHandler,
  ): Promise<void> {
    try {
      for await (const msg of sub) {
        try {
          await handler(msg);
        } catch (err) {
          this.respondFailure(
            msg,
            ensureError(`service "${this.name}" ${sub.getSubject()}`, err),
          );
        }
      }
      if (!this._stopped) {
        this.close(
          new Error(`required subscription ${sub.getSubject()} stopped`),
        )
          .catch();
      }
    } catch (err) {
      // the subscription failed, for example on a permissions error
      this.close(err as Error).catch();
    }
  }

  start(): Promise<Service> {
    const statsHandler = async (msg: Msg) => {
      msg.respond(JSON.stringify(await this.stats()));
    };
    const infoHandler = (msg: Msg) => {
      msg.respond(JSON.stringify(this.info()));
    };
    const ping = JSON.stringify(this.ping());
    const pingHandler = (msg: Msg) => {
      msg.respond(ping);
    };

    this.addInternalHandler(ServiceVerb.PING, pingHandler);
    this.addInternalHandler(ServiceVerb.STATS, statsHandler);
    this.addInternalHandler(ServiceVerb.INFO, infoHandler);

    // now the actual service
    this.handlers.forEach((h) => {
      const { subject } = h as Endpoint;
      if (typeof subject !== "string") {
        return;
      }
      // this is expected in cases where main subject is just
      // a root subject for multiple endpoints - user can disable
      // listening to the root endpoint, by specifying null
      if (h.handler === null) {
        return;
      }
      this.setupHandler(h as unknown as NamedEndpoint);
    });

    return Promise.resolve(this);
  }

  close(err: Error | void): Promise<null | Error> {
    if (this._stopped) {
      return this._done;
    }
    this._stopped = true;
    (this.nc as NatsConnectionImpl).removeCloseListener(this.closeListener);

    // drain each subscription; an internal one is done once its loop
    // answered the requests it held
    const closed = this.nc.isClosed();
    const subs = [...this.handlers, ...this.internal].map((h) => h.sub);
    Promise.allSettled([
      ...subs.map((sub) => closed ? Promise.resolve() : sub.drain()),
      ...this.internal.map((h) => h.loop),
    ])
      .then(() => {
        this._done.resolve(err ? err : null);
      });
    return this._done;
  }

  get stopped(): Promise<null | Error> {
    return this._done;
  }

  get isStopped(): boolean {
    return this._stopped;
  }

  stop(err?: Error): Promise<null | Error> {
    return this.close(err);
  }

  ping(): ServiceIdentity {
    return {
      type: ServiceResponseType.PING,
      name: this.name,
      id: this.id,
      version: this.version,
      metadata: this.metadata,
    };
  }

  reset(): void {
    // only the metrics reset: started stays the time the service started
    if (this.handlers) {
      for (const h of this.handlers) {
        h.stats.reset(h.qi);
      }
    }
  }

  addGroup(name: string, queue?: string): ServiceGroup {
    return new ServiceGroupImpl(this, name, queue);
  }

  addEndpoint(
    name: string,
    handler?: ServiceHandler | EndpointOptions,
  ): QueuedIterator<ServiceMsg> {
    const sg = new ServiceGroupImpl(this);
    return sg.addEndpoint(name, handler);
  }

  _addEndpoint(
    e: NamedEndpoint,
  ): QueuedIterator<ServiceMsg> {
    const qi = new QueuedIteratorImpl<ServiceMsg>();
    qi.profile = true;
    qi.noIterator = typeof e.handler === "function";
    if (!qi.noIterator) {
      e.handler = (err, msg): void => {
        err ? this.stop(err).catch() : qi.push(
          new ServiceMsgImpl(msg, (e) => ss.stats.countError(new Error(e))),
        );
      };
      // close the service if the iterator closes
      qi.iterClosed.then(() => {
        this.close().catch();
      });
    }
    // track the iterator for stats
    const ss = this.setupHandler(e);
    ss.sub.closed.then((err) => {
      err ? this.stop(err) : qi.stop();
    });
    ss.qi = qi;
    this.handlers.push(ss);
    return qi;
  }
}

class NamedEndpointStatsImpl implements NamedEndpointStats {
  name: string;
  subject: string;
  average_processing_time: Nanos;
  num_requests: number;
  processing_time: Nanos;
  num_errors: number;
  // "" when no error was counted, so STATS always carries the field
  last_error: string;
  data?: unknown;
  metadata?: Record<string, string>;
  queue: string;

  constructor(name: string, subject: string, queue = "") {
    this.name = name;
    this.subject = subject;
    this.average_processing_time = 0;
    this.num_errors = 0;
    this.last_error = "";
    this.num_requests = 0;
    this.processing_time = 0;
    this.queue = queue;
  }
  reset(qi?: QueuedIterator<unknown>) {
    this.num_requests = 0;
    this.processing_time = 0;
    this.average_processing_time = 0;
    this.num_errors = 0;
    this.last_error = "";
    this.data = undefined;
    const qii = qi as QueuedIteratorImpl<unknown>;
    if (qii) {
      qii.time = 0;
      qii.processed = 0;
    }
  }
  countLatency(start: number) {
    this.num_requests++;
    this.processing_time += nanos(Date.now() - start);
    // whole nanoseconds, truncated as integer division would
    this.average_processing_time = Math.trunc(
      this.processing_time / this.num_requests,
    );
  }
  countError(err: Error): void {
    this.num_errors++;
    this.last_error = err.message;
  }

  _stats(): NamedEndpointStats {
    const {
      name,
      subject,
      average_processing_time,
      num_errors,
      num_requests,
      processing_time,
      last_error,
      data,
      queue,
    } = this;
    return {
      name,
      subject,
      average_processing_time,
      num_errors,
      num_requests,
      processing_time,
      last_error,
      data,
      queue_group: queue,
    };
  }

  stats(qi?: QueuedIterator<unknown>): NamedEndpointStats {
    const qii = qi as QueuedIteratorImpl<unknown>;
    if (qii?.noIterator === false) {
      // grab stats in the iterator
      this.processing_time = nanos(qii.time);
      this.num_requests = qii.processed;
      this.average_processing_time =
        this.processing_time > 0 && this.num_requests > 0
          ? Math.trunc(this.processing_time / this.num_requests)
          : 0;
    }
    return this._stats();
  }
}

// names an endpoint's handler when it fails
function handlerName(
  service: string,
  name: string,
  subject: string,
  queue: string,
  handler: ServiceHandler,
): string {
  const q = queue ? `, queue "${queue}"` : "";
  const fn = handler.name ? ` ${handler.name}` : "";
  return `service "${service}" endpoint "${name}" (${subject}${q}) handler${fn}`;
}
