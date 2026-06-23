(function attachExportUtils(global) {
  const invalidFilenameChars = /[<>:"/\\|?*\u0000-\u001f]/g;

  function sanitizeFileName(input, fallback = "untitled") {
    const base = String(input || "")
      .normalize("NFKC")
      .replace(invalidFilenameChars, "-")
      .replace(/[\s\u3000]+/g, " ")
      .replace(/\.+$/g, "")
      .trim();
    const safe = base || fallback;
    return safe.length > 80 ? safe.slice(0, 80).trim() : safe;
  }

  function slugify(input, fallback = "note") {
    const slug = sanitizeFileName(input, fallback)
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5]+/gi, "-")
      .replace(/^-+|-+$/g, "");
    return slug || fallback;
  }

  function normalizeDate(value) {
    if (!value) return "";
    if (value instanceof Date) return formatDateTime(value);
    if (typeof value === "number") {
      const ms = value > 100000000000 ? value : value * 1000;
      return formatDateTime(new Date(ms));
    }
    const raw = String(value).trim();
    if (/^\d{13}$/.test(raw)) return formatDateTime(new Date(Number(raw)));
    if (/^\d{10}$/.test(raw)) return formatDateTime(new Date(Number(raw) * 1000));
    const parsed = new Date(raw.replace(/-/g, "/"));
    if (!Number.isNaN(parsed.getTime())) return formatDateTime(parsed);
    return raw;
  }

  function formatDateTime(date) {
    const pad = (n) => String(n).padStart(2, "0");
    return [
      date.getFullYear(),
      pad(date.getMonth() + 1),
      pad(date.getDate())
    ].join("-") + " " + [
      pad(date.getHours()),
      pad(date.getMinutes()),
      pad(date.getSeconds())
    ].join(":");
  }

  function datePart(value) {
    const normalized = normalizeDate(value);
    const match = normalized.match(/^\d{4}-\d{2}-\d{2}/);
    return match ? match[0] : "1970-01-01";
  }

  function yamlQuote(value) {
    const text = String(value ?? "")
      .replace(/\\/g, "\\\\")
      .replace(/"/g, "\\\"")
      .replace(/\r?\n/g, " ")
      .trim();
    return '"' + text + '"';
  }

  function buildFrontMatter(article) {
    const createdAt = normalizeDate(article.createdAt);
    const updatedAt = normalizeDate(article.updatedAt || article.createdAt);
    const category = article.folderPath?.length ? article.folderPath[article.folderPath.length - 1] : "";
    const lines = [
      "---",
      "title: " + yamlQuote(article.title),
      "date: " + yamlQuote(createdAt),
      "updated: " + yamlQuote(updatedAt),
      "category: " + yamlQuote(category),
      'source: "youdao"'
    ];
    if (article.sourceUrl) {
      lines.push("source_url: " + yamlQuote(article.sourceUrl));
    }
    lines.push("---", "");
    return lines.join("\n");
  }

  function createUniqueNameFactory() {
    const used = new Map();
    return function uniqueName(name, extension) {
      const stem = sanitizeFileName(name);
      const ext = extension.startsWith(".") ? extension : "." + extension;
      const key = (stem + ext).toLowerCase();
      const count = used.get(key) || 0;
      used.set(key, count + 1);
      if (count === 0) return stem + ext;
      return stem + "-" + (count + 1) + ext;
    };
  }

  function htmlEscape(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function xmlEscape(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&apos;");
  }

  function bytesToBase64(bytes) {
    let binary = "";
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }
    return btoa(binary);
  }

  function base64ToBytes(base64) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  function concatBytes(parts) {
    const total = parts.reduce((sum, part) => sum + part.length, 0);
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      merged.set(part, offset);
      offset += part.length;
    }
    return merged;
  }

  function mimeToExtension(mime, url = "") {
    const normalized = String(mime || "").split(";")[0].trim().toLowerCase();
    const fromMime = {
      "image/jpeg": "jpg",
      "image/jpg": "jpg",
      "image/png": "png",
      "image/gif": "gif",
      "image/webp": "webp",
      "image/svg+xml": "svg",
      "image/bmp": "bmp"
    }[normalized];
    if (fromMime) return fromMime;
    const match = String(url).match(/\.([a-z0-9]{2,5})(?:[?#]|$)/i);
    return match ? match[1].toLowerCase() : "bin";
  }

  async function blobToBytes(blob) {
    return new Uint8Array(await blob.arrayBuffer());
  }

  global.YoudaoExportUtils = {
    blobToBytes,
    buildFrontMatter,
    bytesToBase64,
    base64ToBytes,
    concatBytes,
    createUniqueNameFactory,
    datePart,
    formatDateTime,
    htmlEscape,
    mimeToExtension,
    normalizeDate,
    sanitizeFileName,
    slugify,
    xmlEscape,
    yamlQuote
  };
})(globalThis);
