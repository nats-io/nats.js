/*
 * Copyright 2023-2026 The NATS Authors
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

import type {
  MsgHdrs,
  Nanos,
  Payload,
  QueuedIterator,
  RequestOptions,
  ReviverFn,
  WithRequired,
} from "@nats-io/nats-core";

import type {
  ConsumerCreateOptions,
  DeliverPolicy,
  DirectLastFor,
  PrioritizedOptions,
  PullOptions,
  ReplayPolicy,
} from "./jsapi_types.ts";

import type {
  ConsumerConfig,
  ConsumerInfo,
  ConsumerResetResponse,
  ConsumerUpdateConfig,
  DirectBatchOptions,
  DirectMsgRequest,
  JetStreamAccountStats,
  MsgRequest,
  OverflowOptions,
  PurgeOpts,
  PurgeResponse,
  StreamAlternate,
  StreamConfig,
  StreamInfo,
  StreamInfoRequestOptions,
  StreamUpdateConfig,
} from "./jsapi_types.ts";
import type { JsMsg } from "./jsmsg.ts";

export type JetStreamOptions = {
  /**
   * Prefix required to interact with JetStream. Must match
   * server configuration.
   */
  apiPrefix?: string;
  /**
   * Number of milliseconds to wait for a JetStream API request.
   * @default ConnectionOptions.timeout
   * @see ConnectionOptions.timeout
   */
  timeout?: number;
  /**
   * Name of the JetStream domain. This value automatically modifies
   * the default JetStream apiPrefix.
   */
  domain?: string;

  /**
   * Watcher prefix for inbox subscriptions - these are used for watchers
   * and push consumers. If not set, it uses ConnectionOptions#inboxPrefix
   */
  watcherPrefix?: string;
};

export type JetStreamManagerOptions = JetStreamOptions & {
  /**
   * Allows disabling a check on the account for JetStream enablement see
   * {@link JetStreamManager.getAccountInfo()}.
   */
  checkAPI?: boolean;
  /**
   * @ignore
   * Send the `Nats-Required-Api-Level` header on stream/consumer create/update
   * requests when the supplied config uses fields that require a minimum
   * server API level (per ADR-44). Server rejects with `api level not supported`
   * if its level is lower, instead of silently dropping unknown fields.
   */
  sendRequiredApiLevel?: boolean;
};

/**
 * The response returned by the JetStream server when a message is added to a stream.
 */
export type PubAck = {
  /**
   * The name of the stream
   */
  stream: string;
  /**
   * The domain of the JetStream
   */
  domain?: string;
  /**
   * The sequence number of the message as stored in JetStream
   */
  seq: number;
  /**
   * True if the message is a duplicate
   */
  duplicate: boolean;
};

/**
 * Predefined cron-like schedule aliases.
 * Requires server v2.14.0+.
 */
export type PredefinedSchedule =
  | "@yearly"
  | "@annually"
  | "@monthly"
  | "@weekly"
  | "@daily"
  | "@midnight"
  | "@hourly";

/**
 * Typed schedule specification. Converted to the appropriate
 * `Nats-Schedule` header value at publish time.
 *
 * - `at`: single-shot fire at the given instant. Server v2.12.0+.
 * - `every`: repeat at a fixed interval. Minimum 1s. Server v2.14.0+.
 * - `cron`: 6-field cron expression (`sec min hr dom mon dow`). Server v2.14.0+.
 * - `predefined`: named cron alias. Server v2.14.0+.
 */
export type ScheduleSpec =
  | { at: Date | string }
  | { every: string }
  | { cron: string }
  | { predefined: PredefinedSchedule };

export type ScheduleOptions = {
  /**
   * The schedule specification.
   *
   * Accepts:
   * - {@link ScheduleSpec} - typed builder (preferred).
   * - `Date` - convenience for single-shot `@at <iso>`.
   * - `string` - raw header value (e.g. `"@every 1s"`, `"0 0 5 * * *"`,
   *   `"@at 2026-01-01T00:00:00Z"`).
   *
   * Server support per format:
   * - `@at` - v2.12.0+
   * - `@every`, cron, predefined, timezone - v2.14.0+
   */
  specification: string | Date | ScheduleSpec;

  /**
   * The subject the message will be delivered to
   */
  target: string;
  /**
   * Instructs the schedule to read the last message on the given subject and publish. If the subject is empty, nothing is published. Wildcards are NOT supported.
   */
  source?: string;
  /**
   * Sets a message TTL if the stream supports per-message TTL.
   */
  ttl?: string;
  /**
   * IANA timezone name (e.g. `"America/Denver"`). Applies to cron and
   * predefined schedules only. Requires server v2.14.0+.
   */
  timezone?: string;
  /**
   * Per-subject rollup behavior on the target stream. Only `"sub"` is
   * defined. Requires server v2.14.0+.
   */
  rollup?: "sub";
};

/**
 * StreamExpectations are used implement some assertions before adding a message
 * to the stream.
 */
export type StreamExpectations = {
  /**
   * The expected last msgID of the last message received by the stream.
   */
  lastMsgID: string;
  /**
   * The expected stream capturing the message
   */
  streamName: string;
  /**
   * The expected last sequence on the stream.
   */
  lastSequence: number;
  /**
   * The expected last sequence on the stream for a message with this subject
   */
  lastSubjectSequence: number;
  /**
   * This option is used in conjunction with {@link lastSubjectSequence}. It enables a
   * constraint on the sequence to be based on the specified subject (which can
   * have wildcards) rather than the subject of the message being published.
   *
   * Here's an example set of sequences for specific subjects:
   *
   * ┌─────────┬────────┐
   * │ subj    │ Seq    │
   * ├─────────┼────────┤
   * │ a.1.foo │ 1      │
   * │ a.1.bar │ 6      │
   * │ a.2.foo │ 3      │
   * │ a.3.bar │ 4      │
   * │ a.1.baz │ 5      │
   * │ a.2.baz │ 7      │
   * └─────────┴────────┘
   *
   *  The LastSubjectSequenceSubject for wildcards in the last token
   *  Are evaluated for to the largest sequence matching the subject:
   * ┌────────────────────┬────────┐
   * | Last Subj Seq Subj | Seq    |
   * ├────────────────────┼────────┤
   * │ a.1.*              │ 6      │
   * │ a.2.*              │ 7      │
   * │ a.3.*              │ 4      │
   * └────────────────────┴────────┘
   */
  lastSubjectSequenceSubject: string;

  /**
   * The expected last sequence on the stream for a message with this subject
   * and this value.
   */
  lastSubjectSequenceValue: number;
};

/**
 * Options for messages published to JetStream
 */
export type JetStreamPublishOptions = {
  /**
   * A string identifier used to detect duplicate published messages.
   * If the msgID is reused within the stream's `duplicate_window`,
   * the message will be rejected by the stream, and the {@link PubAck} will
   * mark it as a `duplicate`.
   */
  msgID: string;
  /**
   * The number of milliseconds to wait for the PubAck
   */
  timeout: number;
  /**
   * Headers associated with the message. You can create an instance of
   * MsgHdrs with the headers() function.
   */
  headers: MsgHdrs;
  /**
   * Set of constraints that when specified are verified by the server.
   * If the constraint(s) doesn't match, the server will reject the message.
   * These settings allow you to implement deduplication and consistency
   * strategies.
   */
  expect: Partial<StreamExpectations>;

  /**
   * Sets {@link PubHeaders.MessageTTL} this only applies to streams that enable
   * `StreamConfig.allow_msg_ttl`. The format of this value is "1s" or "1h",
   * etc, or a plain number interpreted as the number of seconds.
   */
  ttl?: string;

  /**
   * Continue to attempt to publish if the publish fails due to a no responders error.
   * Default is 1.
   */
  retries?: number;

  /**
   * Specifies the schedule for the message.
   */
  schedule?: ScheduleOptions;

  /**
   * Atomically cancels a schedule as part of this publish. The published
   * message lands on its normal subject; the named schedule is removed
   * server-side in the same operation.
   *
   * The publish subject MUST NOT equal {@link ScheduleCancellation.scheduleSubject}
   * (the server would purge the cancellation message itself).
   *
   * Combine with {@link StreamExpectations.lastSubjectSequence} +
   * {@link StreamExpectations.lastSubjectSequenceSubject} to make the cancel
   * conditional on the schedule still existing at a given sequence.
   *
   * Requires server v2.14.0+.
   */
  cancelSchedule?: ScheduleCancellation;
};

/**
 * Atomically cancel a schedule as part of a publish. See
 * {@link JetStreamPublishOptions.cancelSchedule}.
 */
export type ScheduleCancellation = {
  /**
   * Subject of the schedule to cancel. Sent as the `Nats-Scheduler` header.
   */
  scheduleSubject: string;
};

/**
 * A type that reports via a promise when an object such as a connection
 * or subscription closes.
 */
export type Closed = {
  /**
   * A promise that when resolves, indicates that the object is closed.
   */
  closed: Promise<void>;
};

export type Destroyable = {
  /**
   * Destroys a resource on the server. Returns a promise that resolves to true
   * whene the operation has been completed
   */
  destroy(): Promise<void>;
};

/**
 * A generic type for listing. Returns a promise with typed list.
 */
export type Lister<T> = {
  [Symbol.asyncIterator](): AsyncIterator<T>;

  next(): Promise<T[]>;
};

export type ListerFieldFilter<T> = (v: unknown) => T[];

export type StreamAPI = {
  /**
   * Returns the information about the specified stream
   * @param stream
   * @param opts
   */
  info(
    stream: string,
    opts?: Partial<StreamInfoRequestOptions>,
  ): Promise<StreamInfo>;

  /**
   * Adds a new stream with the specified stream configuration.
   * @param cfg
   */
  add(cfg: WithRequired<Partial<StreamConfig>, "name">): Promise<StreamInfo>;

  /**
   * Updates the stream configuration for the specified stream.
   * @param name
   * @param cfg
   */
  update(name: string, cfg: Partial<StreamUpdateConfig>): Promise<StreamInfo>;

  /**
   * Purges messages from a stream that match the specified purge options.
   * @param stream
   * @param opts
   */
  purge(stream: string, opts?: PurgeOpts): Promise<PurgeResponse>;

  /**
   * Deletes the specified stream
   * @param stream
   */
  delete(stream: string): Promise<boolean>;

  /**
   * Lists all streams stored by JetStream
   * @param subject - only return streams that include the specified subject
   */
  list(subject?: string): Lister<StreamInfo>;

  /**
   * Deletes the specified message sequence from the stream
   * @param stream
   * @param seq
   * @param erase - erase the message - by default true
   */
  deleteMessage(stream: string, seq: number, erase?: boolean): Promise<boolean>;

  /**
   * Retrieves the message matching the specified query. Messages can be
   * retrieved by sequence number or by last sequence matching a subject.
   * @param stream
   * @param query
   */
  getMessage(stream: string, query: MsgRequest): Promise<StoredMsg | null>;

  /**
   * Find the stream that stores the specified subject.
   * @param subject
   */
  find(subject: string): Promise<string>;

  /**
   * Return a Lister of stream names
   * @param subject - if specified, the results are filtered to streams that contain the
   *  subject (can be wildcarded)
   */
  names(subject?: string): Lister<string>;

  /**
   * Returns a Stream object
   * @param name
   */
  get(name: string): Promise<Stream>;
};

export type ConsumerAPI = {
  /**
   * Returns the ConsumerInfo for the specified consumer in the specified stream.
   * @param stream
   * @param consumer
   */
  info(stream: string, consumer: string): Promise<ConsumerInfo>;

  /**
   * Adds a new consumer to the specified stream with the specified consumer options.
   * @param stream
   * @param cfg
   * @param opts
   */
  add(
    stream: string,
    cfg: Partial<ConsumerConfig>,
    opts?: ConsumerCreateOptions,
  ): Promise<ConsumerInfo>;

  /**
   * Adds the consumer if it does not exist, or updates it in place if it
   * does. The full configuration provided is sent to the server, which decides
   * whether to create or update.
   * @param stream
   * @param cfg
   * @param opts
   */
  addOrUpdate(
    stream: string,
    cfg: Partial<ConsumerConfig>,
    opts?: ConsumerCreateOptions,
  ): Promise<ConsumerInfo>;

  /**
   * Updates the consumer configuration for the specified consumer on the specified
   * stream that has the specified durable name. The update is applied to the
   * consumer's current configuration, so fields that are not set keep their
   * values. Setting either `filter_subject` or `filter_subjects` replaces the
   * consumer's filter, whichever of the two it had.
   * @param stream
   * @param durable
   * @param cfg
   */
  update(
    stream: string,
    durable: string,
    cfg: Partial<ConsumerUpdateConfig>,
  ): Promise<ConsumerInfo>;

  /**
   * Deletes the specified consumer name/durable from the specified stream.
   * @param stream
   * @param consumer
   */
  delete(stream: string, consumer: string): Promise<boolean>;

  /**
   * Lists all the consumers on the specified streams
   * @param stream
   */
  list(stream: string): Lister<ConsumerInfo>;

  /**
   * Pauses the consumer until the specified Date
   * @param stream
   * @param name
   * @param until
   */
  pause(
    stream: string,
    name: string,
    until?: Date,
  ): Promise<{ paused: boolean; pause_until?: string }>;

  /**
   * Resumes a paused Consumer, returning whether it is
   * paused and when it will resume.
   * @param stream
   * @param name
   */
  resume(
    stream: string,
    name: string,
  ): Promise<{ paused: boolean; pause_until?: string }>;

  /**
   * Unpins the currently pinned consumer.
   * @param stream
   * @param name
   * @param group
   */
  unpin(stream: string, name: string, group: string): Promise<void>;

  /**
   * Resets the consumer's delivery state without deleting and recreating
   * it. If `seq` is provided, the next message delivered will have a
   * stream sequence >= seq. If omitted, state is reset but the ack floor
   * stream sequence is preserved.
   *
   * Requires server v2.14.0+. Only allowed on consumers configured with
   * `DeliverPolicy=all`, `by_start_sequence`, or `by_start_time`. See
   * ADR-60.
   *
   * @param stream
   * @param name
   * @param seq optional stream sequence to reset to
   */
  reset(
    stream: string,
    name: string,
    seq?: number,
  ): Promise<ConsumerResetResponse>;
};

/**
 * The API for interacting with JetStream resources
 */
export type JetStreamManager = {
  /**
   * JetStream API to interact with Consumers
   */
  consumers: ConsumerAPI;
  /**
   * JetStream API to interact with Streams
   */
  streams: StreamAPI;
  /**
   * API for accessing messages in a stream without using a Consumer.
   * This API can retrieve values from any of the stream replicas,
   * which means that it may not reflect inflight changes to the stream.
   * Direct APIs require the stream to have the `direct` option
   * enabled.
   */
  direct: DirectStreamAPI;

  /**
   * Returns JetStreamAccountStats for the current client account.
   */
  getAccountInfo(): Promise<JetStreamAccountStats>;

  /**
   * Returns an async iteartor
   */
  advisories(): AsyncIterable<Advisory>;

  /**
   * Returns the {@link JetStreamOptions} used to create this
   * JetStreamManager
   */
  getOptions(): JetStreamOptions;

  /**
   * Returns a {@link JetStreamClient} created using the same
   * options as this JetStreamManager
   */
  jetstream(): JetStreamClient;
};

export type Ordered = {
  ordered: true;
};
export type PushConsumerOptions =
  & ConsumeCallback
  & AbortOnMissingResource;

export type NextOptions = Expires & Bind;

export type ConsumeBytes =
  & MaxBytes
  & Partial<MaxMessages>
  & Partial<ThresholdBytes>
  & Expires
  & IdleHeartbeat
  & ConsumeCallback
  & AbortOnMissingResource
  & Bind
  & Partial<OverflowOptions>
  & Partial<PrioritizedOptions>;

export type ConsumeMessages =
  & Partial<MaxMessages>
  & Partial<ThresholdMessages>
  & Expires
  & IdleHeartbeat
  & ConsumeCallback
  & AbortOnMissingResource
  & Bind
  & Partial<OverflowOptions>
  & Partial<PrioritizedOptions>;

export type ConsumeOptions =
  | ConsumeBytes
  | ConsumeMessages;
/**
 * Options for fetching bytes
 */
export type FetchBytes =
  & MaxBytes
  & Partial<MaxMessages>
  & Expires
  & IdleHeartbeat
  & Bind
  & Partial<OverflowOptions>
  & Partial<PrioritizedOptions>;
/**
 * Options for fetching messages
 */
export type FetchMessages =
  & Partial<MaxMessages>
  & Expires
  & IdleHeartbeat
  & Bind
  & Partial<OverflowOptions>
  & Partial<PrioritizedOptions>;

export type FetchOptions = FetchBytes | FetchMessages;
export type PullConsumerOptions = FetchOptions | ConsumeOptions;
export type MaxMessages = {
  /**
   * Maximum number of messages to retrieve.
   * @default 100 messages
   */
  max_messages: number;
};
export type MaxBytes = {
  /**
   * Maximum number of bytes to retrieve - note request must fit the entire message
   * to be honored (this includes, subject, headers, etc). Partial messages are not
   * supported.
   */
  max_bytes: number;
};
export type ThresholdMessages = {
  /**
   * Threshold message count on which the client will auto-trigger additional requests
   * from the server. This is only applicable to `consume`.
   * @default  75% of {@link MaxMessages}.
   */
  threshold_messages: number;
};
export type ThresholdBytes = {
  /**
   * Threshold bytes on which the client auto-triggers additional message requests
   * from the server. This is only applicable to `consume`.
   * @default 75% of {@link MaxBytes}.
   */
  threshold_bytes: number;
};
export type Expires = {
  /**
   * Number of milliseconds to wait for messages before issuing another request.
   * Note this value shouldn't be set by the user, as the default provides proper behavior.
   * A low value will stress the server.
   *
   * The minimum value is 1000 (1s).
   * @default 30_000 (30s)
   */
  expires?: number;
};

export type Bind = {
  /**
   * If set to true the client will not try to check on its consumer by issuing consumer info
   * requests. This means that the client may not report consumer not found, etc., and will simply
   * fail request for messages due to missed heartbeats. This option is exclusive of abort_on_missing_resource.
   *
   * This option is not valid on ordered consumers.
   */
  bind?: boolean;
};
export type AbortOnMissingResource = {
  /**
   * If true, consume will abort if the stream or consumer is not found. Default is to recover
   * once the stream/consumer is restored. This option is exclusive of bind.
   */
  abort_on_missing_resource?: boolean;
};
export type IdleHeartbeat = {
  /**
   * Number of milliseconds to wait for a server heartbeat when not actively receiving
   * messages. When two or more heartbeats are missed in a row, the consumer will emit
   * a notification. Note this value shouldn't be set by the user, as the default provides
   * the proper behavior. A low value will stress the server.
   */
  idle_heartbeat?: number;
};

export type ConsumerCallbackFn = (r: JsMsg) => void | Promise<never>;
export type ConsumeCallback = {
  /**
   * Process messages using a callback instead of an iterator. Note that when using callbacks,
   * the callback cannot be async. If you must use async functionality, process messages
   * using an iterator.
   */
  callback?: ConsumerCallbackFn;
};

/**
 * ConsumerNotifications are informational notifications emitted by ConsumerMessages
 * that may be of interest to a client.
 */
export type ConsumerNotification =
  | HeartbeatsMissed
  | ConsumerNotFound
  | StreamNotFound
  | ConsumerDeleted
  | OrderedConsumerRecreated
  | ExceededLimits
  | Debug
  | Discard
  | Reset
  | Next
  | Heartbeat
  | FlowControl
  | NoResponders
  | ConsumerPinned
  | ConsumerUnpinned;

/**
 * Notification that heartbeats were missed. This notification is informational.
 * The `data` portion of the status, is a number indicating the number of missed heartbeats.
 * Note that when a client disconnects, heartbeat tracking is paused while
 * the client is disconnected.
 */
export type HeartbeatsMissed = {
  type: "heartbeats_missed";
  count: number;
};
/**
 * Notification that the consumer was not found. Consumers that were accessible at
 * least once, will be retried for more messages regardless of the not being found
 * or timeouts etc. This notification includes a count of consecutive attempts to
 * find the consumer. Note that if you get this notification possibly your code should
 * attempt to recreate the consumer. Note that this notification is only informational
 * for ordered consumers, as the consumer will be created in those cases automatically.
 */
export type ConsumerNotFound = {
  type: "consumer_not_found";
  name: string;
  stream: string;
  count: number;
};
/**
 * Notification that the stream was not found. Consumers were accessible at least once,
 * will be retried for more messages regardless of the not being found
 * or timeouts etc. This notification includes a count of consecutive attempts to
 * find the consumer. Note that if you get this notification possibly your code should
 * attempt to recreate the consumer. Note that this notification is only informational
 * for ordered consumers, as the consumer will be created in those cases automatically.
 */
export type StreamNotFound = {
  type: "stream_not_found";
  name: string;
  consumerCreateFails?: number;
};
/**
 * Notification that the consumer was deleted. This notification
 * means the consumer will not get messages unless it is recreated. The client
 * will continue to attempt to pull messages. Ordered consumer will recreate it.
 */
export type ConsumerDeleted = {
  type: "consumer_deleted";
  code: number;
  description: string;
};
/**
 * Notification that a JetStream request didn't get a response due to a timeout
 * or JetStream not being available.
 */
export type NoResponders = {
  type: "no_responders";
  code: number;
};

/**
 * This notification is specific of ordered consumers and will be notified whenever
 * the consumer is recreated. The argument is the name of the newly created consumer.
 */
export type OrderedConsumerRecreated = {
  type: "ordered_consumer_recreated";
  name: string;
};
/**
 * This notification is specific to pull consumers and will be notified whenever
 * the pull request exceeds some limit such as maxwaiting, maxrequestbatch, etc.
 * The data component has the code (409) and the message from the server.
 */
export type ExceededLimits = {
  type: "exceeded_limits";
  code: number;
  description: string;
};
/**
 * DebugEvents are effectively statuses returned by the server that were ignored
 * by the client. The `code` and `description` indicate the server specified code and description.
 */
export type Debug = {
  type: "debug";
  code: number;
  description: string;
};
/**
 * Requests for messages can be terminated by the server, these notifications
 * provide information on the number of messages and/or bytes that couldn't
 * be satisfied by the consumer request.
 */
export type Discard = {
  type: "discard";
  messagesLeft: number;
  bytesLeft: number;
};
/**
 * Notifies that the current consumer will be reset
 */
export type Reset = {
  type: "reset";
  name: string;
};
/**
 * Notifies whenever there's a request for additional messages from the server.
 * This notification telegraphs the request options, which should be treated as
 * read-only. This notification is only useful for debugging. Data is PullOptions.
 */
export type Next = {
  type: "next";
  options: PullOptions;
};
/**
 * Notifies that the client received a server-side heartbeat. The payload the data
 * portion has the format `{natsLastConsumer: number, natsLastStream: number}`;
 */
export type Heartbeat = {
  type: "heartbeat";
  lastConsumerSequence: number;
  lastStreamSequence: number;
  /**
   * True if the server reported the consumer as stalled waiting on flow control
   */
  stalled?: boolean;
};
/**
 * Notifies that the client received a server-side flow control message.
 * The data is null.
 */
export type FlowControl = {
  type: "flow_control";
};

export type ConsumerPinned = {
  type: "consumer_pinned";
  id: string;
};

export type ConsumerUnpinned = {
  type: "consumer_unpinned";
};

export type PushConsumer =
  & InfoableConsumer
  & DeleteableConsumer
  & ConsumerKind
  & {
    consume(opts?: PushConsumerOptions): Promise<ConsumerMessages>;
  };

export type ConsumerKind = {
  isPullConsumer(): boolean;
  isPushConsumer(): boolean;
};

export type ExportedConsumer = ConsumerKind & {
  next(
    opts?: NextOptions,
  ): Promise<JsMsg | null>;

  fetch(
    opts?: FetchOptions,
  ): Promise<ConsumerMessages>;

  consume(
    opts?: ConsumeOptions,
  ): Promise<ConsumerMessages>;
};

export type InfoableConsumer = {
  info(cached?: boolean): Promise<ConsumerInfo>;
};

export type DeleteableConsumer = {
  delete(): Promise<boolean>;
};

export type Consumer = ExportedConsumer & InfoableConsumer & DeleteableConsumer;

export type Close = {
  close(): Promise<void | Error>;

  closed(): Promise<void | Error>;
};

export type ConsumerMessages = QueuedIterator<JsMsg> & Close & {
  status(): AsyncIterable<ConsumerNotification>;
};

/**
 * These options are a subset of {@link ConsumerConfig} and
 * {@link ConsumerUpdateConfig}
 */
export type OrderedConsumerOptions = {
  name_prefix: string;
  filter_subjects: string[] | string;
  deliver_policy: DeliverPolicy;
  opt_start_seq: number;
  opt_start_time: string;
  replay_policy: ReplayPolicy;
  inactive_threshold: number;
  headers_only: boolean;
};

export type OrderedPushConsumerOptions = OrderedConsumerOptions & {
  deliver_prefix: string;
};

export function isOrderedPushConsumerOptions(
  v: unknown,
): v is OrderedPushConsumerOptions {
  if (v && typeof v === "object") {
    return "name_prefix" in v ||
      "deliver_subject_prefix" in v ||
      "filter_subjects" in v ||
      "filter_subject" in v ||
      "deliver_policy" in v ||
      "opt_start_seq" in v ||
      "opt_start_time" in v ||
      "replay_policy" in v ||
      "inactive_threshold" in v ||
      "headers_only" in v ||
      "deliver_prefix" in v;
  }

  return false;
}

export function isPullConsumer(v: PushConsumer | Consumer): v is Consumer {
  return v.isPullConsumer();
}

export function isPushConsumer(v: PushConsumer | Consumer): v is PushConsumer {
  return v.isPushConsumer();
}

/**
 * Options for starting a fast-ingest batch via {@link JetStreamClient.startFastIngest}.
 * Fast-ingest trades atomicity for throughput: messages may be dropped, and the server
 * paces the client via flow-control acks. Requires a stream with `allow_batched: true`
 * and nats-server v2.14.0 or later.
 */
export type FastIngestOptions = {
  /**
   * Requested interval (in messages) at which the server acknowledges batch progress.
   * The server may override this value on the fly. Defaults to 10.
   */
  ackInterval: number;

  /**
   * Whether to tolerate gaps (dropped messages). `true` lets the batch
   * continue past gaps; `false` aborts the batch on any gap. Required —
   * the caller must make an explicit choice.
   */
  allowGaps: boolean;

  /**
   * Subject prefix for the reply inbox. The full inbox is
   * `${inboxPrefix}.${id}.>` where `id` is the batch's generated nuid.
   * Must be non-empty and contain no whitespace or wildcards (`*`, `>`).
   * Multi-token prefixes (with dots) are allowed. Defaults to `_INBOX`.
   */
  inboxPrefix: string;

  /**
   * Maximum in-flight ack windows. Effective publish window =
   * `ackInterval * maxOutstandingAcks` messages.
   *
   * - `1`: async-style, flow-controlled (wait after each window).
   * - `2` (default): one window being acked, one being filled. Optimal for
   *   most use cases and high-concurrency publishers.
   * - `3`: may help on high-RTT links; use consciously, not by default.
   *
   * Values outside 1–3 are rejected.
   */
  maxOutstandingAcks: number;
};

/**
 * Progress snapshot returned by {@link FastIngest.add} and {@link FastIngest.ping}.
 * Does not guarantee the specific message with `batchSeq` has been stored —
 * only that the server had acknowledged up to `ackSeq` at the time of the snapshot.
 */
export type FastIngestProgress = {
  /**
   * The batch sequence assigned to this message (1-based, increments per `add`/`last`/`end`).
   */
  batchSeq: number;

  /**
   * The highest batch sequence the server has acknowledged so far.
   * From `add()` this is the locally-cached value at publish time; from `ping()`
   * it is a fresh snapshot direct from the server.
   */
  ackSeq: number;
};

/**
 * A fast-ingest batch. Publish messages with {@link add}, close the batch with
 * {@link last} (commit + store last message) or {@link end} (commit, discard
 * sentinel). Call {@link ping} to refresh flow-control state or keep the batch
 * alive (server abandons idle batches after 10s). Call {@link done} to await
 * the final acknowledgement regardless of how the batch ended.
 */
export type FastIngest = {
  /**
   * The batch identifier sent to the server in every message reply subject.
   * Matches the `batch` field on the terminal {@link BatchAck}.
   */
  readonly batch: string;

  /**
   * Async iterable of gaps reported by the server during this batch. Each
   * yielded entry describes the sequence range that was lost (`[lastSeq, seq)`).
   * Informational — batch continues in `gapMode: "ok"`; in `gapMode: "fail"`
   * the server also aborts the batch. The iterable completes when the batch
   * terminates.
   */
  gaps(): AsyncIterable<{ lastSeq: number; seq: number }>;

  /**
   * Publishes a message as part of the batch. Resolves when the outstanding-ack
   * window allows (either immediately, if the window has room, or after the next
   * flow-control ack from the server).
   *
   * @param subj - target subject (must route to the batch's stream)
   * @param payload - optional payload
   */
  add(
    subj: string,
    payload?: Payload,
    opts?: Partial<JetStreamPublishOptions>,
  ): Promise<FastIngestProgress>;

  /**
   * Publishes the final message of the batch, storing it and committing the batch.
   * Resolves with the terminal {@link BatchAck}.
   *
   * @param subj - target subject (must route to the batch's stream)
   * @param payload - optional payload (will be stored)
   */
  last(
    subj: string,
    payload?: Payload,
    opts?: Partial<JetStreamPublishOptions>,
  ): Promise<BatchAck>;

  /**
   * Commits the batch without storing an additional message. Sends an empty
   * end-of-batch sentinel. Use this when all payload messages have already
   * been sent via {@link add}.
   */
  end(opts?: Partial<JetStreamPublishOptions>): Promise<BatchAck>;

  /**
   * Sends a keep-alive ping to the server. Refreshes the idle-abandon timer and
   * returns a fresh progress snapshot (unlike {@link add}, which returns the
   * client's cached snapshot). Does not advance the batch sequence.
   */
  ping(timeout?: number): Promise<FastIngestProgress>;

  /**
   * Resolves when the batch terminates (by {@link last}, {@link end}, or error).
   * Useful when the batch's lifecycle is driven externally and the caller does
   * not directly await {@link last} or {@link end}.
   */
  done(): Promise<BatchAck>;
};

export type BatchMessageOptions =
  & Partial<Omit<JetStreamPublishOptions, "msgID" | "expect">>
  & {
    expect?: Partial<Omit<StreamExpectations, "lastMsgID">>;
  };

export type BatchMessageOptionsWithReply = {
  /**
   * Request acknowledgement of the message (only set this on some of the
   * messages, as this introduces a round trip to the server)
   */
  ack: boolean;
} & Partial<BatchMessageOptions>;

/**
 * A Batch represents a number of messages staged into a stream
 * atomically. The batch has several limits imposed by the server,
 * such as a batch may not contain more than 1000 messages (including
 * the message starting and ending the batch. And no more than 50
 * batches on a stream can be active. Batches that are inactive for more
 * than 10 seconds, are abandoned by the server.
 *
 * For more information check the JetStream
 * documentation.
 */
export type Batch = {
  /**
   * The unique identifier for the batch, generated by the client when the
   * batch is created.
   */
  readonly id: string;
  /**
   * The current number of messages currently added to the batch
   */
  readonly count: number;
  /**
   * Appends the next message to the batch.
   * @param subj
   * @param payload
   * @param opts
   */
  add(
    subj: string,
    payload?: Payload,
    opts?: Partial<BatchMessageOptions>,
  ): void;
  /**
   * Appends the next message to the batch, but will wait for the server to
   * acknowledge the message.
   * @param subj
   * @param payload
   * @param opts
   */
  add(
    subj: string,
    payload?: Payload,
    opts?: Partial<BatchMessageOptionsWithReply>,
  ): Promise<void>;
  /**
   * Commits the batch. This will publish the last message on the batch
   * and will remove the batch from the client. If the server rejects the
   * batch (for example, a wrong last sequence or an incomplete batch), it
   * rejects with a `JetStreamApiError` carrying the server's code and
   * description.
   * @param subj
   * @param payload
   * @param opts
   */
  commit(
    subj: string,
    payload?: Payload,
    opts?: Partial<RequestOptions>,
  ): Promise<BatchAck>;
};

export type BatchAck = {
  batch: string;
  count: number;
} & PubAck;

/**
 * A type for interacting data stored in JetStream
 */
export type JetStreamClient = {
  /**
   * Publishes a message to a stream. If not stream is configured to store the message, the
   * request will fail with RequestError error with a nested NoRespondersError.
   *
   * @param subj - the subject for the message
   * @param payload - the message's data
   * @param options - the optional message
   */
  publish(
    subj: string,
    payload?: Payload,
    options?: Partial<JetStreamPublishOptions>,
  ): Promise<PubAck>;

  /**
   * Starts a batch publish operation on a stream by publishing this first message.
   * Additional messages are added to the batch using the returned Batch API and
   * committing the batch.
   * @param subj
   * @param payload
   * @param opts
   */
  startBatch(
    subj: string,
    payload?: Payload,
    opts?: Partial<JetStreamPublishOptions>,
  ): Promise<Batch>;

  /**
   * Returns the JS API prefix as processed from the JetStream Options
   */
  apiPrefix: string;

  /**
   * Returns an object for accessing {@link Consumers}. Consumers
   * allow you to process messages stored in a stream. To create a
   * consumer use {@link JetStreamManager}.
   */
  consumers: Consumers;

  /**
   * Returns an object for accessing {@link Streams}.
   */
  streams: Streams;

  /**
   * Returns a JetStreamManager that uses the same {@link JetStreamOptions}
   * as the current JetStream context
   */
  jetstreamManager(checkAPI?: boolean): Promise<JetStreamManager>;

  getOptions(): JetStreamOptions;
};

export type Streams = {
  get(stream: string): Promise<Stream>;
};

export function isBoundPushConsumerOptions(
  v: unknown,
): v is BoundPushConsumerOptions {
  if (v && typeof v === "object") {
    return "deliver_subject" in v ||
      "deliver_group" in v ||
      "idle_heartbeat" in v;
  }
  return false;
}

/**
 * For bound push consumers, the client must provide at least the
 * deliver_subject. Note that these values must match the ConsumerConfig
 * exactly
 */
export type BoundPushConsumerOptions = ConsumeCallback & {
  /**
   * The deliver_subject as specified in the ConsumerConfig
   */
  deliver_subject: string;
  /**
   * The deliver_group as specified in the ConsumerConfig
   */
  deliver_group?: string;
  /**
   * The idle_heartbeat in Nanos as specified in the ConsumerConfig.
   * This value starts a client-side timer to detect missing heartbeats.
   * If not specified or values don't match, there will be a skew and
   * the possibility of false heartbeat missed notifications.
   */
  idle_heartbeat?: Nanos;
};

export type Consumers = {
  /**
   * Returns the Consumer configured for the specified stream having the specified name.
   * Consumers are typically created with {@link JetStreamManager}. If no name is specified,
   * the Consumers API will return an ordered consumer.
   *
   * An ordered consumer expects messages to be delivered in order. If there's
   * any inconsistency, the ordered consumer will recreate the underlying consumer at the
   * correct sequence. Note that ordered consumers don't yield messages that can be acked
   * because the client can simply recreate the consumer.
   *
   * {@link Consumer}.
   * @param stream
   * @param name or OrderedConsumerOptions - if not specified an ordered consumer is created
   *  with the specified options.
   */
  get(
    stream: string,
    name?:
      | string
      | Partial<OrderedConsumerOptions>,
  ): Promise<Consumer>;

  /**
   * Returns a PullConsumer configured for the specified ConsumerInfo.
   * Note this API doesn't create or check that the consumer exists. It
   * simply returns a Consumer that you can use to process messages.
   * This method should only be used when avoiding extra ConsumerInfo.
   * If the underlying consumer doesn't exist, the consumer will raise
   * heartbeat_missed notifications.
   * @param ci
   */
  getConsumerFromInfo(ci: ConsumerInfo): Consumer;

  getPushConsumer(
    stream: string,
    name?:
      | string
      | Partial<OrderedPushConsumerOptions>,
  ): Promise<PushConsumer>;

  getBoundPushConsumer(opts: BoundPushConsumerOptions): Promise<PushConsumer>;
  // getOrderedPushConsumer(
  //   stream: string,
  //   opts?: Partial<OrderedPushConsumerOptions>,
  // ): Promise<PushConsumer>;
};

/**
 * The Direct stream API is a bit more performant for retrieving messages,
 * but requires the stream to have enabled direct access.
 * See {@link StreamConfig.allow_direct}.
 *
 * These APIs are intended to support other APIs in the library.
 *
 * Note that these APIs are marked as non-stable, this means that
 * these APIs are subject to change.
 *
 * Note that these API can retrieve values from any replica, so it is possible
 * for a lookup after an update to not include the message that was just added.
 */
export type DirectStreamAPI = {
  /**
   * Retrieves the message matching the specified query. Messages can be
   * retrieved by sequence number or by last sequence matching a subject, or
   * by looking for the next message sequence that matches a subject.
   * Resolves to null if the message is not found. Rejects with a
   * `NoRespondersError` if direct get can't answer: JetStream is not
   * enabled, the stream doesn't exist, or the stream doesn't allow direct get.
   *
   * This API is Non-Stable and subject to change.
   */
  getMessage(
    stream: string,
    query: DirectMsgRequest,
  ): Promise<StoredMsg | null>;

  /**
   * Retrieves a batch of messages with an optional filter starting at a specific
   * sequence or start time. Note that only a single subject filter is supported.
   * If no message matches, the iterator ends without messages. As with
   * {@link getMessage}, if direct get can't answer, the iterator stops
   * with a `NoRespondersError`.
   *
   * This API is Non-Stable and subject to change.
   */
  getBatch(
    stream: string,
    opts: DirectBatchOptions,
  ): Promise<QueuedIterator<StoredMsg>>;

  /**
   * Retrieves the last message for each subject in the filter.
   * If no filter is specified, a maximum of 1024 subjects are returned.
   * Care should be given on the specified filters to ensure that
   * the results match what the client is expecting and to avoid missing
   * expected data.
   *
   * This API is Non-Stable and subject to change.
   */
  getLastMessagesFor(
    stream: string,
    opts: DirectLastFor,
  ): Promise<QueuedIterator<StoredMsg>>;
};

/**
 * A type representing a message that retrieved directly from JetStream.
 */
export type StoredMsg = {
  /**
   * The subject the message was originally received on
   */
  subject: string;
  /**
   * The sequence number of the message in the Stream
   */
  seq: number;
  /**
   * Headers for the message
   */
  header: MsgHdrs;
  /**
   * The payload of the message body
   */
  data: Uint8Array;
  /**
   * The time the message was received
   */
  time: Date;

  /**
   * The raw ISO formatted date returned by the server
   */
  timestamp: string;

  /**
   * The previous sequence delivered to the client in the current batch.
   * This value will be 0 if it was not from a batch request
   */
  lastSequence: number;

  /**
   * The number of messages in the stream that are pending for a similar
   * batch request. if -1, the number of pending messages is unknown and
   * the stored message was received outside the context of a batch
   */
  pending: number;

  /**
   * Convenience method to parse the message payload as JSON. This method
   * will throw an exception if there's a parsing error;
   * @param reviver an optional function, as for `JSON.parse()`, that can
   * transform the parsed values
   */
  json<T>(reviver?: ReviverFn): T;

  /**
   * Convenience method to parse the message payload as string. This method
   * may throw an exception if there's a conversion error
   */
  string(): string;
};

export type DirectMsg = StoredMsg & {
  /**
   * The name of the Stream storing message
   */
  stream: string;

  /**
   * Previous sequence delivered to the client
   */
  lastSequence: number;
};

/**
 * An advisory is an interesting event in the JetStream server
 */
export type Advisory = {
  /**
   * The type of the advisory
   */
  kind: AdvisoryKind;
  /**
   * Payload associated with the advisory
   */
  data: unknown;
};

/**
 * The different kinds of Advisories
 */
export const AdvisoryKind = {
  API: "api_audit",
  StreamAction: "stream_action",
  ConsumerAction: "consumer_action",
  SnapshotCreate: "snapshot_create",
  SnapshotComplete: "snapshot_complete",
  RestoreCreate: "restore_create",
  RestoreComplete: "restore_complete",
  MaxDeliver: "max_deliver",
  Terminated: "terminated",
  Ack: "consumer_ack",
  StreamLeaderElected: "stream_leader_elected",
  StreamQuorumLost: "stream_quorum_lost",
  ConsumerLeaderElected: "consumer_leader_elected",
  ConsumerQuorumLost: "consumer_quorum_lost",
} as const;

export type AdvisoryKind = typeof AdvisoryKind[keyof typeof AdvisoryKind];

export type Stream = {
  name: string;

  /**
   * Returns the info (optionally cached) on the stream.
   * @param cached
   * @param opts
   */
  info(
    cached?: boolean,
    opts?: Partial<StreamInfoRequestOptions>,
  ): Promise<StreamInfo>;

  /**
   * Returns a list of streams that are equivalent alternates to this one.
   */
  alternates(): Promise<StreamAlternate[]>;

  /**
   * Return the alternate (best RRT) for this stream. This is the
   * first alternate returned by the server.
   */
  best(): Promise<Stream>;

  /**
   * Returns the named consumer pull consumer. If instead of a name
   * an OrderedConsumerOptions configuration is passed, an
   * ordered pull consumer is created and returned.
   * @param name
   */
  getConsumer(
    name?: string | Partial<OrderedConsumerOptions>,
  ): Promise<Consumer>;

  /**
   * Returns the specified push consumer.
   * @param stream
   * @param name the name of the consumer, or an ordered consumer specification.
   */
  getPushConsumer(
    stream: string,
    name?:
      | string
      | Partial<OrderedPushConsumerOptions>,
  ): Promise<PushConsumer>;

  // getPushConsumer(
  //   name?:
  //     | string
  //     | Partial<OrderedPushConsumerOptions>
  //     | BoundPushConsumerOptions,
  // ): Promise<PushConsumer>;

  /**
   * Retrieves the specified message using the specified query.
   * @param query
   */
  getMessage(query: MsgRequest): Promise<StoredMsg | null>;

  /**
   * Deletes the specified message sequence
   * @param seq
   * @param erase - default is true
   */
  deleteMessage(seq: number, erase?: boolean): Promise<boolean>;

  /**
   * Resets the named consumer's delivery state. See {@link ConsumerAPI.reset}
   * for the underlying behavior, version requirements, and policy
   * constraints.
   *
   * IMPORTANT: this is an admin operation. In-flight `consume()`,
   * `fetch()`, `next()`, or push subscriptions on the consumer are NOT
   * coordinated by this call. Buffered messages from the prior delivery
   * may still be yielded, and re-delivered messages will have a delivery
   * sequence restarting from 1 — looking like a gap. Ordered consumers
   * detect the gap and recreate themselves; non-ordered consumers should
   * be stopped and restarted by the caller after a reset.
   *
   * @param name consumer name or durable
   * @param seq optional stream sequence to reset to
   */
  resetConsumer(
    name: string,
    seq?: number,
  ): Promise<ConsumerResetResponse>;
};

export const JsHeaders = {
  /**
   * Set if message is from a stream source - format is `stream seq`
   */
  StreamSourceHdr: "Nats-Stream-Source",
  /**
   * Set for heartbeat messages
   */
  LastConsumerSeqHdr: "Nats-Last-Consumer",
  /**
   * Set for heartbeat messages
   */
  LastStreamSeqHdr: "Nats-Last-Stream",
  /**
   * Set for heartbeat messages if the consumer is stalled, reply subject
   * will unstall the client when the client responds
   */
  ConsumerStalledHdr: "Nats-Consumer-Stalled",
  /**
   * Set for headers_only consumers indicates the number of bytes in the payload
   */
  MessageSizeHdr: "Nats-Msg-Size",
  // rollup header
  RollupHdr: "Nats-Rollup",
  // value for rollup header when rolling up a subject
  RollupValueSubject: "sub",
  // value for rollup header when rolling up all subjects
  RollupValueAll: "all",
  /**
   * Set on protocol messages to indicate pull request message count that
   * was not honored.
   */
  PendingMessagesHdr: "Nats-Pending-Messages",
  /**
   * Set on protocol messages to indicate pull request byte count that
   * was not honored
   */
  PendingBytesHdr: "Nats-Pending-Bytes",
  /**
   * Asserts a minimum JetStream API level on a JS API request (ADR-44).
   */
  RequiredApiLevel: "Nats-Required-Api-Level",
} as const;
export type JsHeaders = typeof JsHeaders[keyof typeof JsHeaders];

export const DirectMsgHeaders = {
  Stream: "Nats-Stream",
  Sequence: "Nats-Sequence",
  TimeStamp: "Nats-Time-Stamp",
  Subject: "Nats-Subject",
  LastSequence: "Nats-Last-Sequence",
  NumPending: "Nats-Num-Pending",
} as const;
export type DirectMsgHeaders =
  typeof DirectMsgHeaders[keyof typeof DirectMsgHeaders];

export const RepublishHeaders = {
  /**
   * The source stream of the message
   */
  Stream: "Nats-Stream",
  /**
   * The original subject of the message
   */
  Subject: "Nats-Subject",
  /**
   * The sequence of the republished message
   */
  Sequence: "Nats-Sequence",
  /**
   * The stream sequence id of the last message ingested to the same original subject (or 0 if none or deleted)
   */
  LastSequence: "Nats-Last-Sequence",
  /**
   * The size in bytes of the message's body - Only if {@link Republish#headers_only} is set.
   */
  Size: "Nats-Msg-Size",
} as const;
export type RepublishHeaders =
  typeof RepublishHeaders[keyof typeof RepublishHeaders];
