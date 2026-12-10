// Wire protocol shared by the gateway, the client provider and the tests.
// Framing is lib0 varint encoding, the same one y-protocols uses, so message
// types 0 and 1 are compatible with y-websocket; types 2..5 are my additions.
import * as encoding from "lib0/encoding";
import * as decoding from "lib0/decoding";

export const MSG_SYNC = 0;
export const MSG_AWARENESS = 1;
export const MSG_ACK = 2; // server -> client: EDIT `seq` is committed in Postgres
export const MSG_EDIT = 3; // client -> server: an update the client wants acknowledged
export const MSG_HELLO = 4; // server -> client, first frame after the upgrade
export const MSG_UPDATE_T = 5; // server -> client: update that carries a trace context

export const SYNC_STEP1 = 0;
export const SYNC_STEP2 = 1;
export const SYNC_UPDATE = 2;

export const ROLE_VIEWER = 0;
export const ROLE_EDITOR = 1;

export const CLOSE = {
  NORMAL: 1000,
  GOING_AWAY: 1001,
  UNSUPPORTED: 1003,
  RESTART: 1012,
  TRY_AGAIN: 1013,
  PROTOCOL: 4400,
  UNAUTHORIZED: 4401,
  FORBIDDEN: 4403,
  NOT_FOUND: 4404,
  RATE_LIMIT: 4429,
} as const;

export const MAX_UPDATE_BYTES = 1 << 20;

const frame = (type: number, write: (e: encoding.Encoder) => void): Uint8Array => {
  const e = encoding.createEncoder();
  encoding.writeVarUint(e, type);
  write(e);
  return encoding.toUint8Array(e);
};

export const encodeSyncStep1 = (stateVector: Uint8Array) =>
  frame(MSG_SYNC, (e) => {
    encoding.writeVarUint(e, SYNC_STEP1);
    encoding.writeVarUint8Array(e, stateVector);
  });
export const encodeSyncStep2 = (update: Uint8Array) =>
  frame(MSG_SYNC, (e) => {
    encoding.writeVarUint(e, SYNC_STEP2);
    encoding.writeVarUint8Array(e, update);
  });
export const encodeSyncUpdate = (update: Uint8Array) =>
  frame(MSG_SYNC, (e) => {
    encoding.writeVarUint(e, SYNC_UPDATE);
    encoding.writeVarUint8Array(e, update);
  });
export const encodeAwareness = (update: Uint8Array) =>
  frame(MSG_AWARENESS, (e) => encoding.writeVarUint8Array(e, update));
export const encodeAck = (seq: number) => frame(MSG_ACK, (e) => encoding.writeVarUint(e, seq));
export const encodeEdit = (seq: number, traceparent: string, update: Uint8Array) =>
  frame(MSG_EDIT, (e) => {
    encoding.writeVarUint(e, seq);
    encoding.writeVarString(e, traceparent);
    encoding.writeVarUint8Array(e, update);
  });
export const encodeHello = (gatewayId: string, role: number, serverTimeMs: number) =>
  frame(MSG_HELLO, (e) => {
    encoding.writeVarString(e, gatewayId);
    encoding.writeVarUint(e, role);
    encoding.writeVarUint(e, Math.floor(serverTimeMs));
  });
export const encodeUpdateT = (traceparent: string, update: Uint8Array) =>
  frame(MSG_UPDATE_T, (e) => {
    encoding.writeVarString(e, traceparent);
    encoding.writeVarUint8Array(e, update);
  });

export const decoder = (bytes: Uint8Array) => decoding.createDecoder(bytes);
export const readType = (d: decoding.Decoder) => decoding.readVarUint(d);
export const readUint = (d: decoding.Decoder) => decoding.readVarUint(d);
export const readBytes = (d: decoding.Decoder) => decoding.readVarUint8Array(d);
export const readString = (d: decoding.Decoder) => decoding.readVarString(d);

export interface Edit { seq: number; traceparent: string; update: Uint8Array }
export const readEdit = (d: decoding.Decoder): Edit => ({
  seq: decoding.readVarUint(d),
  traceparent: decoding.readVarString(d),
  update: decoding.readVarUint8Array(d),
});
export interface Hello { gatewayId: string; role: number; serverTimeMs: number }
export const readHello = (d: decoding.Decoder): Hello => ({
  gatewayId: decoding.readVarString(d),
  role: decoding.readVarUint(d),
  serverTimeMs: decoding.readVarUint(d),
});

// ---- Redis envelope: collab:doc:<docId> -------------------------------------
export const ENV_UPDATE = 0;
export const ENV_AWARENESS = 1;
export const ENV_PRESENCE_REQ = 3; // "I just opened this room: send me the awareness states of your local clients"
export const ENV_STATE_REQ = 4; // "I just opened this room and loaded Postgres; payload = my state vector: send me what I lack"
export const ENV_RESYNC = 2; // "I could not publish for a while: read Postgres again" (payload empty)
export interface Envelope {
  kind: number;
  origin: string; // gateway id that published it; a gateway ignores its own
  tRecvMs: number; // when the origin gateway received the edit (for the latency metric)
  traceparent: string;
  payload: Uint8Array;
}
export const encodeEnvelope = (env: Envelope): Uint8Array => {
  const e = encoding.createEncoder();
  encoding.writeVarUint(e, env.kind);
  encoding.writeVarString(e, env.origin);
  encoding.writeFloat64(e, env.tRecvMs);
  encoding.writeVarString(e, env.traceparent);
  encoding.writeVarUint8Array(e, env.payload);
  return encoding.toUint8Array(e);
};
export const decodeEnvelope = (bytes: Uint8Array): Envelope => {
  const d = decoding.createDecoder(bytes);
  return {
    kind: decoding.readVarUint(d),
    origin: decoding.readVarString(d),
    tRecvMs: decoding.readFloat64(d),
    traceparent: decoding.readVarString(d),
    payload: decoding.readVarUint8Array(d),
  };
};

export const channelFor = (docId: string) => `collab:doc:${docId}`;
