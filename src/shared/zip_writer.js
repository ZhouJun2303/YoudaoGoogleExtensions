(function attachZipWriter(global) {
  const encoder = new TextEncoder();
  const crcTable = createCrcTable();

  class ZipWriter {
    constructor() {
      this.files = [];
    }

    addText(path, text) {
      this.addBytes(path, encoder.encode(text));
    }

    addJson(path, value) {
      this.addText(path, JSON.stringify(value, null, 2));
    }

    addBytes(path, bytes) {
      const normalizedPath = normalizePath(path);
      const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      this.files.push({ path: normalizedPath, data });
    }

    toUint8Array() {
      const localParts = [];
      const centralParts = [];
      let offset = 0;

      for (const file of this.files) {
        const nameBytes = encoder.encode(file.path);
        const crc = crc32(file.data);
        const localHeader = createLocalHeader(nameBytes, crc, file.data.length);
        localParts.push(localHeader, file.data);
        centralParts.push(createCentralHeader(nameBytes, crc, file.data.length, offset));
        offset += localHeader.length + file.data.length;
      }

      const centralDirectory = concat(centralParts);
      const localDirectory = concat(localParts);
      const end = createEndRecord(this.files.length, centralDirectory.length, localDirectory.length);
      return concat([localDirectory, centralDirectory, end]);
    }

    toBlob() {
      return new Blob([this.toUint8Array()], { type: "application/zip" });
    }
  }

  function normalizePath(path) {
    return String(path).replace(/\\/g, "/").replace(/^\/+/, "");
  }

  function createLocalHeader(nameBytes, crc, size) {
    const bytes = new Uint8Array(30 + nameBytes.length);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, 0x04034b50, true);
    view.setUint16(4, 20, true);
    view.setUint16(6, 0x0800, true);
    view.setUint16(8, 0, true);
    view.setUint16(10, 0, true);
    view.setUint16(12, 0, true);
    view.setUint32(14, crc, true);
    view.setUint32(18, size, true);
    view.setUint32(22, size, true);
    view.setUint16(26, nameBytes.length, true);
    view.setUint16(28, 0, true);
    bytes.set(nameBytes, 30);
    return bytes;
  }

  function createCentralHeader(nameBytes, crc, size, offset) {
    const bytes = new Uint8Array(46 + nameBytes.length);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, 0x02014b50, true);
    view.setUint16(4, 20, true);
    view.setUint16(6, 20, true);
    view.setUint16(8, 0x0800, true);
    view.setUint16(10, 0, true);
    view.setUint16(12, 0, true);
    view.setUint16(14, 0, true);
    view.setUint32(16, crc, true);
    view.setUint32(20, size, true);
    view.setUint32(24, size, true);
    view.setUint16(28, nameBytes.length, true);
    view.setUint16(30, 0, true);
    view.setUint16(32, 0, true);
    view.setUint16(34, 0, true);
    view.setUint16(36, 0, true);
    view.setUint32(38, 0, true);
    view.setUint32(42, offset, true);
    bytes.set(nameBytes, 46);
    return bytes;
  }

  function createEndRecord(fileCount, centralSize, centralOffset) {
    const bytes = new Uint8Array(22);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, 0x06054b50, true);
    view.setUint16(4, 0, true);
    view.setUint16(6, 0, true);
    view.setUint16(8, fileCount, true);
    view.setUint16(10, fileCount, true);
    view.setUint32(12, centralSize, true);
    view.setUint32(16, centralOffset, true);
    view.setUint16(20, 0, true);
    return bytes;
  }

  function createCrcTable() {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i += 1) {
      let c = i;
      for (let k = 0; k < 8; k += 1) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      table[i] = c >>> 0;
    }
    return table;
  }

  function crc32(bytes) {
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i += 1) {
      crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function concat(parts) {
    const total = parts.reduce((sum, part) => sum + part.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      out.set(part, offset);
      offset += part.length;
    }
    return out;
  }

  global.YoudaoZipWriter = {
    ZipWriter,
    crc32
  };
})(globalThis);
