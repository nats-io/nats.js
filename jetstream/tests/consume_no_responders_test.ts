/*
 * Copyright 2026 The NATS Authors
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

import { cleanup, jetstreamServerConf, setup } from "nst";
import { deferred } from "@nats-io/nats-core/internal";
import { assert } from "@std/assert";
import { jetstreamManager } from "../src/mod.ts";
import { connect } from "./connect.ts";

// Forwards client traffic to the server, except the first `drop` pull
// requests for the consumer, which it answers with a 503 itself.
function startProxy(
  target: number,
  state: { drop: number; heartbeatAfter503?: boolean },
) {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const port = (listener.addr as Deno.NetAddr).port;
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  (async () => {
    for await (const client of listener) {
      const up = await Deno.connect({ hostname: "127.0.0.1", port: target });
      const subs = new Map<string, string>();
      (async () => {
        const buf = new Uint8Array(65536);
        try {
          while (true) {
            const n = await up.read(buf);
            if (n === null) break;
            await client.write(buf.subarray(0, n));
          }
        } catch { /* closed */ }
        try {
          client.close();
        } catch { /* closed */ }
      })();
      (async () => {
        const buf = new Uint8Array(65536);
        let pending = new Uint8Array(0);
        try {
          while (true) {
            const n = await client.read(buf);
            if (n === null) break;
            const joined = new Uint8Array(pending.length + n);
            joined.set(pending);
            joined.set(buf.subarray(0, n), pending.length);
            pending = joined;
            while (true) {
              const text = dec.decode(pending);
              const nl = text.indexOf("\r\n");
              if (nl < 0) break;
              const parts = text.slice(0, nl).trim().split(/\s+/);
              const op = parts[0].toUpperCase();
              if (op === "SUB") {
                subs.set(parts[1], parts[parts.length - 1]);
              }
              let frameEnd = nl + 2;
              if (op === "PUB" || op === "HPUB") {
                const total = Number(parts[parts.length - 1]);
                frameEnd = nl + 2 + total + 2;
                if (pending.length < frameEnd) break;
                if (
                  state.drop > 0 && parts[1].includes("CONSUMER.MSG.NEXT") &&
                  parts.length >= 4
                ) {
                  state.drop--;
                  const reply = parts[2];
                  const sid = subs.get(reply) ?? "1";
                  const status = "NATS/1.0 503 No Responders\r\n\r\n";
                  await client.write(
                    enc.encode(
                      `HMSG ${reply} ${sid} ${status.length} ${status.length}\r\n${status}\r\n`,
                    ),
                  );
                  if (state.heartbeatAfter503) {
                    const hb = "NATS/1.0 100 Idle Heartbeat\r\n\r\n";
                    await client.write(
                      enc.encode(
                        `HMSG ${reply} ${sid} ${hb.length} ${hb.length}\r\n${hb}\r\n`,
                      ),
                    );
                  }
                  pending = pending.slice(frameEnd);
                  continue;
                }
              }
              await up.write(pending.slice(0, frameEnd));
              pending = pending.slice(frameEnd);
            }
          }
        } catch { /* closed */ }
        try {
          up.close();
        } catch { /* closed */ }
      })();
    }
  })().catch(() => {});
  return { listener, port };
}

Deno.test("consume - pulls again after a 503 no responders", async () => {
  const { ns, nc } = await setup(jetstreamServerConf());

  const jsm = await jetstreamManager(nc);
  await jsm.streams.add({ name: "messages", subjects: ["m"] });
  await jsm.consumers.add("messages", { durable_name: "c" });

  const state = { drop: 1 };
  const proxy = startProxy(ns.port, state);
  const pnc = await connect({ port: proxy.port });
  // consume over the proxied connection
  const pc = await (await jetstreamManager(pnc)).jetstream().consumers.get(
    "messages",
    "c",
  );
  const iter = await pc.consume({ expires: 10_000 });
  const start = Date.now();
  const nextP = deferred<number>();
  (async () => {
    for await (const m of iter) {
      m.ack();
      nextP.resolve(Date.now() - start);
      break;
    }
  })().then();

  await jsm.jetstream().publish("m");

  const elapsed = await nextP;
  // without a retry the message waits for two missed idle heartbeats (~15s)
  assert(elapsed < 4_000, `delivered after ${elapsed}ms`);

  await iter.close();
  await pnc.close();
  proxy.listener.close();
  await cleanup(ns, nc);
});

Deno.test("consume - heartbeat cancels a pending no responders retry", async () => {
  const { ns, nc } = await setup(jetstreamServerConf());

  const jsm = await jetstreamManager(nc);
  await jsm.streams.add({ name: "messages", subjects: ["m"] });
  await jsm.consumers.add("messages", { durable_name: "c" });

  const state = { drop: 1, heartbeatAfter503: true };
  const proxy = startProxy(ns.port, state);
  const pnc = await connect({ port: proxy.port });
  const pc = await (await jetstreamManager(pnc)).jetstream().consumers.get(
    "messages",
    "c",
  );
  const iter = await pc.consume({ expires: 10_000 });
  const start = Date.now();
  const nextP = deferred<number>();
  (async () => {
    for await (const m of iter) {
      m.ack();
      nextP.resolve(Date.now() - start);
      break;
    }
  })().then();

  await jsm.jetstream().publish("m");

  const elapsed = await nextP;
  // the heartbeat means a pull is outstanding, so the retry is dropped and
  // recovery waits for two missed idle heartbeats (~15s)
  assert(elapsed > 4_000, `delivered after ${elapsed}ms`);

  await iter.close();
  await pnc.close();
  proxy.listener.close();
  await cleanup(ns, nc);
});
