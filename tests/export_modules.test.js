const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { TextEncoder, TextDecoder } = require("node:util");

const root = path.resolve(__dirname, "..");

function createContext() {
  const context = {
    console,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    Uint32Array,
    ArrayBuffer,
    DataView,
    Blob,
    Map,
    Set,
    Date,
    URL,
    URLSearchParams,
    btoa: (value) => Buffer.from(value, "binary").toString("base64"),
    atob: (value) => Buffer.from(value, "base64").toString("binary")
  };
  context.globalThis = context;
  return vm.createContext(context);
}

function loadScript(context, relativePath) {
  const code = fs.readFileSync(path.join(root, relativePath), "utf8");
  vm.runInContext(code, context, { filename: relativePath });
}

test("manifest is valid MV3 and wires popup/background/content scripts", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.action.default_popup, "src/popup/popup.html");
  assert.equal(manifest.background.service_worker, "src/background.js");
  assert.ok(manifest.content_scripts[0].js.includes("src/content/exporter.js"));
  assert.ok(manifest.permissions.includes("downloads"));
});

test("export utils create GrideaPro front matter and safe filenames", () => {
  const context = createContext();
  loadScript(context, "src/shared/export_utils.js");
  const utils = context.YoudaoExportUtils;

  assert.equal(utils.sanitizeFileName('git: archive / test?'), "git- archive - test-");
  assert.equal(utils.datePart("2022-08-06 12:00:00"), "2022-08-06");
  const frontMatter = utils.buildFrontMatter({
    title: '标题: "测试"',
    createdAt: "2022-08-06 12:00:00",
    updatedAt: "2022-08-07 13:00:00",
    folderPath: ["GIT"],
    sourceUrl: "https://note.youdao.com/x"
  });

  assert.match(frontMatter, /title: "标题: \\"测试\\""/);
  assert.match(frontMatter, /date: "2022-08-06 12:00:00"/);
  assert.match(frontMatter, /updated: "2022-08-07 13:00:00"/);
  assert.match(frontMatter, /category: "GIT"/);
});

test("zip writer creates a zip with expected entries", () => {
  const context = createContext();
  loadScript(context, "src/shared/zip_writer.js");
  const zip = new context.YoudaoZipWriter.ZipWriter();
  zip.addText("posts/a.md", "hello");
  zip.addJson("export-manifest.json", { success: 1 });
  const bytes = zip.toUint8Array();
  const binary = Buffer.from(bytes);

  assert.equal(binary.readUInt32LE(0), 0x04034b50);
  assert.ok(binary.includes(Buffer.from("posts/a.md")));
  assert.ok(binary.includes(Buffer.from("export-manifest.json")));
});

test("youdao api internals extract nested arrays and html payloads", () => {
  const context = createContext();
  context.fetch = async () => ({ ok: true, text: async () => "{}" });
  context.DOMException = DOMException;
  loadScript(context, "src/content/youdao_api.js");
  const internals = context.YoudaoApiInternals;

  assert.deepEqual(internals.extractArray({ data: { list: [{ id: 1 }] } }), [{ id: 1 }]);
  assert.equal(internals.extractHtml({ data: { content: "<p>hello</p>" } }), "<p>hello</p>");
  assert.equal(internals.extractHtml({ fileMeta: { chunkList: [{ content: "<p>chunk hello</p>" }] } }), "<p>chunk hello</p>");
  assert.equal(internals.isFolder({ type: "folder" }), true);
  assert.equal(internals.isArticle({ type: "note", id: "n1" }), true);
  assert.equal(internals.isFolder({ fileEntry: { name: "GIT", path: "/GIT", dir: true } }), true);
  assert.equal(internals.isArticle({ fileEntry: { id: "n2", fileName: "hello.note", path: "/GIT/hello.note" } }), true);
});

test("youdao api internals extract image resource hints", () => {
  const context = createContext();
  context.fetch = async () => ({ ok: true, text: async () => "{}" });
  context.DOMException = DOMException;
  loadScript(context, "src/content/youdao_api.js");
  const internals = context.YoudaoApiInternals;

  const resources = internals.extractResources({
    fileMeta: {
      resources: [
        { resourceId: "0171CE9646EA4E2AB4344B7BFDCF3875", mimeType: "image/png" },
        { url: "https://note.youdao.com/yws/public/resource/u/xmlnote/d0d73a9f99de7fa083c406aa53506191/5910" }
      ],
      cclip: '<img src="WEBRESOURCE82f58a5acec670fb4893347736c705a1">'
    }
  });

  assert.ok(resources.some((resource) => resource.id === "0171CE9646EA4E2AB4344B7BFDCF3875"));
  assert.ok(resources.some((resource) => resource.id === "d0d73a9f99de7fa083c406aa53506191"));
  assert.ok(resources.some((resource) => resource.id === "WEBRESOURCE82f58a5acec670fb4893347736c705a1"));
});

test("exporter image internals build Youdao resource download candidates", () => {
  const context = createContext();
  context.location = { href: "https://note.youdao.com/web/", origin: "https://note.youdao.com" };
  context.document = { documentElement: { appendChild() {} } };
  context.performance = { getEntriesByType: () => [] };
  context.crypto = { randomUUID: () => "test-id" };
  context.DOMException = DOMException;
  context.chrome = {
    runtime: { onMessage: { addListener() {} }, sendMessage: async () => ({ ok: true }) },
    storage: { local: { set: async () => {} } }
  };
  loadScript(context, "src/shared/export_utils.js");
  context.YoudaoHtmlToMarkdown = { htmlToMarkdown: () => "" };
  context.YoudaoZipWriter = { ZipWriter: class {} };
  context.YoudaoDocxWriter = { createDocx: async () => new Uint8Array() };
  context.YoudaoApiClient = class {};
  loadScript(context, "src/content/exporter.js");
  const internals = context.YoudaoExporterInternals;
  const img = {
    getAttribute: () => "",
    outerHTML: '<img src="0171CE9646EA4E2AB4344B7BFDCF3875">'
  };

  const ids = internals.extractResourceIds("https://note.youdao.com/yws/public/resource/u/xmlnote/d0d73a9f99de7fa083c406aa53506191/5910");
  assert.deepEqual(Array.from(ids), ["d0d73a9f99de7fa083c406aa53506191"]);
  assert.equal(internals.isKnownBadWebResourceUrl("https://note.youdao.com/web/0171CE9646EA4E2AB4344B7BFDCF3875"), true);

  const candidates = internals.buildImageCandidates("0171CE9646EA4E2AB4344B7BFDCF3875", img, {
    userId: "qq-user",
    resources: []
  });
  assert.ok(candidates.some((candidate) => candidate.url.includes("/yws/api/image/normal/0171CE9646EA4E2AB4344B7BFDCF3875?userId=qq-user")));
  assert.ok(candidates.some((candidate) => candidate.url.includes("/yws/mapi/file?method=thm&fid=0171CE9646EA4E2AB4344B7BFDCF3875")));
  assert.equal(internals.normalizeImageMime("", "", new Uint8Array([0x89, 0x50, 0x4e, 0x47])), "image/png");
});

test("youdao api client recursively lists folder notes with mocked endpoints", async () => {
  const context = createContext();
  context.DOMException = DOMException;
  context.location = { origin: "https://note.youdao.com" };
  context.fetch = async () => ({ ok: true, text: async () => "{}" });
  loadScript(context, "src/content/youdao_api.js");

  const responses = new Map([
    ["/yws/api/personal/file?method=listEntireByParentPath&keyfrom=web&path=%2F", {
      data: [
        { fileEntry: { type: "0", name: "GIT", id: "folder-git", parentId: "root" } }
      ]
    }],
    ["/yws/api/personal/file?method=listEntireByParentId&keyfrom=web&parentId=folder-git", {
      data: [
        { type: "note", id: "n1", title: "git archive", path: "/GIT/git.note", createTimeForSort: 1659780000000 }
      ]
    }],
    ["/yws/api/personal/file/n1?method=getById&keyfrom=web", {
      id: "n1",
      version: "v1",
      name: "git archive"
    }]
  ]);
  const fetchImpl = async (url, init = {}) => {
    const payload = init.method === "POST"
      ? { data: { fileMeta: { chunkList: [{ content: "<h1>git archive</h1><p>hello</p>" }] } } }
      : responses.get(url);
    return {
      ok: Boolean(payload),
      status: payload ? 200 : 404,
      headers: { get: () => "application/json" },
      text: async () => JSON.stringify(payload || {}),
      json: async () => payload || {}
    };
  };

  const client = new context.YoudaoApiClient(fetchImpl);
  const articles = await client.listAllArticles(() => {});

  assert.equal(articles.length, 1);
  assert.equal(articles[0].title, "git archive");
  assert.equal(articles[0].folderPath.join("/"), "GIT");
  assert.match(articles[0].html, /hello/);
  assert.equal(articles[0].createdAt, 1659780000000);
  assert.equal(articles[0].usedFallback, false);
});
