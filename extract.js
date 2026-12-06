/*
 * 文档抽取层：把上传件变成「带位置的纯文本」，供映射层使用。
 *
 * 设计约束：
 * 1. 零第三方依赖。docx / xlsx 本质是 ZIP，Node 自带 zlib.inflateRawSync 足够。
 * 2. 保留位置信息（段落序号 / 表格行列 / 单元格坐标 / 页码），因为映射层要能回答
 *    「这个值取自第几行第几列」，审计时才能回溯。
 * 3. 抽不出来就说抽不出来，不做猜测。扫描件、.xls 旧格式、加密 PDF 一律明确报错，
 *    由调用方降级为「原件另存 + 人工摘录」，不允许返回空串冒充成功。
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const MAX_TEXT = 200 * 1024; /* 喂给模型的字符上限，超出截断并标记 */

/* ---------------- ZIP 容器 ---------------- */
function readZip(buf) {
  let eocd = -1;
  const floor = Math.max(0, buf.length - 65558);
  for (let i = buf.length - 22; i >= floor; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 ZIP 容器（文件可能损坏或加密）');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const out = new Map();
  for (let i = 0; i < count; i++) {
    if (off + 46 > buf.length) break;
    if (buf.readUInt32LE(off) !== 0x02014b50) break;
    const method = buf.readUInt16LE(off + 10);
    const csize = buf.readUInt32LE(off + 20);
    const nlen = buf.readUInt16LE(off + 28);
    const elen = buf.readUInt16LE(off + 30);
    const clen = buf.readUInt16LE(off + 32);
    const lho = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nlen);
    if (lho + 30 <= buf.length) {
      const lnlen = buf.readUInt16LE(lho + 26);
      const lelen = buf.readUInt16LE(lho + 28);
      const start = lho + 30 + lnlen + lelen;
      const raw = buf.subarray(start, start + csize);
      try {
        if (method === 0) out.set(name, raw);
        else if (method === 8) out.set(name, zlib.inflateRawSync(raw));
      } catch (e) { /* 单个条目坏了不影响其它 */ }
    }
    off += 46 + nlen + elen + clen;
  }
  return out;
}

/* ---------------- XML 小工具 ---------------- */
function unxml(s) {
  return String(s)
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}
const textOf = (xml) => {
  const parts = [];
  const re = /<[a-zA-Z0-9]+:t(?:\s[^>]*)?>([\s\S]*?)<\/[a-zA-Z0-9]+:t>/g;
  let m;
  while ((m = re.exec(xml))) parts.push(unxml(m[1]));
  return parts.join('');
};

/* ---------------- .docx ---------------- */
function docxBlocks(buf) {
  const z = readZip(buf);
  const entry = z.get('word/document.xml');
  if (!entry) throw new Error('docx 里没有 word/document.xml（可能是 .doc 改名或加密文档）');
  const xml = entry.toString('utf8');
  const blocks = [];
  /* 按出现顺序同时抓表格与段落 */
  const re = /<w:tbl(?:\s[^>]*)?>[\s\S]*?<\/w:tbl>|<w:p(?:\s[^>]*)?\/>|<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/g;
  let m;
  let pIdx = 0;
  let tIdx = 0;
  while ((m = re.exec(xml))) {
    const seg = m[0];
    if (seg.startsWith('<w:tbl')) {
      const rows = [];
      const trRe = /<w:tr(?:\s[^>]*)?>[\s\S]*?<\/w:tr>/g;
      let tr;
      while ((tr = trRe.exec(seg))) {
        const cells = [];
        const tcRe = /<w:tc(?:\s[^>]*)?>[\s\S]*?<\/w:tc>/g;
        let tc;
        while ((tc = tcRe.exec(tr[0]))) cells.push(textOf(tc[0]).trim());
        rows.push(cells);
      }
      if (rows.length) {
        tIdx += 1;
        blocks.push({ type: 'table', index: tIdx, rows: rows });
      }
    } else {
      const t = textOf(seg)
        .replace(/<w:tab\/>/g, '\t')
        .replace(/<w:br\/>/g, '\n')
        .trim();
      if (t) { pIdx += 1; blocks.push({ type: 'p', index: pIdx, text: t }); }
    }
  }
  return blocks;
}

/* ---------------- .odt（OpenDocument，本质也是 ZIP + content.xml） ---------------- */
/* 单元格/段落内文本：先处理制表符、换行、连续空格，再剥标签取纯文本 */
function odtText(frag) {
  const s = String(frag)
    .replace(/<text:s(?:\s[^>]*)?\/>/g, (m) => {
      const c = (m.match(/text:c="(\d+)"/) || [])[1];
      return ' '.repeat(c ? Math.min(Number(c), 40) : 1);
    })
    .replace(/<text:tab\/>/g, '\t')
    .replace(/<text:line-break\/>/g, '\n');
  return unxml(s.replace(/<[^>]+>/g, '')).trim();
}

function odtBlocks(buf) {
  const z = readZip(buf);
  const entry = z.get('content.xml');
  if (!entry) throw new Error('odt 里没有 content.xml（可能是 .doc 改名或加密文档）');
  const xml = entry.toString('utf8');
  const bodyWrap = xml.match(/<office:body[\s\S]*<\/office:body>/);
  const body = bodyWrap ? bodyWrap[0] : xml;

  const blocks = [];
  let pIdx = 0;
  let tIdx = 0;
  /* 表格优先于段落：同一位置表格分支先命中，表格内的 text:p 不会被重复计数。
     注：ODT 极少出现表格嵌套，此处按非贪婪匹配处理，嵌套表格会把外层截断。 */
  const re = /<table:table(?:\s[^>]*)?>[\s\S]*?<\/table:table>|<text:h(?:\s[^>]*)?>[\s\S]*?<\/text:h>|<text:p(?:\s[^>]*)?>[\s\S]*?<\/text:p>|<text:p(?:\s[^>]*)?\/>/g;
  let m;
  while ((m = re.exec(body))) {
    const seg = m[0];
    if (seg.startsWith('<table:table')) {
      const rows = [];
      const trRe = /<table:table-row(?:\s[^>]*)?>[\s\S]*?<\/table:table-row>/g;
      let tr;
      while ((tr = trRe.exec(seg))) {
        const rr = (tr[0].match(/table:number-rows-repeated="(\d+)"/) || [])[1];
        const cells = [];
        const tcRe = /<table:table-cell(?:\s[^>]*)?(?:\/>|>[\s\S]*?<\/table:table-cell>)/g;
        let tc;
        while ((tc = tcRe.exec(tr[0]))) {
          const rep = (tc[0].match(/table:number-columns-repeated="(\d+)"/) || [])[1];
          const v = odtText(tc[0]);
          cells.push(v);
          /* 合并单元格展开：只补空串，避免把值复制 N 份造成误读 */
          if (rep && Number(rep) > 1 && Number(rep) <= 40) {
            for (let k = 1; k < Number(rep); k++) cells.push('');
          }
        }
        const n = rr && Number(rr) > 1 && Number(rr) <= 20 ? Math.min(Number(rr), 20) : 1;
        for (let k = 0; k < n; k++) rows.push(cells.slice());
      }
      if (rows.length) {
        tIdx += 1;
        blocks.push({ type: 'table', index: tIdx, rows: rows });
      }
    } else {
      const t = odtText(seg);
      if (t) { pIdx += 1; blocks.push({ type: 'p', index: pIdx, text: t }); }
    }
  }
  return blocks;
}

/* ---------------- .xlsx ---------------- */
function colName(idx) {
  let s = '';
  let n = idx;
  while (n >= 0) { s = String.fromCharCode(65 + (n % 26)) + s; n = Math.floor(n / 26) - 1; }
  return s;
}
function xlsxBlocks(buf) {
  const z = readZip(buf);
  const ssRaw = z.get('xl/sharedStrings.xml');
  const shared = [];
  if (ssRaw) {
    const sx = ssRaw.toString('utf8');
    const re = /<si>([\s\S]*?)<\/si>/g;
    let m;
    while ((m = re.exec(sx))) shared.push(textOf(m[1]));
  }
  const sheets = Array.from(z.keys())
    .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k))
    .sort((a, b) => Number(a.replace(/\D/g, '')) - Number(b.replace(/\D/g, '')));
  if (!sheets.length) throw new Error('xlsx 里没有工作表（可能是 .xls 改名或加密文档）');
  const blocks = [];
  sheets.forEach((key, si) => {
    const xml = z.get(key).toString('utf8');
    const rows = [];
    const rowRe = /<row[^>]*\sr="(\d+)"[^>]*>([\s\S]*?)<\/row>/g;
    let rm;
    while ((rm = rowRe.exec(xml))) {
      const rNo = Number(rm[1]);
      const cells = [];
      const cRe = /<c([^>]*)>([\s\S]*?)<\/c>/g;
      let cm;
      while ((cm = cRe.exec(rm[2]))) {
        const attrs = cm[1];
        const ref = (attrs.match(/r="([A-Z]+)(\d+)"/) || []);
        const t = (attrs.match(/t="([^"]+)"/) || [])[1] || '';
        let v = '';
        if (t === 's') {
          const vv = (cm[2].match(/<v>([\s\S]*?)<\/v>/) || [])[1];
          v = shared[Number(vv)] || '';
        } else if (t === 'inlineStr') {
          v = textOf(cm[2]);
        } else {
          v = unxml((cm[2].match(/<v>([\s\S]*?)<\/v>/) || [])[1] || '');
        }
        v = String(v).trim();
        if (v) cells.push({ col: ref[1] || '', v: v });
      }
      if (cells.length) rows.push({ row: rNo, cells: cells });
    }
    if (rows.length) blocks.push({ type: 'sheet', index: si + 1, name: 'Sheet' + (si + 1), rows: rows });
  });
  return blocks;
}

/* ---------------- .pdf（仅文本层，尽力而为） ---------------- */
function pdfBlocks(buf) {
  const s = buf.toString('latin1');
  const texts = [];
  const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let m;
  while ((m = streamRe.exec(s))) {
    const raw = Buffer.from(m[1], 'latin1');
    let plain = null;
    try { plain = zlib.inflateSync(raw).toString('latin1'); } catch (e) { plain = null; }
    if (!plain) continue;
    const tjRe = /\((?:\\.|[^\\()])*\)\s*Tj|\[((?:\((?:\\.|[^\\()])*\)|[^\]])*)\]\s*TJ/g;
    let t;
    while ((t = tjRe.exec(plain))) {
      const chunk = t[0];
      const inner = chunk.match(/\((?:\\.|[^\\()])*\)/g) || [];
      texts.push(inner.map((x) => x.slice(1, -1).replace(/\\([()\\])/g, '$1')).join(''));
    }
  }
  const joined = texts.join(' ').replace(/\s+/g, ' ').trim();
  if (!joined) throw new Error('PDF 抽不出文本层（多为扫描件或嵌入子集字体），请改传原件或走人工摘录');
  const cjk = (joined.match(/[\u4e00-\u9fa5]/g) || []).length;
  const warn = cjk / Math.max(1, joined.length) < 0.05
    ? '该 PDF 的中文比例很低，多为嵌入子集字体乱码，抽取结果不可靠，建议改传 Word/Excel 原件'
    : '';
  return { blocks: [{ type: 'p', index: 1, text: joined }], warn: warn };
}

/* ---------------- 文本类 ---------------- */
function textBlocks(text) {
  const lines = text.split(/\r?\n/);
  const blocks = [];
  lines.forEach((ln, i) => {
    if (!ln.trim()) return;
    /* CSV/TSV 转成表格块，保留行号 */
    if (i === 0 && /[\t,]/.test(ln) && lines.length > 2) return; /* 交给下面统一处理 */
    blocks.push({ type: 'p', index: i + 1, text: ln });
  });
  /* 若像表格，改用 table 块表达，便于映射层按列对齐 */
  if (lines.length > 2) {
    const sep = /\t/.test(text) ? '\t' : (/,/.test(text) ? ',' : '');
    if (sep) {
      const rows = lines.filter((x) => x.trim()).map((x) => splitCsvLine(x, sep));
      if (rows.length && rows[0].length > 1) {
        return [{ type: 'table', index: 1, rows: rows }];
      }
    }
  }
  return blocks;
}
function splitCsvLine(line, sep) {
  if (sep === '\t') return line.split('\t').map((x) => x.trim());
  const out = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') {
      if (q && line[i + 1] === '"') { cur += '"'; i++; } else q = !q;
    } else if (c === sep && !q) { out.push(cur.trim()); cur = ''; }
    else cur += c;
  }
  out.push(cur.trim());
  return out;
}

/* ---------------- 渲染成「带位置标记的文本」 ---------------- */
function renderText(kind, blocks) {
  const lines = [];
  blocks.forEach((b) => {
    if (b.type === 'p') {
      lines.push('[段落 ' + b.index + '] ' + b.text);
    } else if (b.type === 'table') {
      lines.push('[表格 ' + b.index + ']');
      b.rows.forEach((cells, ri) => {
        lines.push('  [行 ' + (ri + 1) + '] ' + cells.map((c, ci) => colName(ci) + '=' + (c || '')).join(' | '));
      });
    } else if (b.type === 'sheet') {
      lines.push('[工作表 ' + b.index + ']');
      b.rows.forEach((r) => {
        lines.push('  [行 ' + r.row + '] ' + r.cells.map((c) => c.col + '=' + c.v).join(' | '));
      });
    }
  });
  return lines.join('\n');
}

/* ---------------- 入口 ---------------- */
async function extractDocument(absPath, opts) {
  const o = opts || {};
  const st = await fsp.stat(absPath);
  const ext = path.extname(absPath).toLowerCase();
  const buf = await fsp.readFile(absPath);
  let blocks = [];
  let warn = '';
  let method = '';

  if (ext === '.docx') { blocks = docxBlocks(buf); method = 'docx-xml'; }
  else if (ext === '.odt') { blocks = odtBlocks(buf); method = 'odt-xml'; }
  else if (ext === '.xlsx') { blocks = xlsxBlocks(buf); method = 'xlsx-xml'; }
  else if (ext === '.pdf') { const r = pdfBlocks(buf); blocks = r.blocks; warn = r.warn || ''; method = 'pdf-textlayer'; }
  else if (['.txt', '.md', '.csv', '.tsv', '.json', '.xml', '.log', '.yaml', '.yml'].includes(ext)) {
    blocks = textBlocks(buf.toString('utf8').replace(/^\uFEFF/, ''));
    method = 'plain-text';
  } else if (ext === '.doc') {
    throw new Error('.doc 是 Word 97-2003 二进制格式，无法直接抽取；请用 Word 另存为 .docx 后重传');
  } else if (ext === '.xls') {
    throw new Error('.xls 是 Excel 97-2003 二进制格式，无法直接抽取；请另存为 .xlsx 后重传');
  } else if (['.png', '.jpg', '.jpeg', '.bmp', '.tif', '.tiff', '.webp'].includes(ext)) {
    throw new Error('这是图片/扫描件，没有文字层。当前版本不做 OCR：请上传对应的电子表单，或将关键页人工摘录后写入');
  } else {
    throw new Error('暂不支持 ' + ext + '：可解析 .docx / .odt / .xlsx / .pdf / .csv / .txt / .md');
  }

  const full = renderText(ext, blocks);
  if (!full.trim()) throw new Error('文件解析结果为空：可能是空文档、加密文档或纯图片内容');

  const chars = full.length;
  const text = chars > MAX_TEXT ? full.slice(0, MAX_TEXT) : full;
  return {
    kind: ext.replace('.', ''),
    method: method,
    text: text,
    chars: chars,
    truncated: chars > MAX_TEXT,
    blocks: blocks.length,
    warn: warn,
    sha256: 'sha256:' + crypto.createHash('sha256').update(buf).digest('hex'),
    bytes: st.size,
    mtime: st.mtime.toISOString(),
  };
}

module.exports = { extractDocument: extractDocument, readZip: readZip };
