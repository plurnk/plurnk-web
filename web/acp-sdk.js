// {§web-browser-security} Initialize jitless schema validation before any ACP SDK or @plurnk/plurnk-acp/client module loads.
import "./schema-validation.js";
import {
    PROTOCOL_VERSION as sdkProtocolVersion,
    client as sdkClient,
    methods as sdkMethods,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { createHttpStream as sdkCreateHttpStream } from "@agentclientprotocol/sdk/experimental/http-client";
import { createWebSocketStream as sdkCreateWebSocketStream } from "@agentclientprotocol/sdk/experimental/ws-client";
import {
    ElicitationGateController as sdkElicitationGateController,
    PermissionGateController as sdkPermissionGateController,
    classifyPreFlightDisconnect as sdkClassifyPreFlightDisconnect,
    normalizeAcpUrl as sdkNormalizeAcpUrl,
    toAcpWebSocketUrl as sdkToAcpWebSocketUrl,
} from "@plurnk/plurnk-acp/client";

/** @typedef {InstanceType<typeof sdkElicitationGateController>} ElicitationGateController */
/** @typedef {InstanceType<typeof sdkPermissionGateController>} PermissionGateController */

export const PROTOCOL_VERSION = sdkProtocolVersion;
export const client = sdkClient;
export const methods = sdkMethods;
export const createHttpStream = sdkCreateHttpStream;
export const createWebSocketStream = sdkCreateWebSocketStream;
export const ElicitationGateController = sdkElicitationGateController;
export const PermissionGateController = sdkPermissionGateController;
export const classifyPreFlightDisconnect = sdkClassifyPreFlightDisconnect;
export const normalizeAcpUrl = sdkNormalizeAcpUrl;
export const toAcpWebSocketUrl = sdkToAcpWebSocketUrl;
