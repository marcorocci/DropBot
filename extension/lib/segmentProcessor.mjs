// Segment processing helpers: HLS AES-128 CBC decryption + Fake-PNG camouflage header stripping
// Works identically in Web Workers and Node.js v22 (uses standard WebCrypto crypto.subtle)

const PNG_MAGIC = [137, 80, 78, 71, 13, 10, 26, 10];
const PNG_IEND = [73, 69, 78, 68, 174, 66, 96, 130];

export function findPngSliceOffset(bytes) {
  if (!bytes || bytes.length < PNG_MAGIC.length + PNG_IEND.length) return -1;
  for (let i = 0; i < PNG_MAGIC.length; i++) {
    if (bytes[i] !== PNG_MAGIC[i]) return -1;
  }
  const maxPos = bytes.length - PNG_IEND.length;
  for (let pos = PNG_MAGIC.length; pos <= maxPos; pos++) {
    if (bytes[pos] !== PNG_IEND[0]) continue;
    let match = true;
    for (let j = 1; j < PNG_IEND.length; j++) {
      if (bytes[pos + j] !== PNG_IEND[j]) {
        match = false;
        break;
      }
    }
    if (match) {
      return pos + PNG_IEND.length;
    }
  }
  return -1;
}

export function sequenceToIv(sequenceNumber) {
  const iv = new Uint8Array(16);
  const view = new DataView(iv.buffer);
  view.setUint32(12, sequenceNumber >>> 0, false);
  return iv;
}

export function parseHexIv(ivString) {
  if (!ivString || typeof ivString !== 'string') return null;
  let hex = ivString.trim();
  if (hex.startsWith('0x') || hex.startsWith('0X')) {
    hex = hex.slice(2);
  }
  hex = hex.padStart(32, '0');
  if (hex.length !== 32 || !/^[0-9a-fA-F]{32}$/.test(hex)) return null;
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export async function decryptAes128Cbc(cipherBytes, rawKey16Bytes, iv16Bytes) {
  if (!rawKey16Bytes || rawKey16Bytes.byteLength !== 16) {
    throw new Error(`Chiave AES-128 non valida (${rawKey16Bytes?.byteLength || 0} byte).`);
  }
  if (!iv16Bytes || iv16Bytes.byteLength !== 16) {
    throw new Error(`IV AES-128 non valido (${iv16Bytes?.byteLength || 0} byte).`);
  }
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('WebCrypto API non disponibile per decifratura AES-128.');
  }
  const cryptoKey = await subtle.importKey('raw', rawKey16Bytes, { name: 'AES-CBC' }, false, ['decrypt']);
  const plainBuf = await subtle.decrypt({ name: 'AES-CBC', iv: iv16Bytes }, cryptoKey, cipherBytes);
  return new Uint8Array(plainBuf);
}

export async function processSegmentBytes(rawBytes, { keyBytes = null, ivBytes = null } = {}) {
  let data = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes);

  if (keyBytes) {
    // Handle outer PNG camouflage wrapped around AES-128 ciphertext: PNG_HEADER + AES_CBC(TS)
    const outerPngOffset = findPngSliceOffset(data);
    if (outerPngOffset > 0 && (data.length - outerPngOffset) % 16 === 0 && data.length > outerPngOffset) {
      data = data.subarray(outerPngOffset);
    }
    data = await decryptAes128Cbc(data, keyBytes, ivBytes);
  }

  // Handle inner PNG camouflage (either plain PNG + TS, or AES_CBC(PNG + TS))
  const innerPngOffset = findPngSliceOffset(data);
  if (innerPngOffset > 0 && innerPngOffset < data.length) {
    data = data.subarray(innerPngOffset);
  }

  return data;
}
