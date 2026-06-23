(function attachDocxWriter(global) {
  const { ZipWriter } = global.YoudaoZipWriter;
  const { xmlEscape } = global.YoudaoExportUtils;

  async function createDocx(article, imageAssets = []) {
    const zip = new ZipWriter();
    const doc = htmlDocumentToDocxXml(article.html || "", imageAssets);
    const rels = buildDocumentRels(imageAssets);
    const contentTypes = buildContentTypes(imageAssets);

    zip.addText("[Content_Types].xml", contentTypes);
    zip.addText("_rels/.rels", packageRels());
    zip.addText("word/document.xml", doc);
    zip.addText("word/_rels/document.xml.rels", rels);
    zip.addText("word/styles.xml", stylesXml());
    zip.addText("docProps/core.xml", coreXml(article));
    zip.addText("docProps/app.xml", appXml());

    for (const asset of imageAssets) {
      if (!asset.bytes?.length || !asset.docxName) continue;
      zip.addBytes("word/media/" + asset.docxName, asset.bytes);
    }

    return zip.toUint8Array();
  }

  function htmlDocumentToDocxXml(html, imageAssets) {
    const doc = new DOMParser().parseFromString(String(html || ""), "text/html");
    const parts = [];
    const imageByLocal = new Map(imageAssets.map((asset) => [asset.localPath, asset]));
    renderDocxChildren(doc.body, parts, { imageByLocal });
    if (!parts.length) {
      parts.push(paragraphXml(""));
    }
    return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
      "<w:body>" +
      parts.join("\n") +
      '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr>' +
      "</w:body></w:document>";
  }

  function renderDocxChildren(node, parts, context) {
    for (const child of Array.from(node.childNodes || [])) {
      renderDocxNode(child, parts, context);
    }
  }

  function renderDocxNode(node, parts, context) {
    if (node.nodeType === 3) {
      const text = node.nodeValue?.replace(/\s+/g, " ").trim();
      if (text) parts.push(paragraphXml(text));
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = node.tagName.toLowerCase();
    if (/^h[1-6]$/.test(tag)) {
      parts.push(paragraphXml(node.textContent || "", "Heading" + tag.slice(1)));
      return;
    }
    if (tag === "p") {
      const paragraphParts = [];
      renderInlineRuns(node, paragraphParts, context);
      if (paragraphParts.length) parts.push("<w:p>" + paragraphParts.join("") + "</w:p>");
      return;
    }
    if (tag === "pre") {
      parts.push(paragraphXml(node.textContent || "", "Code"));
      return;
    }
    if (tag === "ul" || tag === "ol") {
      const children = Array.from(node.children).filter((el) => el.tagName.toLowerCase() === "li");
      for (let i = 0; i < children.length; i += 1) {
        const prefix = tag === "ol" ? (i + 1) + ". " : "- ";
        parts.push(paragraphXml(prefix + (children[i].textContent?.trim() || "")));
      }
      return;
    }
    if (tag === "blockquote") {
      parts.push(paragraphXml(node.textContent || "", "Quote"));
      return;
    }
    if (tag === "table") {
      parts.push(tableXml(node));
      return;
    }
    if (tag === "img") {
      const src = node.getAttribute("data-export-src") || node.getAttribute("src") || "";
      const asset = context.imageByLocal.get(src);
      if (asset) {
        parts.push(imageParagraphXml(asset));
      }
      return;
    }
    renderDocxChildren(node, parts, context);
  }

  function renderInlineRuns(node, runs, context) {
    for (const child of Array.from(node.childNodes || [])) {
      if (child.nodeType === 3) {
        const text = child.nodeValue?.replace(/\s+/g, " ");
        if (text?.trim()) runs.push(runXml(text));
        continue;
      }
      if (child.nodeType !== 1) continue;
      const tag = child.tagName.toLowerCase();
      if (tag === "br") {
        runs.push("<w:r><w:br/></w:r>");
        continue;
      }
      if (tag === "img") {
        const src = child.getAttribute("data-export-src") || child.getAttribute("src") || "";
        const asset = context.imageByLocal.get(src);
        if (asset) runs.push(imageRunXml(asset));
        continue;
      }
      const style = {
        bold: tag === "strong" || tag === "b",
        italic: tag === "em" || tag === "i",
        code: tag === "code"
      };
      runs.push(runXml(child.textContent || "", style));
    }
  }

  function paragraphXml(text, style = "") {
    const styleXml = style ? '<w:pPr><w:pStyle w:val="' + style + '"/></w:pPr>' : "";
    return "<w:p>" + styleXml + runXml(text) + "</w:p>";
  }

  function runXml(text, style = {}) {
    const props = [];
    if (style.bold) props.push("<w:b/>");
    if (style.italic) props.push("<w:i/>");
    if (style.code) props.push('<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/>');
    const propXml = props.length ? "<w:rPr>" + props.join("") + "</w:rPr>" : "";
    return '<w:r>' + propXml + '<w:t xml:space="preserve">' + xmlEscape(text) + "</w:t></w:r>";
  }

  function imageParagraphXml(asset) {
    return "<w:p>" + imageRunXml(asset) + "</w:p>";
  }

  function imageRunXml(asset) {
    const rid = "rId" + asset.relationshipId;
    const cx = 5486400;
    const cy = Math.round(cx * 0.5625);
    return '<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0">' +
      '<wp:extent cx="' + cx + '" cy="' + cy + '"/>' +
      '<wp:docPr id="' + asset.relationshipId + '" name="' + xmlEscape(asset.docxName) + '"/>' +
      '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
      '<pic:pic><pic:nvPicPr><pic:cNvPr id="' + asset.relationshipId + '" name="' + xmlEscape(asset.docxName) + '"/><pic:cNvPicPr/></pic:nvPicPr>' +
      '<pic:blipFill><a:blip r:embed="' + rid + '"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>' +
      '<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="' + cx + '" cy="' + cy + '"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>' +
      '</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>';
  }

  function tableXml(table) {
    const rows = Array.from(table.querySelectorAll("tr"));
    const rowXml = rows.map((tr) => {
      const cells = Array.from(tr.children).map((cell) =>
        '<w:tc><w:tcPr><w:tcW w:w="2400" w:type="dxa"/></w:tcPr>' + paragraphXml(cell.textContent || "") + "</w:tc>"
      ).join("");
      return "<w:tr>" + cells + "</w:tr>";
    }).join("");
    return '<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/><w:tblBorders><w:top w:val="single" w:sz="4"/><w:left w:val="single" w:sz="4"/><w:bottom w:val="single" w:sz="4"/><w:right w:val="single" w:sz="4"/><w:insideH w:val="single" w:sz="4"/><w:insideV w:val="single" w:sz="4"/></w:tblBorders></w:tblPr>' + rowXml + "</w:tbl>";
  }

  function buildContentTypes(imageAssets) {
    const defaults = new Set(["rels", "xml"]);
    for (const asset of imageAssets) {
      const ext = extensionFromName(asset.docxName);
      if (ext) defaults.add(ext);
    }
    const defaultXml = Array.from(defaults).map((ext) => {
      const type = {
        rels: "application/vnd.openxmlformats-package.relationships+xml",
        xml: "application/xml",
        jpg: "image/jpeg",
        jpeg: "image/jpeg",
        png: "image/png",
        gif: "image/gif",
        webp: "image/webp",
        bmp: "image/bmp",
        svg: "image/svg+xml"
      }[ext] || "application/octet-stream";
      return '<Default Extension="' + ext + '" ContentType="' + type + '"/>';
    }).join("");

    return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      defaultXml +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
      '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
      '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>' +
      "</Types>";
  }

  function buildDocumentRels(imageAssets) {
    const imageRels = imageAssets.map((asset) =>
      '<Relationship Id="rId' + asset.relationshipId + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/' + xmlEscape(asset.docxName) + '"/>'
    ).join("");
    return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
      imageRels +
      "</Relationships>";
  }

  function packageRels() {
    return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>' +
      '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>' +
      "</Relationships>";
  }

  function stylesXml() {
    return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:rPr><w:sz w:val="24"/></w:rPr></w:style>' +
      '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:rPr><w:b/><w:sz w:val="36"/></w:rPr></w:style>' +
      '<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:rPr><w:b/><w:sz w:val="30"/></w:rPr></w:style>' +
      '<w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/><w:rPr><w:b/><w:sz w:val="26"/></w:rPr></w:style>' +
      '<w:style w:type="paragraph" w:styleId="Code"><w:name w:val="Code"/><w:basedOn w:val="Normal"/><w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/><w:sz w:val="20"/></w:rPr></w:style>' +
      '<w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:basedOn w:val="Normal"/><w:pPr><w:ind w:left="720"/></w:pPr></w:style>' +
      "</w:styles>";
  }

  function coreXml(article) {
    const created = new Date().toISOString();
    return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
      "<dc:title>" + xmlEscape(article.title) + "</dc:title>" +
      "<dc:creator>Youdao Notes GrideaPro Exporter</dc:creator>" +
      "<cp:lastModifiedBy>Youdao Notes GrideaPro Exporter</cp:lastModifiedBy>" +
      '<dcterms:created xsi:type="dcterms:W3CDTF">' + created + "</dcterms:created>" +
      '<dcterms:modified xsi:type="dcterms:W3CDTF">' + created + "</dcterms:modified>" +
      "</cp:coreProperties>";
  }

  function appXml() {
    return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">' +
      "<Application>Youdao Notes GrideaPro Exporter</Application>" +
      "</Properties>";
  }

  function extensionFromName(name) {
    const match = String(name || "").match(/\.([a-z0-9]+)$/i);
    return match ? match[1].toLowerCase() : "";
  }

  global.YoudaoDocxWriter = {
    createDocx,
    htmlDocumentToDocxXml
  };
})(globalThis);
