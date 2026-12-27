import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import type { ControlMessage } from './types.ts';

export const MSG_SYNC = 0;
export const SYNC_STEP_1 = 0;
export const SYNC_STEP_2 = 1;
export const SYNC_UPDATE = 2;

export const MSG_AWARENESS = 1;
export const MSG_CONTROL = 2;

export type DecodedMessage =
  | { kind: 'syncStep1'; payload: Uint8Array }
  | { kind: 'syncStep2'; payload: Uint8Array }
  | { kind: 'syncUpdate'; payload: Uint8Array }
  | { kind: 'awareness'; payload: Uint8Array }
  | { kind: 'control'; data: ControlMessage };

export function encodeSyncStep1(stateVector: Uint8Array): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, MSG_SYNC);
  encoding.writeVarUint(encoder, SYNC_STEP_1);
  encoding.writeVarUint8Array(encoder, stateVector);
  return encoding.toUint8Array(encoder);
}

export function encodeSyncStep2(update: Uint8Array): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, MSG_SYNC);
  encoding.writeVarUint(encoder, SYNC_STEP_2);
  encoding.writeVarUint8Array(encoder, update);
  return encoding.toUint8Array(encoder);
}

export function encodeSyncUpdate(update: Uint8Array): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, MSG_SYNC);
  encoding.writeVarUint(encoder, SYNC_UPDATE);
  encoding.writeVarUint8Array(encoder, update);
  return encoding.toUint8Array(encoder);
}

export function encodeAwareness(awarenessUpdate: Uint8Array): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, MSG_AWARENESS);
  encoding.writeVarUint8Array(encoder, awarenessUpdate);
  return encoding.toUint8Array(encoder);
}

export function encodeControl(data: ControlMessage): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, MSG_CONTROL);
  encoding.writeVarString(encoder, JSON.stringify(data));
  return encoding.toUint8Array(encoder);
}

export function decodeMessage(data: Uint8Array): DecodedMessage {
  const decoder = decoding.createDecoder(data);
  const messageType = decoding.readVarUint(decoder);

  if (messageType === MSG_SYNC) {
    const syncType = decoding.readVarUint(decoder);
    const payload = decoding.readVarUint8Array(decoder);
    if (syncType === SYNC_STEP_1) {
      return { kind: 'syncStep1', payload };
    }
    if (syncType === SYNC_STEP_2) {
      return { kind: 'syncStep2', payload };
    }
    if (syncType === SYNC_UPDATE) {
      return { kind: 'syncUpdate', payload };
    }
    throw new Error(`Unknown sync sub-type: ${syncType}`);
  }

  if (messageType === MSG_AWARENESS) {
    const payload = decoding.readVarUint8Array(decoder);
    return { kind: 'awareness', payload };
  }

  if (messageType === MSG_CONTROL) {
    const raw = decoding.readVarString(decoder);
    const parsed = JSON.parse(raw) as ControlMessage;
    return { kind: 'control', data: parsed };
  }

  throw new Error(`Unknown wire message type: ${messageType}`);
}
