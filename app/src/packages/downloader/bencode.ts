export interface ParsedTorrentFileEntry {
  path: string;
  length: number;
}

export interface ParsedTorrentInfo {
  infoHash: string;
  name: string;
  length: number;
  files: ParsedTorrentFileEntry[];
}

type BencodeValue = number | Uint8Array | BencodeValue[] | { [key: string]: BencodeValue };

const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Encode raw binary bytes as base64 without Node `Buffer`.
 */
export function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length)));
  }
  return btoa(binary);
}

interface DecodeState {
  offset: number;
  infoStart?: number;
  infoEnd?: number;
}

function decodeInteger(bytes: Uint8Array, state: DecodeState): number {
  state.offset += 1; // skip 'i'
  const start = state.offset;
  while (state.offset < bytes.length && bytes[state.offset] !== 0x65 /* 'e' */) {
    state.offset += 1;
  }
  if (state.offset >= bytes.length) {
    throw new Error("Invalid bencode integer: missing terminator");
  }
  const raw = utf8Decoder.decode(bytes.subarray(start, state.offset));
  state.offset += 1; // skip 'e'
  if (!/^-?(?:0|[1-9]\d*)$/.test(raw) || raw === "-0") {
    throw new Error(`Invalid bencode integer: ${raw}`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`Bencode integer out of safe range: ${raw}`);
  }
  return parsed;
}

function decodeBytes(bytes: Uint8Array, state: DecodeState): Uint8Array {
  const start = state.offset;
  while (state.offset < bytes.length && bytes[state.offset] !== 0x3a /* ':' */) {
    state.offset += 1;
  }
  if (state.offset >= bytes.length) {
    throw new Error("Invalid bencode byte string: missing colon");
  }
  const lenText = utf8Decoder.decode(bytes.subarray(start, state.offset));
  if (!/^(?:0|[1-9]\d*)$/.test(lenText)) {
    throw new Error(`Invalid bencode byte string length: ${lenText}`);
  }
  const length = Number(lenText);
  state.offset += 1; // skip ':'
  if (state.offset + length > bytes.length) {
    throw new Error("Invalid bencode byte string: unexpected EOF");
  }
  const slice = bytes.subarray(state.offset, state.offset + length);
  state.offset += length;
  return slice;
}

function decodeValue(bytes: Uint8Array, state: DecodeState, depth: number): BencodeValue {
  if (state.offset >= bytes.length) {
    throw new Error("Unexpected EOF while decoding bencode");
  }
  const token = bytes[state.offset];
  if (token === 0x69 /* 'i' */) {
    return decodeInteger(bytes, state);
  }
  if (token === 0x6c /* 'l' */) {
    state.offset += 1;
    const list: BencodeValue[] = [];
    while (state.offset < bytes.length && bytes[state.offset] !== 0x65 /* 'e' */) {
      list.push(decodeValue(bytes, state, depth + 1));
    }
    if (state.offset >= bytes.length) {
      throw new Error("Invalid bencode list: missing terminator");
    }
    state.offset += 1;
    return list;
  }
  if (token === 0x64 /* 'd' */) {
    state.offset += 1;
    const dict: Record<string, BencodeValue> = Object.create(null);
    while (state.offset < bytes.length && bytes[state.offset] !== 0x65 /* 'e' */) {
      const keyBytes = decodeBytes(bytes, state);
      const key = utf8Decoder.decode(keyBytes);
      const valueStart = state.offset;
      const value = decodeValue(bytes, state, depth + 1);
      const valueEnd = state.offset;
      if (depth === 0 && key === "info") {
        if (typeof value !== "object" || value === null || value instanceof Uint8Array || Array.isArray(value)) {
          throw new Error("Invalid torrent: info entry is not a dictionary");
        }
        state.infoStart = valueStart;
        state.infoEnd = valueEnd;
      }
      dict[key] = value;
    }
    if (state.offset >= bytes.length) {
      throw new Error("Invalid bencode dictionary: missing terminator");
    }
    state.offset += 1;
    return dict;
  }
  if (token >= 0x30 && token <= 0x39) {
    return decodeBytes(bytes, state);
  }
  throw new Error(`Invalid bencode token: 0x${token.toString(16)}`);
}

function decodeStringField(value: BencodeValue | undefined): string {
  return value instanceof Uint8Array ? utf8Decoder.decode(value) : "";
}

/**
 * Parse a raw `.torrent` byte buffer into its SHA-1 infoHash, display name,
 * total byte length, and file entries using Web Crypto without Node polyfills.
 */
export async function parseTorrentBuffer(bytes: Uint8Array): Promise<ParsedTorrentInfo> {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    throw new Error("Invalid torrent: empty buffer");
  }

  const state: DecodeState = { offset: 0 };
  const root = decodeValue(bytes, state, 0);
  if (typeof root !== "object" || root === null || root instanceof Uint8Array || Array.isArray(root)) {
    throw new Error("Invalid torrent: root value is not a dictionary");
  }
  if (state.infoStart === undefined || state.infoEnd === undefined) {
    throw new Error("Invalid torrent: missing info dictionary");
  }

  const info = root["info"] as Record<string, BencodeValue>;
  const name = decodeStringField(info["name.utf-8"]) || decodeStringField(info["name"]);

  const digestBuffer = await crypto.subtle.digest("SHA-1", bytes.slice(state.infoStart, state.infoEnd));
  const infoHash = bytesToHex(new Uint8Array(digestBuffer));

  const files: ParsedTorrentFileEntry[] = [];
  let totalLength = 0;

  if (Array.isArray(info["files"])) {
    for (const rawFile of info["files"]) {
      if (typeof rawFile !== "object" || rawFile === null || rawFile instanceof Uint8Array || Array.isArray(rawFile)) {
        continue;
      }
      const fileLength = typeof rawFile["length"] === "number" ? rawFile["length"] : 0;
      const rawPathList = Array.isArray(rawFile["path.utf-8"])
        ? rawFile["path.utf-8"]
        : Array.isArray(rawFile["path"])
          ? rawFile["path"]
          : [];
      const segments = rawPathList.map(decodeStringField).filter(Boolean);
      const joinedPath = name ? [name, ...segments].join("/") : segments.join("/");
      files.push({ path: joinedPath, length: fileLength });
      totalLength += fileLength;
    }
  } else {
    totalLength = typeof info["length"] === "number" ? info["length"] : 0;
    if (name) {
      files.push({ path: name, length: totalLength });
    }
  }

  return {
    infoHash,
    name,
    length: totalLength,
    files,
  };
}
