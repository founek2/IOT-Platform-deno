import { MqttClient } from "npm:mqtt@5";
import { PropertyClass, PropertyDataType } from "./type.ts";
import { logger } from "./logger/index.ts";
import { Buffer } from "node:buffer";

export type CallbackFn = (value: string) => (Promise<boolean | void> | boolean | void);
export interface PropertyArgs {
    propertyId: string;
    name: string;
    dataType: PropertyDataType;
    propertyClass?: PropertyClass;
    unitOfMeasurement?: string;
    format?: string;
    settable?: boolean;
    retained?: boolean;
    callback?: CallbackFn;
}
export class Property {
    propertyId: string;
    name: string;
    dataType: PropertyDataType;
    propertyClass?: PropertyClass;
    unitOfMeasurement?: string;
    format?: string;
    settable?: boolean;
    retained?: boolean;
    value: string | Buffer | undefined;
    callback?: CallbackFn;
    propertyTopic?: string
    client?: MqttClient
    /** Whether values are published with the retain flag, see updateClient */
    private retainValue = false

    constructor({
        propertyId,
        name,
        dataType,
        propertyClass,
        unitOfMeasurement,
        format,
        settable,
        retained,
        callback,
    }: PropertyArgs) {
        this.propertyId = propertyId;
        this.name = name;
        this.dataType = dataType;
        this.callback = callback;
        this.propertyClass = propertyClass;
        this.unitOfMeasurement = unitOfMeasurement;
        this.format = format;
        this.settable = settable;
        this.retained = retained;
    }

    /**
     * @param retain attributes are retained in paired mode (Homie), not in the temporary pairing namespace
     */
    advertise = (nodePrefix: string, client: MqttClient, retain = false) => {
        const propertyPrefix = `${nodePrefix}/${this.propertyId}`;
        const { name, dataType, unitOfMeasurement, propertyClass, format, settable, retained } = this;
        const publish = (attribute: string, value: string) =>
            client.publish(`${propertyPrefix}/${attribute}`, value, { retain });

        if (name) publish("$name", name);
        if (unitOfMeasurement) publish("$unit", unitOfMeasurement);
        if (dataType) publish("$datatype", dataType);
        if (propertyClass) publish("$class", propertyClass);
        if (format) publish("$format", format);
        if (settable) publish("$settable", settable.toString());
        if (retained) publish("$retained", retained.toString());
    };

    setTopic = (nodePrefix: string) => `${nodePrefix}/${this.propertyId}/set`

    handleSet = async (newValue: string) => {
        logger.debug("Recieved:", this.propertyId, newValue)
        try {
            const result = this.callback ? await this.callback(newValue) : true;
            if (result || result === undefined) this.setValue(newValue)
        } catch (err) {
            logger.error(`callback of property ${this.propertyId} failed`, err)
        }
    }

    /** Values set while offline are not queued, the latest one is republished on connect */
    private publish = (newValue: string | Buffer) => {
        if (!this.propertyTopic || !this.client) logger.warning("Missing either propertyTopic or client")
        else if (this.client.connected) this.client.publish(this.propertyTopic, newValue, { retain: this.retainValue })
        else logger.debug("Client not connected, value will be published on connect")
    }

    setValue = (newValue: string | Buffer) => {
        this.publish(newValue)
        this.value = newValue;
    }

    getValue = () => {
        return this.value;
    }

    publishValue = () => {
        if (this.value !== undefined) this.publish(this.value)
    }

    /**
     * @param retainAllowed values of `retained` properties are retained only in paired mode
     */
    updateClient = (nodePrefix: string, client: MqttClient, retainAllowed = false) => {
        this.client = client;
        this.propertyTopic = `${nodePrefix}/${this.propertyId}`;
        this.retainValue = retainAllowed && this.retained === true;
    }
}