export type ProtobufWireType = 0 | 1 | 2 | 5;

export type ProtobufField =
  | { fieldNumber: number; wireType: 0; value: bigint }
  | { fieldNumber: number; wireType: 1; value: bigint }
  | { fieldNumber: number; wireType: 2; value: Uint8Array }
  | { fieldNumber: number; wireType: 5; value: number };

export class ProtobufDecodeError extends Error {
  constructor(message: string) {
    super(`Invalid protobuf: ${message}`);
    this.name = "ProtobufDecodeError";
  }
}

const MAX_FIELD_NUMBER = 0x1fffffff;
const MAX_VARINT_BYTES = 10;

interface VarintResult {
  value: bigint;
  offset: number;
}

function readVarint(
  data: Uint8Array,
  start: number,
  maxBytes = MAX_VARINT_BYTES,
): VarintResult {
  let value = 0n;
  let offset = start;

  for (let index = 0; index < maxBytes; index++) {
    if (offset >= data.length) {
      throw new ProtobufDecodeError("truncated varint");
    }

    const byte = data[offset++];
    if (index === MAX_VARINT_BYTES - 1 && byte > 1) {
      throw new ProtobufDecodeError("varint exceeds 64 bits");
    }

    value |= BigInt(byte & 0x7f) << BigInt(index * 7);
    if ((byte & 0x80) === 0) {
      if (index > 0 && (byte & 0x7f) === 0) {
        throw new ProtobufDecodeError("non-canonical varint");
      }
      return { value, offset };
    }
  }

  throw new ProtobufDecodeError("varint is too long");
}

/**
 * Decode the four protobuf wire types TokenArena needs. Every field is consumed,
 * including unknown field numbers, so callers can select known fields without
 * implementing separate skip logic. Groups and invalid encodings are rejected.
 */
export function decodeProtobuf(data: Uint8Array): ProtobufField[] {
  if (!(data instanceof Uint8Array)) {
    throw new ProtobufDecodeError("expected a Uint8Array");
  }

  const fields: ProtobufField[] = [];
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let offset = 0;

  while (offset < data.length) {
    const tag = readVarint(data, offset, 5);
    offset = tag.offset;
    if (tag.value > 0xffffffffn) {
      throw new ProtobufDecodeError("tag exceeds 32 bits");
    }

    const fieldNumber = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 0x07n);
    if (fieldNumber < 1 || fieldNumber > MAX_FIELD_NUMBER) {
      throw new ProtobufDecodeError("field number is out of range");
    }

    switch (wireType) {
      case 0: {
        const value = readVarint(data, offset);
        offset = value.offset;
        fields.push({ fieldNumber, wireType, value: value.value });
        break;
      }
      case 1: {
        if (data.length - offset < 8) {
          throw new ProtobufDecodeError("truncated fixed64 field");
        }
        fields.push({
          fieldNumber,
          wireType,
          value: view.getBigUint64(offset, true),
        });
        offset += 8;
        break;
      }
      case 2: {
        const length = readVarint(data, offset);
        offset = length.offset;
        if (length.value > BigInt(data.length - offset)) {
          throw new ProtobufDecodeError("truncated length-delimited field");
        }
        const end = offset + Number(length.value);
        fields.push({
          fieldNumber,
          wireType,
          value: data.subarray(offset, end),
        });
        offset = end;
        break;
      }
      case 5: {
        if (data.length - offset < 4) {
          throw new ProtobufDecodeError("truncated fixed32 field");
        }
        fields.push({
          fieldNumber,
          wireType,
          value: view.getUint32(offset, true),
        });
        offset += 4;
        break;
      }
      default:
        throw new ProtobufDecodeError(`unsupported wire type ${wireType}`);
    }
  }

  return fields;
}

/** Return the last occurrence, matching protobuf singular-field semantics. */
export function getProtobufField(
  fields: readonly ProtobufField[],
  fieldNumber: number,
): ProtobufField | undefined {
  for (let index = fields.length - 1; index >= 0; index--) {
    const field = fields[index];
    if (field?.fieldNumber === fieldNumber) return field;
  }
  return undefined;
}

export function getProtobufVarint(
  fields: readonly ProtobufField[],
  fieldNumber: number,
): bigint | undefined {
  const field = getProtobufField(fields, fieldNumber);
  if (!field) return undefined;
  if (field.wireType !== 0) {
    throw new ProtobufDecodeError(
      `field ${fieldNumber} must use wire type 0, got ${field.wireType}`,
    );
  }
  return field.value;
}

export function getProtobufBytes(
  fields: readonly ProtobufField[],
  fieldNumber: number,
): Uint8Array | undefined {
  const field = getProtobufField(fields, fieldNumber);
  if (!field) return undefined;
  if (field.wireType !== 2) {
    throw new ProtobufDecodeError(
      `field ${fieldNumber} must use wire type 2, got ${field.wireType}`,
    );
  }
  return field.value;
}

export function getProtobufMessage(
  fields: readonly ProtobufField[],
  fieldNumber: number,
): ProtobufField[] | undefined {
  const bytes = getProtobufBytes(fields, fieldNumber);
  return bytes ? decodeProtobuf(bytes) : undefined;
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export function getProtobufString(
  fields: readonly ProtobufField[],
  fieldNumber: number,
): string | undefined {
  const bytes = getProtobufBytes(fields, fieldNumber);
  if (!bytes) return undefined;
  try {
    return utf8Decoder.decode(bytes);
  } catch {
    throw new ProtobufDecodeError(`field ${fieldNumber} is not valid UTF-8`);
  }
}
