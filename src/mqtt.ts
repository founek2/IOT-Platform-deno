import mqtt, { MqttClient } from 'npm:mqtt@^5.16.0';
import { logger } from './logger/index.ts';

export default function connect(brokerUrl: string, config: mqtt.IClientOptions) {
    logger.debug(`Creating MQTT client host=${brokerUrl}:${config.port} username=${config.username}`);
    const client = mqtt.connect(brokerUrl, config);

    applyLogging(client)

    return client;
}

function applyLogging(cl: MqttClient) {
    cl.on('offline', () => logger.warning('mqtt offline, reconnecting'));
    cl.on('reconnect', () => logger.debug('mqtt reconnect attempt'));
    cl.on('close', () => logger.debug('mqtt connection closed'));
    cl.on('error', (err) => logger.warning('mqtt error', err.message));
}
