import { MqttClient } from "npm:mqtt@^5.16.0";
import { ComponentType } from "./type.ts";
import { Property, PropertyArgs, SetMeta } from "./property.ts";

export interface NodeArgs {
  nodeId: string;
  name: string;
  componentType: ComponentType;
}
export class Node {
  nodeId: string;
  name: string;
  componentType: ComponentType;
  properties: Property[] = [];

  constructor({ nodeId, name, componentType }: NodeArgs) {
    this.nodeId = nodeId;
    this.name = name;
    this.componentType = componentType;
  }

  addProperty = (args: PropertyArgs) => {
    const property = new Property(args);
    this.properties.push(property);

    return property;
  };

  /** Topics of settable properties, subscribed by the platform on connect */
  setTopics = (devicePrefix: string) => {
    const nodePrefix = `${devicePrefix}/${this.nodeId}`;
    return this.properties.flatMap(property => property.settable ? [property.setTopic(nodePrefix)] : [])
  }

  handleMessage = (devicePrefix: string, topic: string, value: string, meta?: SetMeta) => {
    const nodePrefix = `${devicePrefix}/${this.nodeId}`;
    this.properties.forEach(property => {
      if (property.settable && topic === property.setTopic(nodePrefix)) property.handleSet(value, meta)
    })
  }

  /** Whether the topic is the set topic of a property marked `sensitive` */
  isSensitiveTopic = (devicePrefix: string, topic: string) => {
    const nodePrefix = `${devicePrefix}/${this.nodeId}`;
    return this.properties.some(property => property.sensitive && topic === property.setTopic(nodePrefix))
  }

  publishValues = () => {
    this.properties.forEach(property => property.publishValue())
  }

  updateClient = (devicePrefix: string, client: MqttClient, retainAllowed = false) => {
    const nodePrefix = `${devicePrefix}/${this.nodeId}`;
    this.properties.forEach(property => property.updateClient(nodePrefix, client, retainAllowed))
  }

  advertise = (devicePrefix: string, client: MqttClient, retain = false) => {
    const nodePrefix = `${devicePrefix}/${this.nodeId}`;
    client.publish(`${nodePrefix}/$name`, this.name, { retain });
    client.publish(`${nodePrefix}/$type`, this.componentType, { retain });
    client.publish(`${nodePrefix}/$properties`, this.properties.map((prop) => prop.propertyId).join(), { retain });

    this.properties.forEach(property => property.advertise(nodePrefix, client, retain))
  };
}
