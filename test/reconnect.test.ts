/**
 * Integration tests for connection lifecycle (reconnect, restart, pairing).
 *
 * Needs a broker that allows anonymous access, e.g.:
 *   docker run --rm -p 127.0.0.1:18830:1883 eclipse-mosquitto:2 mosquitto -c /mosquitto-no-auth.conf
 *   MQTT_TEST_PORT=18830 deno test --allow-net --allow-env test/
 *
 * The device connects through a local TCP proxy, so the tests can cut the
 * connection abruptly (broker publishes the will) and simulate an outage.
 */
import * as mqtt from "npm:mqtt@^5.16.0";
import { ComponentType, DeviceStatus, logger, Platform, PropertyDataType } from "../src/mod.ts";
import type { ILocalStorage } from "../src/storage.ts";

const BROKER = {
  hostname: Deno.env.get("MQTT_TEST_HOST") ?? "127.0.0.1",
  port: Number(Deno.env.get("MQTT_TEST_PORT") ?? 1883),
};
const BROKER_URL = `mqtt://${BROKER.hostname}:${BROKER.port}`;
const opts = { sanitizeOps: false, sanitizeResources: false };

class FlakyProxy {
  private listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  private conns = new Set<Deno.Conn>();
  private up = true;
  /** Answer every CONNECT with a refused CONNACK (not authorized), like a broker whose auth backend is down. */
  refuse = false;
  attempts = 0;
  readonly port = (this.listener.addr as Deno.NetAddr).port;

  constructor() {
    this.accept();
  }

  private async accept() {
    for await (const client of this.listener) {
      if (!this.up) {
        client.close();
        continue;
      }
      this.attempts++;
      if (this.refuse) {
        this.refuseConnect(client);
        continue;
      }
      try {
        const upstream = await Deno.connect(BROKER);
        this.conns.add(client).add(upstream);
        client.readable.pipeTo(upstream.writable).catch(() => {}).finally(() => this.drop(upstream));
        upstream.readable.pipeTo(client.writable).catch(() => {}).finally(() => this.drop(client));
      } catch {
        client.close();
      }
    }
  }

  private async refuseConnect(client: Deno.Conn) {
    try {
      await client.read(new Uint8Array(1024)); // the CONNECT packet
      await client.write(new Uint8Array([0x20, 0x02, 0x00, 0x05])); // CONNACK: not authorized
    } catch { /* client went away */ }
    try {
      client.close();
    } catch { /* already closed */ }
  }

  private drop(conn: Deno.Conn) {
    if (!this.conns.delete(conn)) return;
    try {
      conn.close();
    } catch { /* already closed */ }
  }

  /** Abruptly kill every connection and refuse new ones until restore(). */
  outage() {
    this.up = false;
    [...this.conns].forEach((c) => this.drop(c));
  }

  restore() {
    this.up = true;
  }

  close() {
    this.outage();
    this.listener.close();
  }
}

function memoryStorage(init: Record<string, string> = {}): ILocalStorage & { data: Record<string, string> } {
  const data = { ...init };
  return {
    data,
    getItem: (k) => data[k] ?? null,
    setItem: (k, v) => void (data[k] = v),
    removeItem: (k) => void delete data[k],
  };
}

function observer() {
  return mqtt.connectAsync(BROKER_URL, { clientId: `observer_${crypto.randomUUID()}` });
}

/** Read the retained message of a topic (null if none). */
async function retained(topic: string): Promise<string | null> {
  const client = await observer();
  try {
    return await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), 300);
      client.on("message", (t, payload, packet) => {
        if (t === topic && packet.retain) {
          clearTimeout(timer);
          resolve(payload.toString());
        }
      });
      client.subscribe(topic);
    });
  } finally {
    await client.endAsync(true);
  }
}

async function waitFor(what: string, check: () => boolean | Promise<boolean>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(100);
  }
  throw new Error(`Timed out waiting for: ${what}`);
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

function uniqueId(name: string) {
  return `${name}-${crypto.randomUUID().slice(0, 8)}`;
}

Deno.test("paired device survives a network outage", opts, async () => {
  const proxy = new FlakyProxy();
  const deviceId = uniqueId("dev");
  const stateTopic = `v2/user/${deviceId}/$state`;
  const valueTopic = `v2/user/${deviceId}/node/power`;

  const platform = new Platform(deviceId, "user", "Device", "mqtt://127.0.0.1", proxy.port, memoryStorage({
    [deviceId]: JSON.stringify({ apiKey: "key" }),
  }));
  const received: string[] = [];
  const power = platform.addNode("node", "Node", ComponentType.switch).addProperty({
    propertyId: "power",
    name: "Power",
    dataType: PropertyDataType.boolean,
    settable: true,
    callback: (v) => void received.push(v),
  });

  const obs = await observer();
  const values: string[] = [];
  const states: string[] = [];
  obs.on("message", (topic, payload) => {
    if (topic === valueTopic) values.push(payload.toString());
    if (topic === stateTopic) states.push(payload.toString());
  });
  await obs.subscribeAsync([valueTopic, stateTopic]);

  try {
    platform.init();
    await waitFor("retained $state=ready", async () => (await retained(stateTopic)) === DeviceStatus.ready);

    proxy.outage();
    await waitFor("retained $state=lost (will)", async () => (await retained(stateTopic)) === DeviceStatus.lost);

    // values set while offline: only the latest one matters
    power.setValue("false");
    power.setValue("true");
    await delay(2500); // let several reconnect attempts fail
    states.length = 0;
    values.length = 0;

    proxy.restore();
    await waitFor("retained $state=ready after reconnect", async () =>
      (await retained(stateTopic)) === DeviceStatus.ready);
    await waitFor("latest value republished", () => values.at(-1) === "true");
    if (values.length !== 1) throw new Error(`expected exactly one value after reconnect, got ${values}`);
    const readyCount = states.filter((s) => s === DeviceStatus.ready).length;
    if (readyCount !== 1) throw new Error(`expected exactly one ready after reconnect, got ${states}`);

    // set topic still subscribed after reconnect
    await obs.publishAsync(`${valueTopic}/set`, "false");
    await waitFor("set callback after reconnect", () => received.includes("false"));

    await platform.disconnect();
    await waitFor("retained $state=disconnected", async () =>
      (await retained(stateTopic)) === DeviceStatus.disconnected);
  } finally {
    await platform.disconnect();
    await obs.endAsync(true);
    proxy.close();
  }
});

Deno.test("restart command reconnects exactly once and stays connected", opts, async () => {
  const proxy = new FlakyProxy();
  const deviceId = uniqueId("dev");
  const prefix = `v2/user/${deviceId}`;
  const platform = new Platform(deviceId, "user", "Device", "mqtt://127.0.0.1", proxy.port, memoryStorage({
    [deviceId]: JSON.stringify({ apiKey: "key" }),
  }));
  let connects = 0;
  platform.on("connect", () => connects++);

  const obs = await observer();
  const states: string[] = [];
  obs.on("message", (_t, payload) => states.push(payload.toString()));
  await obs.subscribeAsync(`${prefix}/$state`);

  try {
    platform.init();
    await waitFor("first connect", () => connects === 1);

    // two restarts back to back must not leave two clients fighting over one clientId
    await obs.publishAsync(`${prefix}/$cmd/set`, "restart");
    await obs.publishAsync(`${prefix}/$cmd/set`, "restart");
    await waitFor("reconnected after restart", () => connects >= 2 && platform.client.connected);

    await delay(3000);
    if (!platform.client.connected) throw new Error("client not connected after restart");
    if (states.at(-1) !== DeviceStatus.ready) throw new Error(`last state is ${states.at(-1)}: ${states}`);
    if (states.includes(DeviceStatus.lost)) throw new Error(`device was lost during restart: ${states}`);
    if (connects > 3) throw new Error(`too many connects (${connects}), clients are kicking each other`);
  } finally {
    await platform.disconnect();
    await obs.endAsync(true);
    proxy.close();
  }
});

Deno.test("disconnect while still connecting never leaves a reconnecting client behind", opts, async () => {
  const deviceId = uniqueId("dev");
  const storage = memoryStorage({ [deviceId]: JSON.stringify({ apiKey: "key" }) });
  const host = `mqtt://${BROKER.hostname}`;

  // Tear the device down at various points of the handshake, before the broker answered CONNACK
  // (e.g. an integration rebuilding its devices right after creating them).
  let zombieConnects = 0;
  for (const waitMs of [-1, 0, 1, 2, 3]) {
    const platform = new Platform(deviceId, "user", "Device", host, BROKER.port, storage);
    platform.init();
    const client = platform.client;
    let closed = false;
    client.on("connect", () => closed && zombieConnects++);
    if (waitMs >= 0) await delay(waitMs);
    await platform.disconnect();
    closed = true;
  }

  // The replacement uses the same clientId, so a zombie would keep kicking it off the broker.
  const replacement = new Platform(deviceId, "user", "Device", host, BROKER.port, storage);
  let connects = 0;
  replacement.on("connect", () => connects++);
  try {
    replacement.init();
    await waitFor("replacement connected", () => connects >= 1);
    await delay(3000);

    if (zombieConnects !== 0) throw new Error(`closed clients connected ${zombieConnects} time(s) after disconnect`);
    if (!replacement.client.connected) throw new Error("replacement was kicked off the broker");
    if (connects !== 1) throw new Error(`replacement reconnected ${connects - 1} time(s), clients are kicking each other`);
  } finally {
    await replacement.disconnect();
  }
});

Deno.test("a failed graceful disconnect still drops the connection before a replacement connects", opts, async () => {
  const deviceId = uniqueId("dev");
  const storage = memoryStorage({ [deviceId]: JSON.stringify({ apiKey: "key" }) });
  const host = `mqtt://${BROKER.hostname}`;

  const platform = new Platform(deviceId, "user", "Device", host, BROKER.port, storage);
  let connects = 0;
  platform.on("connect", () => connects++);
  platform.init();
  await waitFor("device connected", () => connects === 1);
  const old = platform.client;
  old.endAsync = () => Promise.reject(new Error("end failed"));
  await platform.disconnect();
  await waitFor("old connection dropped", () => !old.connected);

  const replacement = new Platform(deviceId, "user", "Device", host, BROKER.port, storage);
  let replacementConnects = 0;
  replacement.on("connect", () => replacementConnects++);
  try {
    replacement.init();
    await waitFor("replacement connected", () => replacementConnects >= 1);
    await delay(2000);
    if (old.connected) throw new Error("the old client reconnected");
    if (replacementConnects !== 1) throw new Error(`replacement reconnected ${replacementConnects - 1} time(s)`);
  } finally {
    await replacement.disconnect();
  }
});

Deno.test("a refused connection keeps retrying until the broker accepts it", opts, async () => {
  const proxy = new FlakyProxy();
  const deviceId = uniqueId("dev");
  const platform = new Platform(deviceId, "user", "Device", "mqtt://127.0.0.1", proxy.port, memoryStorage({
    [deviceId]: JSON.stringify({ apiKey: "key" }),
  }));
  let connects = 0;
  platform.on("connect", () => connects++);

  try {
    proxy.refuse = true;
    platform.init();
    await waitFor("several refused attempts", () => proxy.attempts >= 3);
    proxy.refuse = false;
    await waitFor("connected once the broker accepts", () => connects === 1 && platform.client.connected);
  } finally {
    await platform.disconnect();
    proxy.close();
  }
});

Deno.test("pairing switches to paired mode and subscribes pending topics", opts, async () => {
  const proxy = new FlakyProxy();
  const deviceId = uniqueId("dev");
  const storage = memoryStorage();
  const platform = new Platform(deviceId, "user", "Device", "mqtt://127.0.0.1", proxy.port, storage);
  const messages: string[] = [];
  platform.on("message", (topic: string) => messages.push(topic));
  platform.subscribeTopic(`custom/${deviceId}`); // before pairing: remembered for later

  const obs = await observer();
  try {
    platform.init();
    await waitFor("pairing $state=ready", async () =>
      (await retained(`prefix/${deviceId}/$state`)) === DeviceStatus.ready);

    // the pairing namespace is temporary: attributes must not stay retained on the broker
    const pairingName = await retained(`prefix/${deviceId}/$name`);
    if (pairingName !== null) throw new Error(`pairing attribute retained: ${pairingName}`);

    await obs.publishAsync(`prefix/${deviceId}/$config/apiKey/set`, "new-key");
    await waitFor("paired $state=ready", async () =>
      (await retained(`v2/user/${deviceId}/$state`)) === DeviceStatus.ready);
    if (JSON.parse(storage.data[deviceId]).apiKey !== "new-key") throw new Error("apiKey not stored");

    await obs.publishAsync(`custom/${deviceId}`, "hello");
    await waitFor("custom topic message", () => messages.includes(`custom/${deviceId}`));
  } finally {
    await platform.disconnect();
    await obs.endAsync(true);
    proxy.close();
  }
});

Deno.test("retained flag is applied to values and attributes in paired mode", opts, async () => {
  const proxy = new FlakyProxy();
  const deviceId = uniqueId("dev");
  const prefix = `v2/user/${deviceId}`;
  const platform = new Platform(deviceId, "user", "Device", "mqtt://127.0.0.1", proxy.port, memoryStorage({
    [deviceId]: JSON.stringify({ apiKey: "key" }),
  }));
  const node = platform.addNode("node", "Node", ComponentType.sensor);
  const temperature = node.addProperty({
    propertyId: "temperature",
    name: "Temperature",
    dataType: PropertyDataType.float,
    retained: true,
  });
  const event = node.addProperty({ propertyId: "event", name: "Event", dataType: PropertyDataType.string });

  try {
    platform.init();
    await waitFor("connected", async () => (await retained(`${prefix}/$state`)) === DeviceStatus.ready);

    temperature.setValue("21.5");
    event.setValue("pressed");
    await waitFor("retained value", async () => (await retained(`${prefix}/node/temperature`)) === "21.5");
    const eventValue = await retained(`${prefix}/node/event`);
    if (eventValue !== null) throw new Error(`non-retained property was retained: ${eventValue}`);

    const attributes = {
      [`${prefix}/$name`]: "Device",
      [`${prefix}/$nodes`]: "node",
      [`${prefix}/node/$type`]: ComponentType.sensor,
      [`${prefix}/node/$properties`]: "temperature,event",
      [`${prefix}/node/temperature/$datatype`]: PropertyDataType.float,
      [`${prefix}/node/temperature/$retained`]: "true",
    };
    for (const [topic, expected] of Object.entries(attributes)) {
      const actual = await retained(topic);
      if (actual !== expected) throw new Error(`${topic}: expected retained ${expected}, got ${actual}`);
    }
  } finally {
    await platform.disconnect();
    proxy.close();
  }
});

Deno.test("sensitive values are never logged and callbacks see whether a set was retained", opts, async () => {
  const deviceId = uniqueId("dev");
  const prefix = `v2/user/${deviceId}`;
  const platform = new Platform(deviceId, "user", "Device", `mqtt://${BROKER.hostname}`, BROKER.port, memoryStorage({
    [deviceId]: JSON.stringify({ apiKey: "key" }),
  }));
  const calls: { value: string; retained: boolean }[] = [];
  platform.addNode("node", "Node", ComponentType.generic).addProperty({
    propertyId: "code",
    name: "Code",
    dataType: PropertyDataType.string,
    settable: true,
    sensitive: true,
    callback: (value, { retained }) => void calls.push({ value, retained }),
  });

  const logged: string[] = [];
  const originalDebug = logger.debug;
  logger.debug = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
    return [];
  };
  let connects = 0;
  platform.on("connect", () => connects++);

  const obs = await observer();
  try {
    // retained before the device subscribes -> replayed by the broker with the retain flag
    await obs.publishAsync(`${prefix}/node/code/set`, "secret-retained", { retain: true });
    platform.init();
    await waitFor("connected", () => connects === 1);
    await waitFor("retained set delivered", () => calls.length === 1);
    await obs.publishAsync(`${prefix}/node/code/set`, "", { retain: true }); // clear it
    await obs.publishAsync(`${prefix}/node/code/set`, "secret-live");
    await waitFor("live set delivered", () => calls.some((c) => c.value === "secret-live"));

    if (!calls[0].retained || calls[0].value !== "secret-retained") throw new Error(`retained flag missing: ${JSON.stringify(calls)}`);
    if (calls.find((c) => c.value === "secret-live")?.retained !== false) throw new Error(`live set marked retained: ${JSON.stringify(calls)}`);
    if (logged.some((line) => line.includes("secret"))) throw new Error(`sensitive value logged: ${logged.filter((l) => l.includes("secret"))}`);
  } finally {
    logger.debug = originalDebug;
    await platform.disconnect();
    await obs.endAsync(true);
  }
});
