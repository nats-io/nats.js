/*
 * Copyright 2022-2024 The NATS Authors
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
  CallbackFn,
  ConnectionClosedListener,
  Delay,
  MsgImpl,
  QueuedIterator,
  Status,
  Subscription,
} from "@nats-io/nats-core/internal";
import {
  backoff,
  createInbox,
  delay,
  errors,
  Feature,
  IdleHeartbeatMonitor,
  nanos,
  nuid,
  QueuedIteratorImpl,
  reportCallbackError,
} from "@nats-io/nats-core/internal";
import type { ConsumerAPIImpl } from "./jsmconsumer_api.ts";

import type { JsMsg } from "./jsmsg.ts";
import { toJsMsg } from "./jsmsg.ts";

import type {
  ConsumerConfig,
  ConsumerInfo,
  OverflowMinPendingAndMinAck,
  PrioritizedOptions,
  PullOptions,
} from "./jsapi_types.ts";
import { AckPolicy, DeliverPolicy } from "./jsapi_types.ts";

import type {
  ConsumeMessages,
  ConsumeOptions,
  Consumer,
  ConsumerAPI,
  ConsumerCallbackFn,
  ConsumerMessages,
  ConsumerNotification,
  Expires,
  FetchMessages,
  FetchOptions,
  IdleHeartbeat,
  MaxBytes,
  MaxMessages,
  NextOptions,
  OrderedConsumerOptions,
  PullConsumerOptions,
  ThresholdBytes,
  ThresholdMessages,
} from "./types.ts";
import { JetStreamError, JetStreamStatus } from "./jserrors.ts";
import { consumerCallbackName, minValidation } from "./jsutil.ts";

export const PullConsumerType = {
  Unset: "",
  Consume: "consume",
  Fetch: "fetch",
} as const;

export type PullConsumerType =
  typeof PullConsumerType[keyof typeof PullConsumerType];

export type OrderedConsumerState = {
  namePrefix: string;
  cursor: { stream_seq: number; deliver_seq: number };
  type: PullConsumerType;
  startSeq: number;
  maxInitialReset: number;
  opts: Partial<OrderedConsumerOptions>;
  createFails: number;
  needsReset?: boolean;
};

export type PullConsumerInternalOptions = {
  refilling: boolean;
  ordered?: OrderedConsumerOptions;
};

type ClientPinId = {
  id: string;
};

type InternalPullOptions =
  & MaxMessages
  & MaxBytes
  & Expires
  & IdleHeartbeat
  & ThresholdMessages
  & OverflowMinPendingAndMinAck
  & PrioritizedOptions
  & ThresholdBytes
  & ClientPinId;

export function isOverflowOptions(
  opts: unknown,
): opts is OverflowMinPendingAndMinAck {
  const oo = opts as OverflowMinPendingAndMinAck;
  return oo && typeof oo.group === "string" ||
    typeof oo.min_pending === "number" ||
    typeof oo.min_ack_pending === "number";
}

export function isPrioritizedOptions(
  opts: unknown,
): opts is PrioritizedOptions {
  const oo = opts as PrioritizedOptions;
  return oo && typeof oo.group === "string" && typeof oo.priority === "number";
}

export class PullConsumerMessagesImpl extends QueuedIteratorImpl<JsMsg>
  implements ConsumerMessages {
  consumer: PullConsumerImpl;
  opts: InternalPullOptions;
  sub!: Subscription;
  monitor: IdleHeartbeatMonitor | null;
  pending: { msgs: number; bytes: number; requests: number };
  // the reader is processing a message the iterator yielded
  busy: boolean;
  // the pull waiting in the iterator to be sent - a reset clears it, and the
  // stale pull is skipped when its turn comes
  queuedPull: object | null;
  isConsume: boolean;
  callback: ConsumerCallbackFn | null;
  listeners: QueuedIterator<ConsumerNotification>[];
  statusIterator?: QueuedIteratorImpl<Status>;
  abortOnMissingResource?: boolean;
  bind: boolean;
  inboxPrefix: string;
  inbox!: string;
  cancelables: Delay[];
  noRespondersRetry: Delay | null = null;
  noRespondersRetries = 0;
  inReset: boolean;
  closeListener: ConnectionClosedListener;
  isPinned: boolean;
  isPriority: boolean;
  natsPinId: string;

  // callback: ConsumerCallbackFn;
  constructor(
    c: PullConsumerImpl,
    opts: ConsumeOptions | FetchOptions,
    refilling = false,
  ) {
    super();
    this.consumer = c;
    this.isConsume = refilling;
    this.cancelables = [];
    this.inboxPrefix = createInbox(this.consumer.api.nc.options.inboxPrefix);
    this.inbox = `${this.inboxPrefix}.${this.consumer.serial}`;
    this.inReset = false;
    this.isPinned = false;
    this.isPriority = false;
    this.natsPinId = "";

    if (this.consumer.ordered) {
      if (isOverflowOptions(opts)) {
        throw errors.InvalidArgumentError.format([
          "group",
          "min_pending",
          "min_ack_pending",
        ], "cannot be specified for ordered consumers");
      }
      if (this.consumer.orderedConsumerState === undefined) {
        // initialize the state for the order consumer
        const ocs = {} as OrderedConsumerState;
        const iopts = c.opts;
        ocs.namePrefix = iopts.name_prefix ?? `oc_${nuid.next()}`;
        ocs.opts = iopts;
        ocs.cursor = { stream_seq: 1, deliver_seq: 0 };
        const startSeq = c._info.config.opt_start_seq || 0;
        ocs.cursor.stream_seq = startSeq > 0 ? startSeq - 1 : 0;
        ocs.createFails = 0;
        this.consumer.orderedConsumerState = ocs;
      }
    }

    const copts = opts as ConsumeOptions;
    this.opts = this.parseOptions(opts, this.isConsume);
    this.callback = copts.callback || null;
    this.noIterator = typeof this.callback === "function";
    this.monitor = null;
    this.pending = { msgs: 0, bytes: 0, requests: 0 };
    this.busy = false;
    this.queuedPull = null;
    this.listeners = [];
    this.abortOnMissingResource = copts.abort_on_missing_resource === true;
    this.bind = copts.bind === true;
    if (copts.group) {
      const { min_pending, min_ack_pending } =
        copts as OverflowMinPendingAndMinAck;
      this.isPinned = min_pending === undefined &&
        min_ack_pending === undefined;
      const { priority } = copts as PrioritizedOptions;
      this.isPriority = typeof priority === "number";
    }

    this.closeListener = {
      // we don't propagate the error here
      connectionClosedCallback: () => {
        // nothing more can arrive, and a reader may never come back to run
        // a queued stop: release everything and settle now
        if (this.done) {
          return;
        }
        this.release();
        this.finish();
      },
    };
    this.consumer.api.nc.addCloseListener(this.closeListener);

    this.start();
  }

  start(): void {
    const {
      max_messages,
      max_bytes,
      idle_heartbeat,
      threshold_bytes,
      threshold_messages,
    } = this.opts;

    this.sub = this.consumer.api.nc.subscribe(this.inbox, {
      callback: (err, msg) => {
        if (err) {
          // this is possibly only a permissions error which means
          // that the server rejected (eliminating the sub)
          // or the client never had permissions to begin with
          // so this is terminal
          this.stop(err);
          return;
        }
        this.monitor?.work();

        const isProtocol = this.consumer.ordered
          ? msg.subject.indexOf(this?.inboxPrefix!) === 0
          : msg.subject === this.inbox;

        if (isProtocol) {
          if (msg.subject !== this.sub.getSubject()) {
            // this is a stale message - was not sent to the current inbox
            return;
          }
          const status = new JetStreamStatus(msg);

          const hb = status.parseHeartbeat();
          if (hb) {
            this.cancelNoRespondersRetry();
            this.noRespondersRetries = 0;
            this.notify(hb);
            if (
              this.consumer.ordered &&
              hb.lastConsumerSequence !==
                this.consumer.orderedConsumerState!.cursor.deliver_seq
            ) {
              // the server sent messages we didn't get (ie the tail of what
              // it delivered was lost) - no message will reveal the gap, so
              // reset
              this.reset();
            }
            return;
          }
          const code = status.code;
          const description = status.description;

          const { msgsLeft, bytesLeft } = status.parseDiscard();
          if ((msgsLeft && msgsLeft > 0) || (bytesLeft && bytesLeft > 0)) {
            // a reset may have counted the request out already
            this.pending.msgs = Math.max(0, this.pending.msgs - msgsLeft);
            this.pending.bytes = Math.max(0, this.pending.bytes - bytesLeft);
            this.pending.requests--;
            this.notify({
              type: "discard",
              messagesLeft: msgsLeft,
              bytesLeft: bytesLeft,
            });
          }
          // Examine the error codes
          // FIXME: 408 can be a Timeout or bad request,
          //  or it can be sent if a nowait request was
          //  sent when other waiting requests are pending
          //  "Requests Pending"

          // FIXME: 400 bad request Invalid Heartbeat or Unmarshalling Fails
          //  these are real bad values - so this is bad request
          //  fail on this
          // we got a bad request - no progress here
          switch (code) {
            case 400:
              this.stop(status.toError());
              return;
            case 409: {
              const err = this.handle409(status);
              if (err) {
                this.stop(err);
                return;
              }

              // if we are using bytes, the buffer may be preventing more messages
              // so we pull again - if we are empty, then we return that will stall
              // the client for heartbeats missed, and give a chance to have a
              // message
              if (
                status.isMessageSizeExceedsMaxBytes() && this.yields.length > 0
              ) {
                break;
              }
              // stall, missed heartbeats will resuscitate
              // proportionally to 2 missed heartbeats
              return;
            }
            case 423:
              // we have been unpinned
              this.natsPinId = "";
              this.notify({ type: "consumer_unpinned" });
              break;
            case 503:
              this.notify({ type: "no_responders", code });
              if (this.consumer.ordered) {
                const ocs = this.consumer.orderedConsumerState!;
                ocs.needsReset = true;
              }
              if (!this.isConsume) {
                this.stop(status.toError());
                return;
              }
              // nothing answered the pull: ask again after a short backoff
              // instead of waiting for missed heartbeats
              if (!this.consumer.ordered) {
                this.scheduleNoRespondersRetry();
              }
              break;
            default:
              this.notify(
                { type: "debug", code, description },
              );
          }
        } else {
          // convert to JsMsg
          const m = toJsMsg(msg, this.consumer.api.timeout);
          if (this.isPinned) {
            const pinID = m?.headers?.get("Nats-Pin-Id");
            if (pinID && this.natsPinId === "") {
              this.natsPinId = pinID;
              this.notify({ type: "consumer_pinned", id: pinID });
            }
          }
          // if we are ordered, check
          if (this.consumer.ordered) {
            const cursor = this.consumer.orderedConsumerState!.cursor;
            const dseq = m.info.deliverySequence;
            const sseq = m.info.streamSequence;
            const expected_dseq = cursor.deliver_seq + 1;
            if (
              dseq !== expected_dseq || sseq <= cursor.stream_seq
            ) {
              // got a message out of order, have to recreate
              this.reset();
              return;
            }
            // update the state
            cursor.deliver_seq = dseq;
            cursor.stream_seq = sseq;
          }
          // yield the message
          this._push(m);
          this.received++;
          this.cancelNoRespondersRetry();
          this.noRespondersRetries = 0;
          if (this.pending.msgs) {
            this.pending.msgs--;
          }
          if (this.pending.bytes) {
            // the client's size isn't the server's - don't go below 0
            this.pending.bytes = Math.max(
              0,
              this.pending.bytes - (msg as MsgImpl).size(),
            );
          }
        }

        // if we don't have pending bytes/messages we are done or starving
        if (this.pending.msgs === 0 && this.pending.bytes === 0) {
          this.pending.requests = 0;
        }
        if (this.isConsume) {
          // FIXME: this could result in  1/4 = 0
          if (
            (max_messages && this.pending.msgs <= threshold_messages) ||
            (max_bytes && this.pending.bytes <= threshold_bytes)
          ) {
            this.pull();
          }
        } else if (this.pending.requests === 0) {
          // @ts-ignore: we are pushing the pull fn
          this._push(() => {
            this.stop();
          });
        }
      },
    });

    if (idle_heartbeat) {
      this.monitor = new IdleHeartbeatMonitor(
        idle_heartbeat,
        (count): boolean => {
          // while the reader processes a message, the pull it holds up isn't
          // sent: like nats.go, the time doesn't count
          if (this.busy) {
            this.monitor?.work();
            return false;
          }
          // for the pull consumer - missing heartbeats may be corrected
          // on the next pull etc - the only assumption here is we should
          // reset and check if the consumer was deleted from under us
          this.notify({ type: "heartbeats_missed", count });
          if (!this.isConsume && !this.consumer.ordered) {
            // if we are not a consume, give up - this was masked by an
            // external timer on fetch - the hb is a more reliable timeout
            // since it requires 2 to be missed - this creates an edge case
            // that would timeout the client longer than they would expect: we
            // could be waiting for one more message, nothing happens, and
            // now we have to wait for 2 missed hbs, which would be 1m (max), so
            // there wouldn't be a fail fast.
            this.stop(new JetStreamError("heartbeats missed"));
            return true;
          }
          this.resetPending()
            .then(() => {
            })
            .catch(() => {
            });
          return false;
        },
        { maxOut: 2 },
      );
    }

    // now if we disconnect, the consumer could be gone
    // or we were slow consumer'ed by the server
    (async () => {
      const status = this.consumer.api.nc.status();
      this.statusIterator = status as QueuedIteratorImpl<Status>;
      for await (const s of status) {
        switch (s.type) {
          case "disconnect":
            // don't spam hb errors if we are disconnected
            // @ts-ignore: optional chaining
            this.monitor?.cancel();
            this.cancelNoRespondersRetry();
            break;
          case "reconnect":
            // do some sanity checks and reset
            // if that works resume the monitor
            this.resetPending()
              .then((ok) => {
                if (ok) {
                  // @ts-ignore: optional chaining
                  this.monitor?.restart();
                }
              })
              .catch(() => {
                // ignored - this should have fired elsewhere
              });
            break;
          default:
            // ignored
        }
      }
    })();

    this.sub.closed.then(() => {
      // for ordered consumer we cannot break the iterator
      if (this.sub.isDraining()) {
        // @ts-ignore: we are pushing the pull fn
        this._push(() => {
          this.stop();
        });
      }
    });

    // this is the initial pull
    this.pull();
  }

  /**
   * Handle the notification of 409 error and whether
   * it should reject the operation by returning an Error or null
   * @param status
   */
  handle409(status: JetStreamStatus): Error | null {
    const { code, description } = status;
    if (status.isConsumerDeleted()) {
      this.notify({ type: "consumer_deleted", code, description });
    } else if (status.isExceededLimit()) {
      this.notify({ type: "exceeded_limits", code, description });
    }
    if (!this.isConsume) {
      return status.toError();
    }
    if (status.isConsumerDeleted() && this.abortOnMissingResource) {
      return status.toError();
    }
    return null;
  }

  reset() {
    // stop the monitoring if running
    this.monitor?.cancel();

    const ocs = this.consumer.orderedConsumerState!;
    const { name } = this.consumer._info?.config;
    if (name) {
      this.notify({ type: "reset", name });
      this.consumer.api.delete(this.consumer.stream, name)
        .catch(() => {
          // ignored
        });
    }

    // serial is updated here
    const config = this.consumer.getConsumerOpts();
    const current = config.name!;
    this.inbox = `${this.inboxPrefix}.${this.consumer.serial}`;
    // reset delivery seq
    ocs.cursor.deliver_seq = 0;
    // the pulls on the previous consumer are gone with it
    this.clearPending();
    // if they do a consumer info, they get the new one.
    this.consumer.name = config.name!;

    // remap the subscription
    this.consumer.api.nc._resub(this.sub, this.inbox);
    // create the consumer
    this.consumer.api.add(
      this.consumer.stream,
      config,
    ).then((ci) => {
      if (current !== this.consumer.name) {
        // a later reset superseded this one
        return;
      }
      ocs.createFails = 0;
      this.consumer._info = ci;
      this.notify({ type: "ordered_consumer_recreated", name: ci.name });
      this.monitor?.restart();
      this.pull();
    }).catch((err) => {
      if (current !== this.consumer.name) {
        // a later reset superseded this one
        return;
      }
      ocs.createFails++;
      if (err.message === "stream not found") {
        this.notify({
          type: "stream_not_found",
          consumerCreateFails: ocs.createFails,
          name: this.consumer.stream,
        });
        if (this.abortOnMissingResource) {
          this.stop(err);
          return;
        }
      }
      // we have attempted to create 30 times, never succeeded
      if (
        ocs.createFails >= 30 &&
        this.received === 0
      ) {
        this.stop(err);
      }
      const bo = backoff();
      const c = delay(
        bo.backoff(ocs.createFails),
      );
      c.then(() => {
        const idx = this.cancelables.indexOf(c);
        if (idx !== -1) {
          this.cancelables = this.cancelables.splice(idx, idx);
        }
        if (!this.done) {
          this.reset();
        }
      })
        .catch((_) => {
          // canceled
        });
      this.cancelables.push(c);
    });
  }

  _push(r: JsMsg | CallbackFn) {
    if (!this.callback) {
      super.push(r);
    } else {
      if (typeof r === "function") {
        // ours - the error it stops with is reported to the user
        try {
          (r as CallbackFn)();
        } catch (err) {
          this.stop(err as Error);
        }
        return;
      }
      // user code - if it fails, it is printed and the consumer continues,
      // the message wasn't acked, and will be redelivered
      try {
        const p: unknown = this.callback(r as JsMsg);
        if (typeof (p as PromiseLike<void> | undefined)?.then === "function") {
          (p as PromiseLike<void>).then(undefined, (err) => {
            reportCallbackError(consumerCallbackName(this.consumer), err);
          });
        }
      } catch (err) {
        reportCallbackError(consumerCallbackName(this.consumer), err);
      }
    }
  }

  notify(n: ConsumerNotification) {
    if (this.listeners.length > 0) {
      (() => {
        this.listeners.forEach((l) => {
          const qi = l as QueuedIteratorImpl<ConsumerNotification>;
          if (!qi.done) {
            qi.push(n);
          }
        });
      })();
    }
  }

  async resetPending(): Promise<boolean> {
    if (this.inReset || this.consumer.isResetting()) {
      // if the ordered consumer is being recreated, it will pull when done
      return Promise.resolve(true);
    }
    this.inReset = true;
    const v = this.bind
      ? this.resetPendingNoInfo()
      : this.resetPendingWithInfo();
    const tf = await v;
    this.inReset = false;
    return tf;
  }

  resetPendingNoInfo(): Promise<boolean> {
    // here we are blind - we won't do an info, so all we are doing
    // is invalidating the previous request results.
    this.repull();
    return Promise.resolve(true);
  }

  async resetPendingWithInfo(): Promise<boolean> {
    let notFound = 0;
    let streamNotFound = 0;
    const bo = backoff([this.opts.expires || 30_000]);
    let attempt = 0;
    while (true) {
      if (this.done) {
        return false;
      }
      if (this.consumer.api.nc.isClosed()) {
        return false;
      }
      try {
        // check we exist
        await this.consumer.info();
        notFound = 0;
        // we exist, so effectively any pending state is gone
        // so reset and re-pull
        this.repull();
        return true;
      } catch (err) {
        if (err instanceof errors.ClosedConnectionError) {
          this.stop(err);
          return false;
        }
        // game over
        if ((err as Error).message === "stream not found") {
          streamNotFound++;
          this.notify({ type: "stream_not_found", name: this.consumer.stream });
          if (!this.isConsume || this.abortOnMissingResource) {
            this.stop(err as Error);
            return false;
          }
        } else if ((err as Error).message === "consumer not found") {
          notFound++;
          this.notify({
            type: "consumer_not_found",
            name: this.consumer.name,
            stream: this.consumer.stream,
            count: notFound,
          });
          if (!this.isConsume || this.abortOnMissingResource) {
            if (this.consumer.ordered) {
              const ocs = this.consumer.orderedConsumerState!;
              ocs.needsReset = true;
            }
            this.stop(err as Error);
            return false;
          }
          if (this.consumer.ordered) {
            this.reset();
            return false;
          }
        } else {
          notFound = 0;
          streamNotFound = 0;
        }
        const to = bo.backoff(attempt);
        // wait for delay or till the client closes
        const de = delay(to);
        await Promise.race([de, this.consumer.api.nc.closed()]);
        de.cancel();
        attempt++;
      }
    }
  }

  // the pulls asked for are gone: forget them, and the pull still waiting
  // in the iterator
  clearPending() {
    this.pending.msgs = 0;
    this.pending.bytes = 0;
    this.pending.requests = 0;
    this.queuedPull = null;
  }

  cancelNoRespondersRetry() {
    this.noRespondersRetry?.cancel();
    this.noRespondersRetry = null;
  }

  scheduleNoRespondersRetry() {
    if (this.noRespondersRetry) {
      return;
    }
    const bo = backoff([100, 250, 500, 1000, 2000]);
    const d = delay(bo.backoff(this.noRespondersRetries++));
    this.noRespondersRetry = d;
    d.then(() => {
      // canceling resolves too, and a stopped iterator has dropped the timer
      if (this.noRespondersRetry !== d) {
        return;
      }
      this.noRespondersRetry = null;
      if (!this.done) {
        this.resetPending()
          .catch(() => {
          });
      }
    });
  }

  // the pulls asked for are gone: ask again
  repull() {
    this.clearPending();
    this.pull();
  }

  pull() {
    if (this.consumer.isResetting()) {
      // the ordered consumer is being recreated, it will pull when done
      return;
    }
    // one pull at a time waits in the iterator
    if (this.queuedPull) {
      return;
    }
    const opts = this.pullOptions();
    this.pending.bytes += opts.max_bytes ?? 0;
    this.pending.msgs += opts.batch ?? 0;
    this.pending.requests++;
    const queued = {};
    this.queuedPull = queued;

    const nc = this.consumer.api.nc;
    // the consumer's name and the inbox change together on a reset, so a
    // pull and its reply always belong to the same consumer
    const subj =
      `${this.consumer.api.prefix}.CONSUMER.MSG.NEXT.${this.consumer.stream}.${this.consumer.name}`;
    const reply = this.inbox;
    this._push(() => {
      // the queued pull may run much later: skip it if a reset (or ordered
      // consumer reset) cleared it since - the reset zeroed the counts and
      // pulls again (the new consumer pulls when it is created)
      if (queued !== this.queuedPull) {
        return;
      }
      this.queuedPull = null;
      nc.publish(subj, JSON.stringify(opts), { reply });
      this.notify({ type: "next", options: opts as PullOptions });
    });
  }

  pullOptions(): Partial<PullOptions> {
    const batch = this.opts.max_messages - this.pending.msgs;
    const max_bytes = this.opts.max_bytes - this.pending.bytes;
    const idle_heartbeat = nanos(this.opts.idle_heartbeat!);
    const expires = nanos(this.opts.expires!);

    const opts = { batch, max_bytes, idle_heartbeat, expires } as
      & PullOptions
      & { id?: string };
    if (this.isPinned && this.natsPinId !== "") {
      opts.id = this.natsPinId;
    }

    if (isOverflowOptions(this.opts)) {
      opts.group = this.opts.group;
      if (this.opts.min_pending) {
        opts.min_pending = this.opts.min_pending;
      }
      if (this.opts.min_ack_pending) {
        opts.min_ack_pending = this.opts.min_ack_pending;
      }
    }
    if (isPrioritizedOptions(this.opts)) {
      opts.group = this.opts.group;
      opts.priority = this.opts.priority;
    }
    return opts;
  }

  close(): Promise<void | Error> {
    this.stop();
    return this.iterClosed;
  }

  closed(): Promise<void | Error> {
    return this.iterClosed;
  }

  protected override readerBusy(busy: boolean) {
    this.busy = busy;
    if (!busy) {
      // the reader is asking for messages, and the pull it held up goes out:
      // restart the clock - heartbeats are owed from now
      this.monitor?.work();
    }
  }

  clearTimers() {
    this.monitor?.cancel();
    this.monitor = null;
    this.cancelNoRespondersRetry();
  }

  override stop(err?: Error) {
    if (this.done) {
      return;
    }
    this.release();
    // the reader gets what was queued before it, then the iterator ends
    this._push(() => {
      this.finish(err);
    });
  }

  // stop receiving: the close listener, the subscription, the timers, and
  // the pull waiting in the iterator, which is skipped when it comes up
  release() {
    this.queuedPull = null;
    this.consumer.api.nc.removeCloseListener(this.closeListener);
    this.sub?.unsubscribe();
    this.clearTimers();
    this.statusIterator?.stop();
  }

  // end the iterator and its status listeners
  finish(err?: Error) {
    super.stop(err);
    this.listeners.forEach((iter) => {
      iter.stop();
    });
  }

  parseOptions(
    opts: PullConsumerOptions,
    refilling = false,
  ): InternalPullOptions {
    const args = (opts || {}) as InternalPullOptions;
    args.max_messages = args.max_messages || 0;
    args.max_bytes = args.max_bytes || 0;

    if (args.max_messages !== 0 && args.max_bytes !== 0) {
      throw errors.InvalidArgumentError.format(
        ["max_messages", "max_bytes"],
        "are mutually exclusive",
      );
    }

    // we must have at least one limit - default to 100 msgs
    // if they gave bytes but no messages, we will clamp
    // if they gave byte limits, we still need a message limit
    // or the server will send a single message and close the
    // request
    if (args.max_messages === 0) {
      // FIXME: if the server gives end pull completion, then this is not
      //   needed - the client will get 1 message but, we'll know that it
      //   worked - but we'll add a lot of latency, since all requests
      //   will end after one message
      args.max_messages = 100;
    }

    args.expires = args.expires || 30_000;
    if (args.expires < 1000) {
      throw errors.InvalidArgumentError.format(
        "expires",
        "must be at least 1000ms",
      );
    }

    // require idle_heartbeat - clamp between 500-30_000
    args.idle_heartbeat = args.idle_heartbeat || args.expires / 2;
    args.idle_heartbeat = args.idle_heartbeat > 30_000
      ? 30_000
      : args.idle_heartbeat;

    if (args.idle_heartbeat < 500) {
      args.idle_heartbeat = 500;
    }

    if (refilling) {
      // refill once a quarter came in - always below the maximum, so a
      // refill asks for at least one message (or byte)
      args.threshold_messages = Math.min(
        args.threshold_messages || Math.round(args.max_messages * .75),
        args.max_messages - 1,
      );
      args.threshold_bytes = Math.min(
        args.threshold_bytes || Math.round(args.max_bytes * .75),
        args.max_bytes - 1,
      );
    }

    if (isOverflowOptions(opts)) {
      const { min, ok } = this.consumer.api.nc.features.get(
        Feature.JS_PRIORITY_GROUPS,
      );
      if (!ok) {
        throw new Error(`priority_groups require server ${min}`);
      }
      validateOverflowPullOptions(opts);
      if (opts.group) {
        args.group = opts.group;
      }
      if (opts.min_ack_pending) {
        args.min_ack_pending = opts.min_ack_pending;
      }
      if (opts.min_pending) {
        args.min_pending = opts.min_pending;
      }
    } else if (isPrioritizedOptions(opts)) {
      validatePrioritizedPullOptions(opts);
      if (opts.group) {
        args.group = opts.group;
      }
      if (typeof opts.priority === "number") {
        args.priority = opts.priority;
      }
    }

    return args;
  }

  status(): AsyncIterable<ConsumerNotification> {
    const iter = new QueuedIteratorImpl<ConsumerNotification>();
    this.listeners.push(iter);
    return iter;
  }
}

export class PullConsumerImpl implements Consumer {
  api: ConsumerAPIImpl;
  _info!: ConsumerInfo;
  stream: string;
  name!: string;
  opts: Partial<OrderedConsumerOptions>;
  type: PullConsumerType;
  messages?: PullConsumerMessagesImpl;
  // an ordered fetch is recreating the consumer before it has its messages
  fetching = false;
  ordered: boolean;
  serial: number;
  orderedConsumerState?: OrderedConsumerState;

  constructor(
    api: ConsumerAPI,
    info: ConsumerInfo,
    opts: Partial<OrderedConsumerOptions> | null = null,
  ) {
    this.api = api as ConsumerAPIImpl;
    this._info = info;
    this.name = info.name;
    this.stream = info.stream_name;
    this.ordered = opts !== null;
    this.opts = opts || {};
    this.serial = 1;
    this.type = PullConsumerType.Unset;
  }

  debug() {
    console.log({
      serial: this.serial,
      cursor: this.orderedConsumerState?.cursor,
    });
  }

  isPullConsumer(): boolean {
    return true;
  }

  isPushConsumer(): boolean {
    return false;
  }

  consume(
    opts: ConsumeOptions = {
      max_messages: 100,
      expires: 30_000,
    } as ConsumeMessages,
  ): Promise<ConsumerMessages> {
    opts = { ...opts };
    if (this.ordered) {
      if (opts.bind) {
        return Promise.reject(
          errors.InvalidArgumentError.format("bind", "is not supported"),
        );
      }
      if (this.type === PullConsumerType.Fetch) {
        return Promise.reject(
          new errors.InvalidOperationError(
            "ordered consumer initialized as fetch",
          ),
        );
      }
      if (this.type === PullConsumerType.Consume) {
        return Promise.reject(
          new errors.InvalidOperationError(
            "ordered consumer doesn't support concurrent consume",
          ),
        );
      }
      this.type = PullConsumerType.Consume;
    }
    return Promise.resolve(
      new PullConsumerMessagesImpl(this, opts, true),
    );
  }

  async fetch(
    opts: FetchOptions = {
      max_messages: 100,
      expires: 30_000,
    } as FetchMessages,
  ): Promise<ConsumerMessages> {
    opts = { ...opts };
    if (this.ordered) {
      if (opts.group) {
        return Promise.reject(
          errors.InvalidArgumentError.format(
            "group",
            "ordered consumers don't support priority groups",
          ),
        );
      }
      if (opts.bind) {
        return Promise.reject(
          errors.InvalidArgumentError.format("bind", "is not supported"),
        );
      }
      if (this.type === PullConsumerType.Consume) {
        return Promise.reject(
          new errors.InvalidOperationError(
            "ordered consumer already initialized as consume",
          ),
        );
      }
      if (this.fetching || this.messages?.done === false) {
        return Promise.reject(
          new errors.InvalidOperationError(
            "ordered consumer doesn't support concurrent fetch",
          ),
        );
      }
      if (this.ordered) {
        if (this.orderedConsumerState?.cursor?.deliver_seq) {
          // make the start sequence one than have been seen
          this._info.config.opt_start_seq! =
            this.orderedConsumerState?.cursor.stream_seq + 1;
        }
        // a previous fetch may have stopped before its reset could
        // recreate the consumer
        if (
          this.orderedConsumerState?.needsReset === true || this.isResetting()
        ) {
          // the fetch is in flight until it has its messages
          this.fetching = true;
          try {
            await this._reset();
          } finally {
            this.fetching = false;
          }
        }
      }

      this.type = PullConsumerType.Fetch;
    }

    const m = new PullConsumerMessagesImpl(this, opts);
    if (this.ordered) {
      this.messages = m;
    }

    return Promise.resolve(m);
  }

  async next(
    opts: NextOptions = { expires: 30_000 },
  ): Promise<JsMsg | null> {
    opts = { ...opts };
    const fopts = opts as FetchMessages;
    fopts.max_messages = 1;

    const iter = await this.fetch(fopts);
    try {
      for await (const m of iter) {
        return m;
      }
    } catch (err) {
      return Promise.reject(err);
    }
    return null;
  }

  delete(): Promise<boolean> {
    const { stream_name, name } = this._info;
    return this.api.delete(stream_name, name);
  }

  /**
   * True while an ordered consumer is being recreated: the name for the
   * new consumer is set, but the server hasn't created it yet.
   */
  isResetting(): boolean {
    return this.ordered && this._info.name !== this.name;
  }

  getConsumerOpts(): ConsumerConfig {
    const ocs = this.orderedConsumerState!;
    this.serial++;
    this.name = `${ocs.namePrefix}_${this.serial}`;

    // inactive_threshold is carried over from the current consumer config
    const conf = Object.assign({}, this._info.config, {
      name: this.name,
      deliver_policy: DeliverPolicy.StartSequence,
      opt_start_seq: ocs.cursor.stream_seq + 1,
      ack_policy: AckPolicy.None,
      num_replicas: 1,
    });

    delete conf.metadata;
    return conf;
  }

  async _reset(): Promise<ConsumerInfo> {
    if (this.messages === undefined) {
      throw new Error("not possible to reset");
    }
    this.delete().catch(() => {
      //ignored
    });
    const conf = this.getConsumerOpts();
    const ci = await this.api.add(this.stream, conf);
    this._info = ci;
    const ocs = this.orderedConsumerState!;
    ocs.cursor.deliver_seq = 0;
    ocs.needsReset = false;
    return ci;
  }

  async info(cached = false): Promise<ConsumerInfo> {
    if (cached) {
      return Promise.resolve(this._info);
    }
    const { stream_name, name } = this._info;
    const ci = await this.api.info(stream_name, name);
    // an ordered consumer may have been recreated while we waited
    if (ci.name === this._info.name) {
      this._info = ci;
    }
    return ci;
  }
}

export function validateOverflowPullOptions(opts: unknown) {
  if (isOverflowOptions(opts)) {
    minValidation("group", opts.group);
    if (opts.group.length > 16) {
      throw errors.InvalidArgumentError.format(
        "group",
        "must be 16 characters or less",
      );
    }

    const { min_pending, min_ack_pending } = opts;
    if (min_pending && typeof min_pending !== "number") {
      throw errors.InvalidArgumentError.format(
        ["min_pending"],
        "must be a number",
      );
    }

    if (min_ack_pending && typeof min_ack_pending !== "number") {
      throw errors.InvalidArgumentError.format(
        ["min_ack_pending"],
        "must be a number",
      );
    }
  }
}

export function validatePrioritizedPullOptions(opts: unknown) {
  if (isPrioritizedOptions(opts)) {
    minValidation("group", opts.group);
    if (opts.group.length > 16) {
      throw errors.InvalidArgumentError.format(
        "group",
        "must be 16 characters or less",
      );
    }
    const { priority } = opts;
    if (priority && typeof priority !== "number") {
      throw errors.InvalidArgumentError.format(
        ["priority"],
        "must be a number",
      );
    }
  }
}
