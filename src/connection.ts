import { ComponentType, DeviceCommand } from "./type.ts";
import type * as mqtt from "npm:mqtt@^5.16.0";
import { Node } from "./node.ts";
import type { ILocalStorage } from "./storage.ts";
import { Property, PropertyArgs } from "./property.ts";
import { Buffer } from "node:buffer";
import connect from "./mqtt.ts";
import { logger } from "./logger/index.ts";
import { EventEmitter } from "./eventEmitter.ts";
import { getEnv } from "./logger/getEnv.ts";

export enum DeviceStatus {
  disconnected = "disconnected",
  lost = "lost",
  error = "error",
  alert = "alert",
  sleeping = "sleeping",
  restarting = "restarting",
  ready = "ready",
  init = "init",
  paired = "paired",
}

interface store {
  apiKey: string;
}

type Mode = "pairing" | "paired";

const PAIRING_PREFIX = "prefix";
/** How long a graceful disconnect may take before the socket is dropped. */
const CLOSE_TIMEOUT_MS = 5000;

export class Platform extends EventEmitter {
  deviceId: string;
  deviceName: string;
  meta: null | store = null;
  userName: string;
  client: mqtt.MqttClient;
  prefix = PAIRING_PREFIX;
  nodes: Node[] = [];
  sensorCnt = -1;
  status: DeviceStatus = DeviceStatus.lost;
  mqttHost: string;
  mqttPort: number;
  localStorage: ILocalStorage;

  /** Extra topics registered via subscribeTopic, (re)subscribed on every connect in paired mode. */
  private customTopics = new Set<string>();
  /** Serializes client shutdown/startup so two clients never share the clientId at once. */
  private lifecycle: Promise<void> = Promise.resolve();

  constructor(
    deviceId: string,
    userName: string,
    deviceName: string,
    mqttHost: string,
    mqttPort: number,
    localStorage: ILocalStorage,
  ) {
    super();
    this.deviceId = deviceId;
    this.userName = userName;
    this.deviceName = deviceName;
    this.mqttHost = mqttHost;
    this.mqttPort = mqttPort;
    // assigned by init()
    this.client = undefined as any;
    this.localStorage = localStorage;

    const storedItem = this.localStorage.getItem(this.deviceId);
    if (storedItem) this.meta = JSON.parse(storedItem);
  }

  init = () => this.start(this.isPaired() ? "paired" : "pairing");

  connect = () => this.start("paired");

  connectPairing = () => this.start("pairing");

  isPaired = () => {
    return this.meta;
  };

  forgot = () => {
    this.meta = null;
    this.prefix = PAIRING_PREFIX;
    this.localStorage.removeItem(this.deviceId);
  };

  mqttParams = (userName: string, password: string): mqtt.IClientOptions => {
    return {
      username: userName,
      password: password,
      port: this.mqttPort,
      rejectUnauthorized: false,
      keepalive: 30,
      will: {
        topic: this.stateTopic(),
        payload: Buffer.from(DeviceStatus.lost, "utf-8"),
        retain: true,
        qos: 1,
      },
      clientId: `mqttjs_${this.deviceId}`,
      // Subscriptions are re-done in onConnect, together with everything else.
      resubscribe: false,
      // Connect only after the previous client is fully closed (see start).
      manualConnect: true,
      // mqtt.js >= 5.16 stops for good after a refused CONNACK (e.g. the auth backend briefly unavailable)
      reconnectOnConnackError: true,
    };
  };

  /**
   * Replace the current client with a fresh one for the given mode.
   * Every mode switch (pairing -> paired, restart, reset, invalid apiKey) goes through here.
   * Reconnects after network failures are handled by mqtt.js itself and only trigger onConnect.
   */
  private start = (mode: Mode): Promise<void> => {
    if (mode === "paired" && this.meta === null) {
      logger.error("cant connect without apiKey");
      return this.lifecycle;
    }

    const previous = this.client;

    this.prefix = mode === "paired" ? `v2/${this.userName}` : PAIRING_PREFIX;
    const client = mode === "paired"
      ? connect(this.mqttHost, this.mqttParams(`device=${this.userName}/${this.deviceId}`, this.meta!.apiKey))
      : connect(this.mqttHost, this.mqttParams(`guest=${this.deviceId}`, this.userName));
    this.client = client;
    this.nodes.forEach((node) => node.updateClient(this.getDevicePrefix(), client, mode === "paired"));

    // Events of a replaced client (still closing) must be ignored.
    const current = () => this.client === client;
    client.on("connect", () => current() && this.onConnect(mode, client));
    client.on("close", () => current() && (this.status = DeviceStatus.lost));
    client.on("message", (topic, payload, packet) => current() && this.onMessage(mode, topic, payload, packet.retain));
    client.on("error", (err: any) => {
      if (current() && mode === "paired" && err.code === 4 && getEnv("NODE_ENV") !== "production") {
        logger.error("Invalid userName/password, forgeting apiKey");
        this.forgot();
        this.start("pairing");
      }
    });

    this.lifecycle = this.lifecycle
      .then(() => previous && this.close(previous))
      .then(() => {
        // a newer start() may have replaced this client in the meantime
        if (current()) client.connect();
      })
      .catch((err) => void logger.error("mqtt lifecycle error", err));
    return this.lifecycle;
  };

  /** Runs on the first connect and on every automatic reconnect. */
  private onConnect = (mode: Mode, client: mqtt.MqttClient) => {
    logger.info(`mqtt connected (${mode})`);
    const devicePrefix = this.getDevicePrefix();

    this.publishStatus(DeviceStatus.init);

    const topics = [`${devicePrefix}/$cmd/set`];
    if (mode === "pairing") topics.push(`${devicePrefix}/$config/apiKey/set`);
    else {
      this.nodes.forEach((node) => topics.push(...node.setTopics(devicePrefix)));
      topics.push(...this.customTopics);
    }
    client.subscribe(topics);

    this.advertise();
    // republish last known values, anything set while offline was not sent
    this.nodes.forEach((node) => node.publishValues());

    this.publishStatus(DeviceStatus.ready);
    if (mode === "paired") this.emit("connect", client);
  };

  private onMessage = (mode: Mode, topic: string, payload: Buffer, retained = false) => {
    const devicePrefix = this.getDevicePrefix();
    const message = payload.toString();
    const sensitive = topic === `${devicePrefix}/$config/apiKey/set` ||
      this.nodes.some((node) => node.isSensitiveTopic(devicePrefix, topic));
    logger.debug("message", topic, sensitive ? "<redacted>" : message);

    if (topic === `${devicePrefix}/$cmd/set`) {
      if (message === DeviceCommand.restart) {
        logger.warning("Restarting...");
        this.start(mode);
      } else if (message === DeviceCommand.reset) {
        logger.info("Reseting...");
        this.forgot();
        this.start("pairing");
      }
      return;
    }

    if (mode === "pairing") {
      if (topic === `${devicePrefix}/$config/apiKey/set`) {
        this.meta = { apiKey: message };
        this.localStorage.setItem(this.deviceId, JSON.stringify(this.meta));
        logger.info("GOT apiKey -> reconect");
        this.publishStatus(DeviceStatus.paired);
        this.start("paired");
      }
      return;
    }

    this.nodes.forEach((node) => node.handleMessage(devicePrefix, topic, message, { retained }));
    this.emit("message", topic, payload);
  };

  /** Gracefully disconnect a client so the broker does not publish its will. */
  private close = async (client: mqtt.MqttClient) => {
    // A closed client must never reconnect. With manualConnect, mqtt.js resets `disconnecting` once end()
    // finishes, so a late socket "close" (end() called while still connecting) would start the reconnect
    // timer and the zombie would fight the replacement client over the same clientId forever.
    client.options.reconnectPeriod = 0;
    if (!client.stream) return; // never connected

    // Whatever happens, the connection must be gone once close() resolves, or a replacement client
    // would fight it over the same clientId.
    const drop = (reason: string, err?: unknown) => {
      logger.warning(`mqtt ${reason}, dropping connection`, ...(err === undefined ? [] : [err]));
      client.stream.destroy();
    };

    if (!client.connected) {
      try {
        await client.endAsync(true);
      } catch (err) {
        drop("forced disconnect failed", err);
      }
      return;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const stateTopic = client.options.will?.topic;
      if (stateTopic) client.publish(stateTopic, DeviceStatus.disconnected, { retain: true });

      const timeout = new Promise<"timeout">((resolve) => timer = setTimeout(() => resolve("timeout"), CLOSE_TIMEOUT_MS));
      const result = await Promise.race([client.endAsync(), timeout]);
      if (result === "timeout") drop("graceful disconnect timed out");
    } catch (err) {
      drop("graceful disconnect failed", err);
    } finally {
      clearTimeout(timer);
    }
  };

  addNode = (nodeId: string, name: string, componentType: ComponentType) => {
    const node = new Node({ nodeId, name, componentType });
    this.nodes.push(node);
    return node;
  };

  addSensor = (args: PropertyArgs) => {
    const node = this.addNode(
      "sensor" + ++this.sensorCnt,
      args.name,
      ComponentType.sensor,
    );
    node.addProperty(args);
  };

  /** $state is retained, same as the will, so it always reflects the latest state. */
  publishStatus = (status: DeviceStatus) => {
    this.status = status;
    if (!this.client?.connected) return;

    const topic = this.stateTopic();
    this.client.publish(topic, status, { retain: true });
    logger.debug("Publishing status", topic, status);
  };

  getDevicePrefix = () => `${this.prefix}/${this.deviceId}`;

  private stateTopic = () => `${this.getDevicePrefix()}/$state`;

  private isPairedMode = () => this.prefix !== PAIRING_PREFIX;

  /**
   * Advertise all features, nodes and properties.
   * Attributes are retained in paired mode; the pairing namespace is temporary, so nothing is retained there.
   */
  advertise = () => {
    const devicePrefix = this.getDevicePrefix();
    const retain = this.isPairedMode();
    this.client.publish(`${devicePrefix}/$name`, this.deviceName, { retain });
    this.client.publish(`${devicePrefix}/$realm`, this.userName, { retain });
    this.client.publish(`${devicePrefix}/$nodes`, this.nodes.map((node) => node.nodeId).join(), { retain });

    this.nodes.forEach((node) => node.advertise(devicePrefix, this.client, retain));
  };

  publishPropertyData = (
    propertyId: string,
    value: string | ((node: Node, property: Property) => string),
  ) => {
    const node = this.nodes.find(({ properties }) => properties.some((prop) => prop.propertyId === propertyId));
    const property = node?.properties.find((prop) => prop.propertyId === propertyId);
    if (!node || !property) {
      return logger.error(`unable to locate node with property ${propertyId}`);
    }

    const finalValue = typeof value === "function" ? value(node, property) : value;

    property.setValue(finalValue);
  };

  disconnect = () => {
    const client = this.client;
    this.lifecycle = this.lifecycle
      .then(() => client && this.close(client))
      .then(() => void (this.status = DeviceStatus.disconnected))
      .catch((err) => void logger.error("mqtt lifecycle error", err));
    return this.lifecycle;
  };

  /**
   * Will register topic once paired with platform
   * @param topic string
   */
  subscribeTopic = (topic: string) => {
    this.customTopics.add(topic);
    if (this.isPairedMode() && this.client?.connected) this.client.subscribe(topic);
  };
}
