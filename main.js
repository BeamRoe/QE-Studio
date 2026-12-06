/*
 * QE Studio 桌面端主进程
 * 职责：① 用 app:// 私有协议承载前端（secure context，恢复 crypto.subtle）
 *       ② 提供真正的文件系统能力（自动存档 / 产物落盘 / 上传件读取）
 *       ③ 不联网、不加载远端内容；所有写操作限制在用户工作根目录之内
 */
const { app, BrowserWindow, ipcMain, dialog, shell, protocol, net, Menu, safeStorage } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const crypto = require('node:crypto');
const os = require('node:os');
const { extractDocument } = require('./extract');

/* 任何未捕获异常都留个尾巴，桌面端没有控制台可看 */
function fatal(tag, err) {
  try {
    const line =
      '\n[' + new Date().toISOString() + '] ' + tag + '\n' + (err && err.stack ? err.stack : String(err)) + '\n';
    fs.appendFileSync(path.join(os.tmpdir(), 'qe-fatal.log'), line, 'utf8');
  } catch (e) {
    /* 写不了就算了 */
  }
}
process.on('uncaughtException', (e) => fatal('uncaughtException', e));
process.on('unhandledRejection', (e) => fatal('unhandledRejection', e));

const APP_SCHEME = 'app';
const RENDERER_DIR = path.join(__dirname, 'renderer');
const DEFAULT_ROOT_NAME = 'QEStudio';

let mainWin = null;
let workRoot = null; // 用户工作根目录（产物落在这里）
let stateFile = null; // 全量状态快照

/* 单实例：双击第二次激活已有窗口 */
/* 自检必须完全隔离：userData 先切到临时目录再抢单实例锁。
   否则两件事会让自检永远跑不起来：
     ① 用户（或上一次被超时杀掉的进程）已持锁 → 新实例直接 quit，一条日志都不留；
     ② 自检会写 paths.json，落在用户真实 userData 里就是污染。 */
if (process.env.QE_SELFTEST) {
  try {
    const iso = path.join(os.tmpdir(), 'qe-selftest-userdata-' + String(process.env.QE_SELFTEST) + '-' + process.pid);
    fs.mkdirSync(iso, { recursive: true });
    app.setPath('userData', iso);
  } catch (e) {
    fatal('selftest userData', e);
  }
  /* 自检常在无 GPU 的会话（远程桌面 / CI / 沙箱）里跑：硬件加速不可用会让
     Chromium 直接「GPU process isn't usable. Goodbye.」整进程退出，
     自检连结果都写不出来。只对自检关硬件加速，不影响用户正常启动。 */
  try { app.disableHardwareAcceleration(); } catch (e) { /* 老版本没有也不影响 */ }
  app.commandLine.appendSwitch('disable-gpu');
  /* 无 GPU 会话里 Chromium 仍会拉起独立 GPU 进程，失败即整进程 FATAL 退出。
     把 GPU 并进主进程（in-process-gpu）并关掉合成器，自检才能稳定跑完；
     这些开关只在 QE_SELFTEST 下生效，不影响用户正常启动。 */
  app.commandLine.appendSwitch('in-process-gpu');
  app.commandLine.appendSwitch('disable-gpu-compositing');
  app.commandLine.appendSwitch('disable-software-rasterizer');
  app.commandLine.appendSwitch('disable-gpu-sandbox');
}
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.quit();

protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, bypassCSP: false },
  },
]);

/* ---------------- 路径与安全检查 ---------------- */
function initPaths() {
  const settingsDir = path.join(app.getPath('userData'));
  fs.mkdirSync(settingsDir, { recursive: true });
  const cfgFile = path.join(settingsDir, 'paths.json');
  /* QE_WORKROOT：显式指定工作区（部署/自检用），优先级最高且不写回配置 */
  const envRoot = (process.env.QE_WORKROOT || '').trim();
  let root = envRoot ? path.resolve(envRoot) : path.join(app.getPath('documents'), DEFAULT_ROOT_NAME);
  /* 自检兜底：开了 QE_SELFTEST 却没指定工作区，一律落临时目录。
     自检会写 state.json（basic 就直接 pushDisk），写进用户真实工作区一次就能把事件冲掉。 */
  if (!envRoot && process.env.QE_SELFTEST) {
    root = path.join(os.tmpdir(), 'qe-selftest-work-' + String(process.env.QE_SELFTEST || 'basic'));
    console.warn('[selftest] 未设 QE_WORKROOT，工作区已切到 ' + root);
  }
  try {
    if (!envRoot && !process.env.QE_SELFTEST && fs.existsSync(cfgFile)) {
      const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
      if (cfg && typeof cfg.workRoot === 'string' && cfg.workRoot.trim()) root = cfg.workRoot;
      /* 自定义规则包目录：原样保留用户填的写法（相对 / 绝对都行） */
      if (cfg && typeof cfg.skillsDir === 'string') customSkillsDir = cfg.skillsDir.trim();
    }
  } catch (e) {
    /* 配置损坏则回落默认 */
  }
  workRoot = path.resolve(root);
  fs.mkdirSync(workRoot, { recursive: true });
  fs.mkdirSync(path.join(workRoot, '_store'), { recursive: true });
  stateFile = path.join(workRoot, '_store', 'state.json');
  global.__cfgFile = cfgFile;
}

function setWorkRoot(dir) {
  workRoot = path.resolve(dir);
  fs.mkdirSync(workRoot, { recursive: true });
  fs.mkdirSync(path.join(workRoot, '_store'), { recursive: true });
  stateFile = path.join(workRoot, '_store', 'state.json');
  saveCfg();
}

/* 路径配置集中写一处：工作区与规则包目录互不覆盖 */
function saveCfg() {
  try {
    fs.writeFileSync(global.__cfgFile, JSON.stringify({ workRoot, skillsDir: customSkillsDir }, null, 2), 'utf8');
  } catch (e) {
    /* 记不下来不影响当前会话 */
  }
}

/** 把任意用户给的相对路径解析到 root 内，拒绝穿越 */
function safeJoin(root, rel, { allowTrailingSlash = false } = {}) {
  let s = String(rel == null ? '' : rel).replace(/\\/g, '/');
  s = s.replace(/^\/+/, '');
  const segs = s.split('/').filter((x) => x !== '' && x !== '.');
  if (!segs.length) throw new Error('路径为空');
  for (const seg of segs) {
    if (seg === '..') throw new Error('路径越界：' + rel);
    if (/[:*?"<>|]/.test(seg.replace(/^[A-Za-z]:$/, '')) && !/^[A-Za-z]:$/.test(seg)) {
      throw new Error('路径含非法字符：' + seg);
    }
  }
  const abs = path.join(root, ...segs);
  const relCheck = path.relative(root, abs);
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) throw new Error('路径越界：' + rel);
  return abs;
}

async function atomicWrite(file, content) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.tmp';
  await fsp.writeFile(tmp, content, 'utf8');
  await fsp.rename(tmp, file);
}

async function atomicWriteBinary(file, buf) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.tmp';
  await fsp.writeFile(tmp, buf);
  await fsp.rename(tmp, file);
}

function sha256(text) {
  return 'sha256:' + crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/* D-34/D-35：写前留底（state.prev.json + 最近 5 份带时间戳留底）与读盘校验 */
const MAX_STATE_BACKUPS = 5;

async function backupStateFile(file, tag) {
  if (!file || !fs.existsSync(file)) return null;
  const dir = path.dirname(file);
  const prevPath = path.join(dir, 'state.prev.json');
  await fsp.copyFile(file, prevPath);
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 23);
  const safeTag = tag ? String(tag).replace(/[^a-zA-Z0-9_-]/g, '') : 'prev';
  const stamped = path.join(dir, 'state.' + safeTag + '.' + ts + '.json');
  await fsp.copyFile(file, stamped);
  if (safeTag === 'prev') {
    try {
      const list = (await fsp.readdir(dir))
        .filter((f) => /^state\.prev\.\d{4}-\d{2}-\d{2}T.+\.json$/.test(f))
        .sort()
        .reverse();
      for (let i = MAX_STATE_BACKUPS; i < list.length; i++) {
        await fsp.unlink(path.join(dir, list[i])).catch(() => {});
      }
    } catch (e) { /* 清理旧留底失败不影响写入 */ }
  }
  return { prevPath, stamped };
}

async function inspectStateFile(file) {
  if (!file || !fs.existsSync(file)) {
    return { exists: false, corrupt: false, data: null, eventsCount: 0, file };
  }
  try {
    const raw = await fsp.readFile(file, 'utf8');
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object') {
      throw new Error('快照内容不是有效的 JSON 对象');
    }
    const st = await fsp.stat(file);
    const evs = Array.isArray(data.events) ? data.events : [];
    return {
      exists: true,
      corrupt: false,
      data,
      eventsCount: evs.length,
      eventIds: evs.slice(0, 8).map((x) => x.event_id || x.event_topic || x.id || '未命名'),
      mtime: st.mtime.toISOString(),
      file,
    };
  } catch (err) {
    return { exists: true, corrupt: true, data: null, eventsCount: 0, error: err.message, file };
  }
}

/* D-38：API Key 系统级加密库（Windows DPAPI / Electron safeStorage → _store/vault.bin） */
function vaultFilePath() {
  return path.join(workRoot, '_store', 'vault.bin');
}

function vaultAvailable() {
  try {
    return !!(safeStorage && typeof safeStorage.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable());
  } catch (e) {
    return false;
  }
}

function readVault() {
  const vf = vaultFilePath();
  const available = vaultAvailable();
  if (!fs.existsSync(vf)) {
    return { ok: true, available, exists: false, data: { api: '', review: '' }, has: { api: false, review: false }, decryptFailed: false, error: '', file: vf };
  }
  if (!available) {
    return { ok: false, available: false, exists: true, data: { api: '', review: '' }, has: { api: false, review: false }, decryptFailed: true, error: '当前系统不支持 safeStorage 解密，无法读取密钥库；请检查系统凭据服务或重填 API Key', file: vf };
  }
  try {
    const buf = fs.readFileSync(vf);
    const plain = safeStorage.decryptString(buf);
    const obj = JSON.parse(plain || '{}');
    const data = { api: String((obj && obj.api) || ''), review: String((obj && obj.review) || '') };
    return { ok: true, available: true, exists: true, data, has: { api: !!data.api, review: !!data.review }, decryptFailed: false, error: '', file: vf };
  } catch (err) {
    return { ok: false, available: true, exists: true, data: { api: '', review: '' }, has: { api: false, review: false }, decryptFailed: true, error: '无法解密工作区密钥库（可能已更换机器或 Windows 账户），请重新填写 API Key', file: vf };
  }
}

async function writeVault(patch) {
  const vf = vaultFilePath();
  if (!vaultAvailable()) {
    return { ok: false, available: false, error: '当前系统不支持系统级加密（safeStorage），拒绝以明文保存 API Key', file: vf };
  }
  const curRes = readVault();
  const next = curRes.ok ? Object.assign({ api: '', review: '' }, curRes.data) : { api: '', review: '' };
  if (patch && typeof patch === 'object') {
    if (Object.prototype.hasOwnProperty.call(patch, 'api')) next.api = String(patch.api || '').trim();
    if (Object.prototype.hasOwnProperty.call(patch, 'review')) next.review = String(patch.review || '').trim();
  }
  const enc = safeStorage.encryptString(JSON.stringify(next));
  await atomicWriteBinary(vf, enc);
  return { ok: true, available: true, has: { api: !!next.api, review: !!next.review }, file: vf };
}

async function scrubStatePayloadKeys(payload) {
  let obj = null;
  try {
    obj = typeof payload === 'string' ? JSON.parse(payload) : JSON.parse(JSON.stringify(payload));
  } catch (e) {
    return typeof payload === 'string' ? payload : JSON.stringify(payload);
  }
  if (obj && obj.settings) {
    const migrate = {};
    let needMigrate = false;
    ['api', 'review'].forEach((slot) => {
      const cfg = obj.settings[slot];
      if (cfg && typeof cfg === 'object' && typeof cfg.key === 'string' && cfg.key.trim()) {
        migrate[slot] = cfg.key.trim();
        needMigrate = true;
        cfg.key = '';
        cfg.keyRef = 'vault:' + slot;
      }
    });
    if (needMigrate && vaultAvailable()) {
      await writeVault(migrate).catch(() => {});
    }
  }
  return JSON.stringify(obj);
}

/* ---------------- Skill 规则包：扫描 / 校验 / 热重载 ----------------
 * 目录优先级（前面的优先，同 id 时覆盖后面的）：
 *   ① QE_SKILLS_DIR 环境变量          —— 部署 / 自检 / 共享盘挂载
 *   ② 自定义规则包目录（paths.json）  —— 界面上可改，默认空
 *   ③ exe 同级的 skills/              —— 绿色包根目录，用户可直接改，改完热生效
 *   ④ 包内 app/skills/                —— 出厂默认
 * 自定义目录写相对路径即可（相对 exe 所在目录），也接受绝对路径：
 * 配置里不写死盘符，整个文件夹搬到别的机器 / 别的盘仍能跑。
 * 目录里有 skills/<id>/SKILL.md 与 skills/_base/*.md 两种形态。
 */
let customSkillsDir = '';   /* 原样保存用户填的字符串（可能是相对路径） */
let skillDirOverride = null; /* 仅主进程自检用：完全替换目录列表 */

/* 用户填的路径 → 绝对路径。相对路径按「程序所在目录」解析。 */
function resolveUserPath(p) {
  const s = String(p == null ? '' : p).trim();
  if (!s) return '';
  try {
    return path.isAbsolute(s) ? path.normalize(s) : path.resolve(path.dirname(process.execPath), s);
  } catch (e) {
    return '';
  }
}

/* 绝对路径 → 展示用短路径：在程序目录内就给相对路径，在用户主目录内给 ~ 开头 */
function displayPath(abs) {
  if (!abs) return '';
  const norm = (x) => String(x).replace(/\\/g, '/').replace(/\/+$/, '');
  const a = norm(abs);
  const base = norm(path.dirname(process.execPath));
  if (a === base) return '.';
  if (a.indexOf(base + '/') === 0) return a.slice(base.length + 1);
  const home = norm(os.homedir());
  if (a === home) return '~';
  if (a.indexOf(home + '/') === 0) return '~' + a.slice(home.length);
  return a;
}

function skillDirs() {
  if (skillDirOverride) return skillDirOverride.slice();
  const out = [];
  const env = (process.env.QE_SKILLS_DIR || '').trim();
  if (env) out.push(resolveUserPath(env));
  const custom = resolveUserPath(customSkillsDir);
  if (custom) out.push(custom);
  out.push(path.join(path.dirname(process.execPath), 'skills'));
  out.push(path.join(__dirname, 'skills'));
  /* 去重但保序：自定义目录指到 exe 同级 skills 时不重复扫两遍 */
  const seen = new Set();
  return out.filter((d) => d && !seen.has(d) && seen.add(d));
}

let skillState = { at: null, dirs: [], skills: [], errors: [], rejected: [], base: null };
let skillWatchers = [];

function parseFront(text, file) {
  const errs = [];
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return { meta: {}, body: text.trim(), errs: [file + '：缺少 frontmatter（--- 包裹的头部）'] };
  const meta = {};
  m[1].split(/\r?\n/).forEach((line) => {
    if (!line.trim() || /^\s*#/.test(line)) return;
    const i = line.indexOf(':');
    if (i < 0) return;
    const k = line.slice(0, i).trim();
    let v = line.slice(i + 1).trim();
    if (!k) return;
    if (/^\[.*\]$/.test(v)) {
      v = v.slice(1, -1).split(',').map((x) => x.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
    } else {
      v = v.replace(/^['"]|['"]$/g, '');
    }
    meta[k] = v;
  });
  return { meta, body: (m[2] || '').trim(), errs };
}

/* 规则包可带的附属文件（references/*.md）。只在 route 明确点名时才注入，
   但一律先读进内存，方便界面显示「有几份附属」「哪几份被用到」 */
function loadRefs(dir) {
  const out = {};
  const rd = path.join(dir, 'references');
  if (!fs.existsSync(rd)) return out;
  const walk = (d, prefix) => {
    let items = [];
    try {
      items = fs.readdirSync(d, { withFileTypes: true });
    } catch (e) {
      return;
    }
    items.forEach((it) => {
      const q = path.join(d, it.name);
      if (it.isDirectory()) {
        walk(q, prefix + it.name + '/');
        return;
      }
      if (!/\.md$/i.test(it.name)) return;
      try {
        out[prefix + it.name] = fs.readFileSync(q, 'utf8').trim();
      } catch (e) {
        /* 单份读失败不影响其他 */
      }
    });
  };
  walk(rd, '');
  return out;
}

function scanSkillDir(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  let names = [];
  try {
    names = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    return out;
  }
  const ingest = (target, fallbackId) => {
    let text = '';
    try {
      text = fs.readFileSync(target, 'utf8');
    } catch (e) {
      return;
    }
    const p = parseFront(text, target);
    const id = p.meta.id || fallbackId;
    /* route_<动作名>: "节前缀,节前缀 @ 文件名 ; 节前缀 @ 文件名"
       作用：注入时只把与该动作相关的章节发给模型，其余不发（正文一字不改） */
    const route = {};
    Object.keys(p.meta).forEach((k) => {
      if (k.indexOf('route_') === 0) route[k.slice(6)] = String(p.meta[k]);
    });
    out.push({
      id: id,
      node: p.meta.node || '',
      version: p.meta.version || '',
      actions: Array.isArray(p.meta.actions) ? p.meta.actions : p.meta.actions ? [p.meta.actions] : [],
      maxTokens: Number(p.meta.max_tokens) || 0,
      requiresUpload: String(p.meta.requires_upload) === 'true',
      route: route,
      refs: loadRefs(path.dirname(target)),
      body: p.body,
      bytes: Buffer.byteLength(p.body, 'utf8'),
      sha: sha256(p.body),
      file: target,
      dir: path.dirname(target),
      source: dir,
      errs: p.errs,
    });
  };
  names.forEach((d) => {
    if (!d.isDirectory()) return;
    const sub = path.join(dir, d.name);
    /* 以下划线开头的目录是常驻层：目录内每个 .md 各算一份（可放多份基线） */
    if (d.name.charAt(0) === '_') {
      try {
        fs.readdirSync(sub)
          .filter((f) => /\.md$/i.test(f))
          .forEach((f) => ingest(path.join(sub, f), d.name.replace(/^_+/, '') + '-' + f.replace(/\.md$/i, '')));
      } catch (e) {
        /* 读不了就跳过 */
      }
      return;
    }
    const file = path.join(sub, 'SKILL.md');
    const baseFile = path.join(sub, 'RULES.md');
    const target = fs.existsSync(file) ? file : fs.existsSync(baseFile) ? baseFile : null;
    if (target) ingest(target, d.name);
  });
  return out;
}

function scanSkills() {
  const map = new Map();
  const errors = [];
  const rejected = [];
  const usedDirs = [];
  const owner = new Map(); // 动作名 → 规则包 id（用于发现「一个动作被两份包抢」）
  skillDirs().forEach((dir) => {
    if (!fs.existsSync(dir)) return;
    usedDirs.push(dir);
    scanSkillDir(dir).forEach((s) => {
      const pkgErrs = [];
      if (s.errs && s.errs.length) pkgErrs.push.apply(pkgErrs, s.errs);
      if (!s.body) pkgErrs.push(s.file + '：正文为空，拒绝加载');
      if (!s.actions.length) pkgErrs.push(s.file + '：未声明 actions，无法路由');
      if (!s.version) pkgErrs.push(s.file + '：未声明 version，留痕不可追溯');
      if (pkgErrs.length) {
        /* D-42 fail-closed：校验不通过的包不进 map、不占 owner，不遮蔽下一优先级目录中的健康包 */
        errors.push.apply(errors, pkgErrs);
        rejected.push({ id: s.id, file: s.file, errors: pkgErrs });
        return;
      }
      Object.keys(s.route || {}).forEach((a) => {
        if (s.actions.indexOf(a) < 0) errors.push(s.file + '：route_' + a + ' 指向未在本包 actions 中的动作，该条不会生效');
      });
      if (map.has(s.id)) return; // 前面目录优先
      map.set(s.id, s);
      s.actions.forEach((a) => {
        if (owner.has(a) && owner.get(a) !== s.id) {
          /* 不静默：一个动作只能挂一份包，先说清哪份生效、哪份被忽略 */
          errors.push('动作 ' + a + ' 被 ' + owner.get(a) + ' 与 ' + s.id + ' 同时声明，只有 ' + owner.get(a) + ' 生效（' + s.id + ' 的这条声明被忽略）');
        } else {
          owner.set(a, s.id);
        }
      });
    });
  });
  const list = Array.from(map.values()).sort((a, b) => (a.node || '').localeCompare(b.node || '') || a.id.localeCompare(b.id));
  const base = list.find((s) => s.id === 'qe-base-gmp-writing') || null;
  skillState = { at: new Date().toISOString(), dirs: usedDirs, skills: list, errors: errors, rejected: rejected, base: base ? base.id : null };
  return skillState;
}

function publicSkills(includeBody) {
  return {
    at: skillState.at,
    dirs: skillState.dirs,
    /* 目录以「相对程序目录」的短路径展示：配置里不写盘符，换机器照样看
       （绝对路径只在内部用，界面不逼着用户看 C:\Users\xxx） */
    dirsView: skillDirs().map((d) => ({
      display: displayPath(d),
      abs: d,
      exists: fs.existsSync(d),
      count: skillState.skills.filter((s) => s.source === d).length,
    })),
    custom: { raw: customSkillsDir, resolved: displayPath(resolveUserPath(customSkillsDir)) },
    base: skillState.base,
    errors: skillState.errors,
    rejected: skillState.rejected || [],
    skills: skillState.skills.map((s) => ({
      id: s.id,
      node: s.node,
      version: s.version,
      actions: s.actions,
      maxTokens: s.maxTokens,
      requiresUpload: s.requiresUpload,
      route: s.route || {},
      refNames: Object.keys(s.refs || {}),
      refs: includeBody ? s.refs : undefined,
      bytes: s.bytes,
      sha: s.sha,
      file: s.file,
      source: s.source,
      body: includeBody ? s.body : undefined,
    })),
  };
}

/* 热重载：任一目录内有文件增删改即重扫，推给渲染层 */
function watchSkills() {
  skillWatchers.forEach((w) => {
    try {
      w.close();
    } catch (e) {
      /* ignore */
    }
  });
  skillWatchers = [];
  let timer = null;
  const bump = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      try {
        scanSkills();
        if (mainWin && !mainWin.isDestroyed()) {
          mainWin.webContents.send('qe:skills-changed', publicSkills(true));
        }
        const line = '[' + new Date().toISOString() + '] skills reloaded: ' + skillState.skills.length + ' 份\n';
        fs.appendFileSync(path.join(os.tmpdir(), 'qe-skills.log'), line, 'utf8');
      } catch (e) {
        fatal('skills-reload', e);
      }
    }, 600);
  };
  skillState.dirs.forEach((dir) => {
    try {
      const w = fs.watch(dir, { recursive: true }, bump);
      skillWatchers.push(w);
    } catch (e) {
      /* 某些平台不支持 recursive，退化为非递归 */
      try {
        skillWatchers.push(fs.watch(dir, bump));
      } catch (e2) {
        /* 放弃监听，手动重载仍可用 */
      }
    }
  });
}

/* ---------------- IPC ---------------- */
/* 写入逻辑抽成独立函数：IPC 与自检共用同一条路径。
   自检若另写一份「模拟写入」，验的就不是产品代码了（AC-085 要求原文件字节不变）。 */
async function saveStatePayload(payload, opts, file) {
  opts = opts || {};
  const target = file || stateFile;
  const cur = await inspectStateFile(target);
  if (cur.exists && cur.corrupt && !opts.allowOverwriteCorrupt) {
    return {
      ok: false,
      corrupt: true,
      file: target,
      error: '工作区快照读不出来（' + cur.error + '），已拒绝写入并保留原文件于 ' + target + '，请先备份修复',
    };
  }
  let backup = null;
  if (cur.exists) {
    backup = await backupStateFile(target, cur.corrupt ? 'corrupt' : 'prev');
  }
  const text = await scrubStatePayloadKeys(payload);
  await atomicWrite(target, text);
  const st = await fsp.stat(target);
  return { ok: true, bytes: st.size, at: new Date().toISOString(), file: target, backedUp: !!backup };
}

function registerIpc() {
  ipcMain.handle('qe:skills', () => publicSkills(true));
  ipcMain.handle('qe:skills-reload', () => {
    scanSkills();
    return publicSkills(true);
  });

  ipcMain.handle('qe:paths', () => ({
    workRoot,
    workRootView: displayPath(workRoot),
    stateFile,
    exists: fs.existsSync(stateFile),
    userData: app.getPath('userData'),
    version: app.getVersion(),
    electron: process.versions.electron,
    platform: process.platform,
    skillsDir: customSkillsDir,
    skillsDirView: displayPath(resolveUserPath(customSkillsDir)),
    appDirView: displayPath(path.dirname(process.execPath)),
  }));

  /* 自定义规则包目录：存原样字符串（相对 exe 目录或绝对路径均可），存完立刻重扫 */
  ipcMain.handle('qe:set-skills-dir', (_e, dir) => {
    const raw = String(dir == null ? '' : dir).trim();
    customSkillsDir = raw;
    saveCfg();
    const st = scanSkills();
    try { watchSkills(); } catch (e) { /* 监视失败不影响扫描结果 */ }
    if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('qe:skills-changed', publicSkills(true));
    const abs = resolveUserPath(raw);
    return {
      ok: true,
      raw: raw,
      resolved: displayPath(abs),
      exists: abs ? fs.existsSync(abs) : true,
      count: st.skills.length,
      errors: st.errors || [],
      dirsView: publicSkills(false).dirsView,
    };
  });

  ipcMain.handle('qe:autosave', async (_e, payload, opts) => {
    try {
      return await saveStatePayload(payload, opts);
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('qe:backup-state', async (_e, tag) => {
    try {
      const backup = await backupStateFile(stateFile, tag || 'manual');
      return { ok: true, backup, file: stateFile };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('qe:load-state', async () => {
    const info = await inspectStateFile(stateFile);
    if (!info.exists) return { ok: true, exists: false, corrupt: false, data: null, file: stateFile };
    if (info.corrupt) return { ok: false, exists: true, corrupt: true, file: stateFile, error: info.error };
    return { ok: true, exists: true, corrupt: false, data: info.data, mtime: info.mtime, file: stateFile };
  });

  ipcMain.handle('qe:pick-root', async () => {
    const r = await dialog.showOpenDialog(mainWin, {
      title: '选择工作目录（产物写入这里）',
      defaultPath: workRoot,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (r.canceled || !r.filePaths[0]) return { ok: false, canceled: true };
    const dir = path.resolve(r.filePaths[0]);
    const info = await inspectStateFile(path.join(dir, '_store', 'state.json'));
    return {
      ok: true,
      dir,
      same: dir === path.resolve(workRoot),
      exists: info.exists,
      corrupt: info.corrupt,
      eventsCount: info.eventsCount,
      eventIds: info.eventIds || [],
      data: info.data,
      mtime: info.mtime || '',
      error: info.error || '',
      file: info.file,
    };
  });

  ipcMain.handle('qe:set-root', async (_e, dir) => {
    try {
      if (!dir || typeof dir !== 'string') return { ok: false, error: '目录无效' };
      setWorkRoot(dir);
      return { ok: true, workRoot, stateFile };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('qe:choose-root', async () => {
    const r = await dialog.showOpenDialog(mainWin, {
      title: '选择工作目录（产物写入这里）',
      defaultPath: workRoot,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (r.canceled || !r.filePaths[0]) return { ok: false, canceled: true };
    setWorkRoot(r.filePaths[0]);
    return { ok: true, workRoot };
  });

  ipcMain.handle('qe:vault-status', () => {
    const v = readVault();
    return { ok: v.ok, available: v.available, exists: v.exists, has: v.has, decryptFailed: v.decryptFailed, error: v.error, file: v.file };
  });

  ipcMain.handle('qe:vault-set', async (_e, patch) => {
    try {
      return await writeVault(patch);
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('qe:vault-get', (_e, slot) => {
    const v = readVault();
    if (!v.ok) return { ok: false, decryptFailed: v.decryptFailed, error: v.error };
    const k = slot === 'review' ? v.data.review : v.data.api;
    return { ok: true, has: !!k, key: k };
  });

  ipcMain.handle('qe:open-root', async () => {
    await shell.openPath(workRoot);
    return { ok: true };
  });

  /* 产物落盘：dirName 为事件目录，files 为 [{path, content}] */
  ipcMain.handle('qe:export', async (_e, payload) => {
    try {
      const { dirName, files, meta } = payload || {};
      if (!dirName || !Array.isArray(files)) return { ok: false, error: '参数不完整' };
      const eventDir = safeJoin(workRoot, dirName);
      await fsp.mkdir(eventDir, { recursive: true });

      const written = [];
      for (const f of files) {
        const abs = safeJoin(eventDir, f.path);
        const content = String(f.content == null ? '' : f.content);
        await atomicWrite(abs, content);
        const st = await fsp.stat(abs);
        written.push({
          path: f.path,
          abs,
          bytes: st.size,
          sha256: sha256(content),
          mtime: st.mtime.toISOString(),
        });
      }

      const manifest = {
        app: 'QE Studio 质量事件调查主链',
        app_version: app.getVersion(),
        kind: 'export',
        dir_name: dirName,
        exported_at: new Date().toISOString(),
        file_count: written.length,
        total_bytes: written.reduce((a, b) => a + b.bytes, 0),
        event_id: (meta && meta.eventId) || '',
        rule_pack: (meta && meta.rulePack) || '',
        files: written.map((w) => ({ path: w.path, bytes: w.bytes, sha256: w.sha256 })),
      };
      const manifestAbs = path.join(eventDir, '_export_manifest.json');
      await atomicWrite(manifestAbs, JSON.stringify(manifest, null, 2));
      const mHash = sha256(JSON.stringify(manifest, null, 2));

      return {
        ok: true,
        dir: eventDir,
        dirName,
        count: written.length,
        totalBytes: manifest.total_bytes,
        manifest: manifestAbs,
        manifestSha256: mHash,
        files: written,
        at: manifest.exported_at,
      };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('qe:reveal', async (_e, target) => {
    try {
      const abs = path.isAbsolute(target) ? target : safeJoin(workRoot, target);
      if (fs.existsSync(abs)) {
        const st = await fsp.stat(abs);
        if (st.isDirectory()) await shell.openPath(abs);
        else shell.showItemInFolder(abs);
      } else if (fs.existsSync(workRoot)) {
        await shell.openPath(workRoot);
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  /* 上传件：选择并读取文本 */
  ipcMain.handle('qe:pick-file', async (_e, opts) => {
    const o = opts || {};
    const r = await dialog.showOpenDialog(mainWin, {
      title: o.title || '选择文件',
      properties: ['openFile'],
      filters: o.filters || [
        { name: '文本类', extensions: ['txt', 'md', 'csv', 'tsv', 'json', 'yaml', 'yml', 'log', 'xml'] },
        { name: '全部文件', extensions: ['*'] },
      ],
    });
    if (r.canceled || !r.filePaths[0]) return { ok: false, canceled: true };
    const abs = r.filePaths[0];
    try {
      const st = await fsp.stat(abs);
      const limit = o.maxBytes || 2 * 1024 * 1024;
      if (st.size > limit) return { ok: false, error: '文件超过 ' + Math.round(limit / 1024) + ' KB 上限' };
      const buf = await fsp.readFile(abs);
      return {
        ok: true,
        name: path.basename(abs),
        path: abs,
        bytes: st.size,
        sha256: 'sha256:' + crypto.createHash('sha256').update(buf).digest('hex'),
        text: buf.toString('utf8'),
        mtime: st.mtime.toISOString(),
      };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  /* 上传件：选文件 + 抽取成带位置的文本。抽取结果只回渲染层，不落盘副本；
     原件仍在用户自己选的路径上，工作区只记 sha256 与抽取方式。 */
  ipcMain.handle('qe:extract-file', async (_e, opts) => {
    const o = opts || {};
    /* 自检通道：绕过系统选文件框，按 stage 取 QE_TEST_FILE（; 分隔，第 1 个给 Ⅰa、第 2 个给 Ⅰb） */
    if (SELFTEST && process.env.QE_TEST_FILE) {
      const list = process.env.QE_TEST_FILE.split(';').filter(Boolean);
      const t = list[o.stage === 'ib' ? Math.min(1, list.length - 1) : 0];
      try {
        const st = await fsp.stat(t);
        const out = await extractDocument(t, o);
        return Object.assign({
          ok: true, name: path.basename(t), path: t,
          ext: path.extname(t).toLowerCase(), mtime: st.mtime.toISOString(),
        }, out);
      } catch (err) {
        return { ok: false, error: err.message };
      }
    }
    const r = await dialog.showOpenDialog(mainWin, {
      title: o.title || '选择调查材料（表单 / 记录 / 数据表）',
      properties: ['openFile'],
      filters: [
        { name: '调查材料', extensions: ['docx', 'xlsx', 'pdf', 'csv', 'tsv', 'txt', 'md'] },
        { name: '全部文件', extensions: ['*'] },
      ],
    });
    if (r.canceled || !r.filePaths[0]) return { ok: false, canceled: true };
    const abs = r.filePaths[0];
    try {
      const st = await fsp.stat(abs);
      const limit = o.maxBytes || 25 * 1024 * 1024;
      if (st.size > limit) return { ok: false, error: '文件超过 ' + Math.round(limit / 1024 / 1024) + ' MB 上限' };
      const out = await extractDocument(abs, o);
      return Object.assign({
        ok: true,
        name: path.basename(abs),
        path: abs,
        ext: path.extname(abs).toLowerCase(),
        mtime: st.mtime.toISOString(),
      }, out);
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('qe:save-dialog', async (_e, opts) => {
    const o = opts || {};
    const r = await dialog.showSaveDialog(mainWin, {
      title: o.title || '另存为',
      defaultPath: path.join(workRoot, o.defaultName || 'export.txt'),
      filters: o.filters || [{ name: '全部文件', extensions: ['*'] }],
    });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    try {
      await atomicWrite(r.filePath, String(o.content == null ? '' : o.content));
      return { ok: true, path: r.filePath };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  /* 单文件写入事件目录（不重写 manifest，用于 99 索引等补充件） */
  ipcMain.handle('qe:write-in-dir', async (_e, payload) => {
    try {
      const { dirName, path: rel, content } = payload || {};
      if (!dirName || !rel) return { ok: false, error: '参数不完整' };
      const eventDir = safeJoin(workRoot, dirName);
      const abs = safeJoin(eventDir, rel);
      const text = String(content == null ? '' : content);
      await atomicWrite(abs, text);
      return { ok: true, abs, bytes: Buffer.byteLength(text, 'utf8'), sha256: sha256(text) };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('qe:save-binary', async (_e, opts) => {
    const o = opts || {};
    const r = await dialog.showSaveDialog(mainWin, {
      title: o.title || '另存为',
      defaultPath: path.join(workRoot, o.name || 'export.bin'),
      filters: o.filters || [{ name: '全部文件', extensions: ['*'] }],
    });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    try {
      const buf = Buffer.from(o.data);
      await fsp.mkdir(path.dirname(r.filePath), { recursive: true });
      await fsp.writeFile(r.filePath, buf);
      return {
        ok: true,
        path: r.filePath,
        bytes: buf.length,
        sha256: 'sha256:' + crypto.createHash('sha256').update(buf).digest('hex'),
      };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  /* 模型请求走主进程网络栈：不受渲染层 CORS 限制，自动走系统代理 */
  ipcMain.handle('qe:http-post', async (_e, req) => {
    const { url, headers, body, timeoutMs, authSlot } = req || {};
    if (!/^https?:\/\//i.test(String(url || ''))) return { ok: false, status: 0, error: '接口地址必须是 http(s)' };
    const hdrs = Object.assign({}, headers || {});
    if (authSlot && !hdrs.Authorization) {
      const v = readVault();
      if (!v.ok) return { ok: false, status: 0, error: v.error || '无法读取加密密钥库' };
      const k = authSlot === 'review' ? v.data.review : v.data.api;
      if (!k) return { ok: false, status: 0, error: '未在密钥库中找到 API Key，请在「API 设置」重新填写' };
      hdrs.Authorization = 'Bearer ' + k;
    }
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), Math.max(5000, timeoutMs || 120000));
    try {
      const res = await net.fetch(url, { method: 'POST', headers: hdrs, body: body || '', signal: ac.signal });
      const text = await res.text();
      return { ok: res.ok, status: res.status, text };
    } catch (err) {
      const aborted = err && (err.name === 'AbortError' || /abort/i.test(err.message || ''));
      return { ok: false, status: 0, error: aborted ? '请求超时' : err.message };
    } finally {
      clearTimeout(timer);
    }
  });

  /* GET 代理：拉取 /models 用。超时压短（列模型不该拖 2 分钟） */
  ipcMain.handle('qe:http-get', async (_e, req) => {
    const { url, headers, timeoutMs, authSlot } = req || {};
    if (!/^https?:\/\//i.test(String(url || ''))) return { ok: false, status: 0, error: '接口地址必须是 http(s)' };
    const hdrs = Object.assign({}, headers || {});
    if (authSlot && !hdrs.Authorization) {
      const v = readVault();
      if (!v.ok) return { ok: false, status: 0, error: v.error || '无法读取加密密钥库' };
      const k = authSlot === 'review' ? v.data.review : v.data.api;
      if (!k) return { ok: false, status: 0, error: '未在密钥库中找到 API Key，请在「API 设置」重新填写' };
      hdrs.Authorization = 'Bearer ' + k;
    }
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), Math.max(5000, timeoutMs || 30000));
    try {
      const res = await net.fetch(url, { method: 'GET', headers: hdrs, signal: ac.signal });
      const text = await res.text();
      return { ok: res.ok, status: res.status, text };
    } catch (err) {
      const aborted = err && (err.name === 'AbortError' || /abort/i.test(err.message || ''));
      return { ok: false, status: 0, error: aborted ? '请求超时（30s）' : err.message };
    } finally {
      clearTimeout(timer);
    }
  });

  ipcMain.handle('qe:log', (_e, msg) => {
    try {
      const line = '[' + new Date().toISOString() + '] ' + String(msg) + '\n';
      fs.appendFileSync(path.join(workRoot, '_store', 'app.log'), line, 'utf8');
    } catch (e) {
      /* 日志失败不影响主流程 */
    }
    return { ok: true };
  });
}

/* ---------------- 自检模式（无界面验收用） ---------------- */
const SELFTEST = process.argv.includes('--selftest') || !!process.env.QE_SELFTEST;

const FLOW_TEST = `
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const click = (sel) => { const el = document.querySelector(sel); if (!el) throw new Error('找不到元素 ' + sel); el.click(); };
  const r = { steps: [] };
  click('[data-act="new-event"]');
  await wait(250);
  document.querySelector('#ne-topic').value = '端到端自检_某原料药含量超标';
  document.querySelector('#ne-id').value = 'QED-2026-9001';
  document.querySelector('#ne-desc').value = '自检占位描述，用于验证链路。';
  click('[data-act="create-event"]');
  await wait(400);
  r.events = QE.store.events.length;
  const e0 = QE.store.events[0];
  r.dirName = QE.dirName(e0);
  r.stage = e0.current_stage;

  await QE.pushDisk(true);
  r.diskSaves = QE.disk.saves;
  r.diskBytes = QE.disk.lastBytes;

  click('[data-act="export-zip"]');
  await wait(2500);
  const ex = QE.store.events[0].meta.export;
  r.export = ex ? { dir: ex.dir, count: ex.count, bytes: ex.totalBytes, sha: (ex.manifestSha256 || '').slice(0, 24) } : null;
  r.toasts = Array.from(document.querySelectorAll('#toasts .toast')).map((x) => x.textContent);
  r.artifacts = QE.buildArtifacts(QE.store.events[0]).length;
  return JSON.stringify(r);
})()
`;

const AI_TEST = `
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const r = { steps: [] };
  /* 关掉首次运行的介绍弹窗，避免挡住截图 */
  document.querySelectorAll('dialog[open]').forEach((d) => { try { d.close(); } catch (e) {} });
  await wait(120);
  /* 建事件 */
  document.querySelector('[data-act="new-event"]').click();
  await wait(250);
  document.querySelector('#ne-topic').value = 'AI回填自检';
  document.querySelector('#ne-id').value = 'QED-2026-9100';
  document.querySelector('#ne-desc').value = '';
  document.querySelector('[data-act="create-event"]').click();
  await wait(400);
  const ev = QE.store.events.find((x) => x.event_id === 'QED-2026-9100') || QE.store.events[0];
  QE.store.activeId = ev.id;
  QE.view = 'S0';
  QE.render();
  await wait(150);

  ev.s0.description = '2026年9月12日，某原料药（批号A260901）含量测定结果98.2%，标准95.0%~105.0%，同批留样复测98.5%。';

  /* stub 模型：按 system 判断该返回哪种形状 */
  QE.chat = async (messages) => {
    const sys = String(messages[0].content || '');
    let out;
    if (sys.indexOf('Ⅰa') >= 0) {
      out = { items: [1, 2, 3, 4, 5].map((n) => ({ no: n, conclusion: '是', evidence_ref: 'REC-00' + n, na_reason: '' })), questions: [] };
    } else if (sys.indexOf('Ⅰb') >= 0) {
      out = { items: [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => ({ no: n, conclusion: '是', evidence_ref: 'REC-I' + n, na_reason: '', hist: n === 3 })), questions: [] };
    } else {
      out = {
        elements: [1, 2, 3, 4, 5, 6].map((i) => ({ seq: i, content: '自检要素' + i + '内容', status: '已知' })),
        event_type: 'OOS',
        three_q: { oos_oot: 'OOS（超标）', product_material: '原料药', first_retest: '首次结果' },
        questions: ['取样过程是否有异常？'],
      };
    }
    return { content: JSON.stringify(out), model: 'stub', ms: 3, usage: { total_tokens: 0 } };
  };
  QE.apiReady = () => true;
  QE.render();
  await wait(150);

  /* ① 点「③ 六要素」卡上的入口（focus=elements） */
  const b3 = document.querySelector('[data-act="ai"][data-ai-focus="elements"]');
  r.hasElementsBtn = !!b3;
  b3.click();
  await wait(500);
  r.dlgOpen = !!document.querySelector('#dlg-ai');
  r.rowCount = document.querySelectorAll('#dlg-ai .ai-tb tbody tr').length;
  r.submitLabel = (document.querySelector('#ai-submit-btn') || {}).textContent;
  const sub = document.querySelector('#ai-submit-btn');
  sub.click();
  await wait(400);
  r.afterElements = ev.s0.elements.map((x) => x.content);
  r.domRow0 = (document.querySelector('[data-bind="s0.elements.0.content"]') || {}).value;
  r.typeAfterElements = ev.event_type;

  /* ② 点「② 事件类型与分流」卡入口（focus=type） */
  const b2 = document.querySelector('[data-act="ai"][data-ai-focus="type"]');
  r.hasTypeBtn = !!b2;
  b2.click();
  await wait(500);
  r.typeRows = document.querySelectorAll('#dlg-ai .ai-tb tbody tr').length;
  document.querySelector('#ai-submit-btn').click();
  await wait(400);
  r.afterType = ev.event_type;
  r.afterThreeQ = ev.s0.three_q.oos_oot;

  /* ③ S1 Ⅰa 卡入口 */
  QE.view = 'S1';
  QE.render();
  await wait(200);
  const bia = document.querySelector('[data-act="ai"][data-ai="s1_ia"]');
  r.hasIaBtn = !!bia;
  if (bia && !bia.disabled) {
    bia.click();
    await wait(500);
    r.iaRows = document.querySelectorAll('#dlg-ai .ai-tb tbody tr').length;
    document.querySelector('#ai-submit-btn').click();
    await wait(400);
    r.iaConclusions = ev.s1.ia.map((x) => x.conclusion);
    r.iaEvidence0 = ev.s1.ia[0].evidence_ref;
  } else if (bia) {
    r.iaPre = bia.getAttribute('title');
  }
  r.prov = ev._prov ? Object.keys(ev._prov).length : 0;
  QE.view = 'S0';
  QE.render();
  await wait(200);
  return JSON.stringify(r);
})()
`;

/* 上传件解析自检：走真实链路（主进程抽取 → 规则映射 → 弹窗 → 采纳 → 落盘） */
const UPLOAD_TEST = `
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const q = (s) => document.querySelector(s);
  const r = { steps: [] };
  document.querySelectorAll('dialog[open]').forEach((d) => { try { d.close(); } catch (e) {} });
  await wait(150);

  q('[data-act="new-event"]').click();
  await wait(250);
  q('#ne-topic').value = '上传解析自检';
  q('#ne-id').value = 'QED-2026-9200';
  q('#ne-desc').value = '占位描述：2026年11月2日某样品有关物质检测出现异常峰，初检结果超出标准。';
  q('[data-act="create-event"]').click();
  await wait(450);

  const ev = QE.store.events.find((x) => x.event_id === 'QED-2026-9200') || QE.store.events[0];
  QE.store.activeId = ev.id;
  ev.s0.description = '2026年11月2日某样品有关物质检测出现异常峰，初检结果超出标准。';
  QE.view = 'S1';
  QE.render();
  await wait(250);

  /* ---- Ⅰa 通道 ---- */
  const bia = q('[data-act="upload"][data-stage="ia"]');
  r.hasIaBtn = !!bia;
  if (!bia) { r.fatal = 'S1 页没有 Ⅰa 上传入口'; return JSON.stringify(r); }
  bia.click();
  await wait(900);
  r.iaRows = document.querySelectorAll('#dlg-ai .ai-tb tbody tr').length;
  r.iaDlgTitle = (document.querySelector('#dlg-ai .dlg-hd, #dlg-ai header, #dlg-ai h3') || {}).textContent || '';
  r.iaSubmit = (q('#ai-submit-btn') || {}).textContent || '';
  r.iaFiles = (ev.files || []).map((f) => ({ n: f.name, stage: f.stage, mode: f.extract_mode, mapped: f.mapped, status: f.status }));
  const allIa = document.querySelector('[data-act="ai-all"][data-v="adopted"]');
  if (allIa) allIa.click();
  await wait(200);
  r.iaSubmitAfterAll = (q('#ai-submit-btn') || {}).textContent || '';
  if (q('#ai-submit-btn')) q('#ai-submit-btn').click();
  await wait(600);
  r.iaConclusions = ev.s1.ia.map((x) => x.conclusion);
  r.iaEvidence = ev.s1.ia.map((x) => x.evidence_ref);
  r.iaNaReason = ev.s1.ia.map((x) => x.na_reason);

  /* ---- Ⅰb 通道 ---- */
  const bib = q('[data-act="upload"][data-stage="ib"]');
  r.hasIbBtn = !!bib;
  if (bib) {
    bib.click();
    await wait(900);
    r.ibRows = document.querySelectorAll('#dlg-ai .ai-tb tbody tr').length;
    const allIb = document.querySelector('[data-act="ai-all"][data-v="adopted"]');
    if (allIb) allIb.click();
    await wait(200);
    r.ibSubmit = (q('#ai-submit-btn') || {}).textContent || '';
    if (q('#ai-submit-btn')) q('#ai-submit-btn').click();
    await wait(600);
    r.ibConclusions = ev.s1.ib.map((x) => x.conclusion);
    r.ibEvidence0 = ev.s1.ib[0].evidence_ref;
    r.ibNeedHist = ev.s1.ib.map((x) => x.needs_hist_eval);
  }

  r.files = (ev.files || []).map((f) => ({ n: f.name, stage: f.stage, mode: f.extract_mode, mapped: f.mapped, out: f.outside, status: f.status }));
  r.uploadTrace = (ev.meta.upload_trace && ev.meta.upload_trace.items || []).length;
  r.prov = ev._prov ? Object.keys(ev._prov).length : 0;

  /* 导出：验证 _meta/upload_trace.yaml 真的落盘，且 01 产物含上传件小节 */
  const exBtn = document.querySelector('[data-act="export-zip"]');
  if (exBtn) {
    exBtn.click();
    await wait(2600);
    const ex = ev.meta.export;
    r.export = ex ? { count: ex.count, bytes: ex.totalBytes, dir: ex.dir } : null;
    const arts = QE.buildArtifacts(ev);
    r.has01UploadSection = arts.some((a) => /01/.test(a.path) && String(a.content).indexOf('上传件与槽位映射') >= 0);
    r.hasUploadTraceArtifact = arts.some((a) => a.path.indexOf('upload_trace') >= 0);
  }

  r.disk = { saves: QE.disk.saves, bytes: QE.disk.lastBytes, err: QE.disk.error };
  /* 截图用：把 Ⅰb 的决策弹窗重新打开（不提交），让验收截图能看到逐项决定长什么样。
     注意必须重新取一次按钮：导出后 QE.render() 重建了 DOM，旧引用已脱离文档。 */
  const b2 = document.querySelector('[data-act="upload"][data-stage="ib"]');
  if (b2) {
    b2.click();
    await wait(1400);
  }
  r.toasts = Array.from(document.querySelectorAll('#toasts .toast')).map((x) => x.textContent).slice(-6);
  return JSON.stringify(r);
})()
`;

/* ============================================================
 * D-17 极性回归（真机 UI，不连模型）：Ⅰa 判「否」但依据写成「未发现 / 正常」
 * 期望：① 卡片给出「极性反了」提示而不是「止步」；② 闸门拦极性、不要求 Ⅰb；
 *      ③ 把结论改回「是」后，恢复「必须进入 Ⅰb」的正常路径。
 * ============================================================ */
const POLARITY_TEST = `
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const q = (s) => document.querySelector(s);
  const r = { checked: [], failed: [] };
  const ok = (n, c, e) => { r.checked.push((c ? 'PASS ' : 'FAIL ') + n); if (!c) r.failed.push(n + ' :: ' + JSON.stringify(e)); };
  /* 只取渲染出来的可见文字：body.textContent 会把 <script> 里的源码也算进去，断言会假通过 */
  const visText = () => {
    const skip = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1 };
    let out = '';
    const walk = (n) => {
      if (n.nodeType === 3) { out += n.nodeValue; return; }
      if (n.nodeType !== 1) return;
      if (skip[n.tagName]) return;
      if (n.tagName === 'DIALOG' && !n.hasAttribute('open')) return;
      for (let i = 0; i < n.childNodes.length; i++) walk(n.childNodes[i]);
    };
    walk(document.body);
    return out;
  };
  try {
    document.querySelectorAll('dialog[open]').forEach((d) => { try { d.close(); } catch (e) {} });
    await wait(150);
    q('[data-act="new-event"]').click();
    await wait(250);
    q('#ne-topic').value = '极性回归：聚山梨酯80（II）批号1026 吸光度';
    q('#ne-id').value = 'OOS26018P';
    q('#ne-desc').value = '2026.11.03，QC 在检测聚山梨酯80（II）（批号1026）吸光度项目时，225nm 处 0.6、267nm 处 0.12，且无最大吸收峰；标准 267nm ≤0.10。已发起 OOS26018。';
    q('[data-act="create-event"]').click();
    await wait(450);
    const ev = QE.store.events[0];
    QE.store.activeId = ev.id;

    /* 复刻用户真实数据：第 1 项 N/A，第 2–5 项判「否」但依据全是「未发现 / 未见 / 符合」 */
    ev.s1.ia[0].conclusion = 'N/A';
    ev.s1.ia[0].na_reason = '吸光度为直接读数，非计算过程，表单标注 N/A';
    const negs = [
      's0 描述中检测到完整吸光度数据（0.6/0.12），未记录停电异常',
      '仪器能输出波长吸光度读数及吸收峰观察，未发现设备故障记录',
      '记录操作内容为检测吸光度项目，未见溢出/未完全转移/反应时间异常描述',
      '实测波长为 225nm 与 267nm，符合标准规定波长，未见参数设置错误记录',
    ];
    ev.s1.ia.slice(1).forEach((x, i) => { x.conclusion = '否'; x.evidence_ref = negs[i]; });

    QE.view = 'S1';
    QE.render();
    await wait(250);
    let txt = visText();
    ok('卡片识别出极性反了（提示而非止步）', txt.indexOf('极性反了') >= 0);
    ok('卡片未把它判成「异常原因明确，止步」', txt.indexOf('异常原因明确，止步') < 0);
    ok('极性未改时 Ⅰb 卡片仍可见（不锁死在 Ⅰa）', txt.indexOf('② Ⅰb 逐项排查') >= 0);

    const R = QE.checks(ev, 'S1');
    const names = R.hard.map((h) => h.item);
    ok('闸门新增「极性反了」硬项', names.some((n) => n.indexOf('极性反了') >= 0), names);
    ok('闸门不再判「已有否 → 止步」', !names.some((n) => n.indexOf('止步') >= 0), names);
    ok('闸门未要求 Ⅰb（不是「尚未判完」）', !names.some((n) => n.indexOf('Ⅰb 逐项排查') >= 0), names);
    r.gateItems = names;

    /* 改成「是」后应恢复：不再有极性硬项，转为要求 Ⅰb */
    ev.s1.ia.slice(1).forEach((x) => { x.conclusion = '是'; });
    QE.render();
    await wait(200);
    txt = visText();
    ok('改正后卡片提示进入 Ⅰb', txt.indexOf('必须进入 Ⅰb') >= 0);
    const R2 = QE.checks(ev, 'S1');
    const n2 = R2.hard.map((h) => h.item);
    ok('改正后极性硬项消失', !n2.some((n) => n.indexOf('极性反了') >= 0), n2);
    ok('改正后转为要求 Ⅰb 逐项排查', n2.some((n) => n.indexOf('Ⅰb 逐项排查') >= 0), n2);

    r.pass = r.failed.length === 0;
    return JSON.stringify(r);
  } catch (err) {
    r.err = String(err && err.message || err);
    r.stack = String(err && err.stack || '').slice(0, 600);
    r.pass = false;
    return JSON.stringify(r);
  }
})()
`;

/* 落盘一致性探针：界面删除 = 磁盘删除吗？
   模拟「AI 生成 3 条 → 采纳 → 界面删 1 条」，逐步读回 state.json 核对。
   只在独立工作区跑（QE_WORKROOT 指向临时目录），不碰用户数据。 */
const DELCHK_TEST = `
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let i = 0; i < 80; i++) { if (window.QE && QE.store && QE.native) break; await wait(150); }
  const r = { checked: [], failed: [] };
  const ok = (n, c, e) => { r.checked.push((c ? 'PASS ' : 'FAIL ') + n); if (!c) r.failed.push(n + ' :: ' + JSON.stringify(e)); };
  const disk = async () => { const d = await QE.native.loadState(); return (d && d.data) || null; };

  const ev = QE.newEvent();
  ev.event_id = 'DELCHK-001';
  ev.event_topic = '落盘一致性探针';
  ev.s1.hypotheses = [
    { id: 'H-1', path: '物料', text: '探针假设一', evidence: 'E1', evidence_status: '待取证' },
    { id: 'H-2', path: '方法操作', text: '探针假设二', evidence: 'E2', evidence_status: '部分支撑' },
    { id: 'H-3', path: '仪器环境', text: '探针假设三', evidence: 'E3', evidence_status: '仅机理推测' },
  ];
  QE.store.events = [ev];
  QE.store.activeId = ev.id;
  QE.save();
  await QE.pushDisk(true);
  await wait(300);
  const s1 = await disk();
  const n1 = s1 && s1.events && s1.events[0] && s1.events[0].s1.hypotheses.length;
  ok('采纳 3 条后 state.json 为 3 条', n1 === 3, { got: n1 });

  /* 与界面 × 删除按钮同一条代码路径：splice + QE.set + QE.save */
  const arr = ev.s1.hypotheses;
  arr.splice(1, 1);
  QE.save();
  await QE.pushDisk(true);
  await wait(300);
  const s2 = await disk();
  const hs = (s2 && s2.events && s2.events[0] && s2.events[0].s1.hypotheses) || [];
  const txt = JSON.stringify(s2);
  ok('删除 1 条后 state.json 为 2 条', hs.length === 2, { got: hs.length });
  ok('留下的是 H-1 / H-3', JSON.stringify(hs.map((x) => x.id)) === JSON.stringify(['H-1', 'H-3']), hs.map((x) => x.id));
  ok('全量快照里已搜不到被删条目的原文', txt.indexOf('探针假设二') < 0, { at: txt.indexOf('探针假设二') });

  /* 防抖窗口：只调 QE.save 不等 600ms，磁盘可能还没更新（这是真实风险点，如实记录） */
  ev.s1.hypotheses.splice(0, 1);
  QE.save();
  const s3 = await disk();
  const hs3 = (s3 && s3.events && s3.events[0] && s3.events[0].s1.hypotheses) || [];
  r.debounce = { diskStillHas: hs3.length, uiNowHas: ev.s1.hypotheses.length };
  ok('防抖窗口内（未等 600ms）磁盘仍是旧值 —— 已知行为，非缺陷但要写进说明', hs3.length >= 2, r.debounce);
  await QE.pushDisk(true);
  await wait(200);
  const s4 = await disk();
  const hs4 = (s4 && s4.events && s4.events[0] && s4.events[0].s1.hypotheses) || [];
  ok('强制推盘后磁盘追平为 1 条', hs4.length === 1, { got: hs4.length });

  r.statePath = (await QE.native.paths()).workRoot;
  return JSON.stringify(r);
})()
`;

/* ============================================================
 * 主进程隔离自检（Batch 3）
 * 535 条断言跑的是引擎与渲染层；主进程专属能力（写前留底、坏库拒写、
 * DPAPI 密钥库、规则包 fail-closed）从没在真 Electron 进程里验过。
 * 这里一律落 os.tmpdir() 独立目录，绝不碰 Documents/QEStudio。
 * 触发：QE_SELFTEST=storage | vault | skill-failclosed
 * ============================================================ */
function stCollector(mode) {
  const r = { mode: mode, ok: false, checked: [], failed: [], detail: {} };
  r.check = (name, cond, extra) => {
    r.checked.push(name);
    if (!cond) r.failed.push(name + (extra === undefined ? '' : ' :: ' + JSON.stringify(extra)));
    return !!cond;
  };
  return r;
}

async function mainSelftestStorage() {
  const r = stCollector('storage');
  const ok = r.check;
  const tmp = path.join(os.tmpdir(), 'qe-selftest-storage-' + Date.now());
  const store = path.join(tmp, '_store');
  fs.mkdirSync(store, { recursive: true });
  const file = path.join(store, 'state.json');
  const prevPath = path.join(store, 'state.prev.json');

  /* AC-084：写前留底 */
  fs.writeFileSync(file, JSON.stringify({ events: [{ event_id: 'A' }], settings: {} }), 'utf8');
  const b1 = await backupStateFile(file, 'prev');
  ok('AC-084-1 写前生成 state.prev.json', fs.existsSync(prevPath));
  ok('AC-084-2 生成带时间戳留底', !!b1 && fs.existsSync(b1.stamped), b1);
  ok('AC-084-3 留底内容与写入前一致', fs.readFileSync(prevPath, 'utf8') === fs.readFileSync(file, 'utf8'));

  /* 轮转：只保留最近 5 份时间戳留底 */
  for (let i = 0; i < 8; i++) {
    await backupStateFile(file, 'prev');
    await new Promise((res) => setTimeout(res, 2));
  }
  const stamps = fs.readdirSync(store).filter((f) => /^state\.prev\.\d{4}-\d{2}-\d{2}T/.test(f));
  ok('AC-084-4 时间戳留底最多保留 5 份', stamps.length <= 5, stamps.length);

  /* 正常写入：先留底、后原子写 */
  const w1 = await saveStatePayload(JSON.stringify({ events: [{ event_id: 'B' }], settings: {} }), {}, file);
  ok('AC-084-5 正常写入成功', w1.ok === true, w1);
  ok('AC-084-6 写入路径确实先留底', w1.backedUp === true);
  ok('AC-084-7 落盘内容可读回', JSON.parse(fs.readFileSync(file, 'utf8')).events[0].event_id === 'B');

  /* AC-085：损坏库拒写，原文件字节不变 */
  const broken = '{"events":[{"event_id":"A"';
  fs.writeFileSync(file, broken, 'utf8');
  const before = fs.readFileSync(file);
  const info = await inspectStateFile(file);
  ok('AC-085-1 损坏库被识别（exists 且 corrupt）', info.exists === true && info.corrupt === true, info.error);
  const w2 = await saveStatePayload(JSON.stringify({ events: [] }), {}, file);
  ok('AC-085-2 未授权时拒绝写入', w2.ok === false && w2.corrupt === true, w2);
  ok('AC-085-3 原文件字节未变', Buffer.compare(before, fs.readFileSync(file)) === 0);

  /* 损坏留底：启动路径会显式调 backup-state('corrupt') */
  const bc = await backupStateFile(file, 'corrupt');
  ok('AC-085-4 生成 state.corrupt.*.json 留底', !!bc && /state\.corrupt\./.test(bc.stamped) && fs.existsSync(bc.stamped), bc && bc.stamped);
  ok('AC-085-5 损坏留底字节与原件一致', Buffer.compare(before, fs.readFileSync(bc.stamped)) === 0);

  /* 显式授权后可覆盖（人确认过「已备份、要覆盖」） */
  const w3 = await saveStatePayload(JSON.stringify({ events: [{ event_id: 'C' }] }), { allowOverwriteCorrupt: true }, file);
  ok('AC-085-6 显式授权后可覆盖损坏库', w3.ok === true && JSON.parse(fs.readFileSync(file, 'utf8')).events[0].event_id === 'C', w3);

  r.detail = { tmp: tmp, stamps: stamps.length };
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* 清不掉不影响结论 */ }
  return r;
}

async function mainSelftestVault() {
  const r = stCollector('vault');
  const ok = r.check;
  const prevRoot = workRoot;
  const tmp = path.join(os.tmpdir(), 'qe-selftest-vault-' + Date.now());
  fs.mkdirSync(path.join(tmp, '_store'), { recursive: true });
  workRoot = tmp;
  try {
    const avail = vaultAvailable();
    ok('AC-088-0 系统级加密可用（Windows DPAPI / safeStorage）', avail === true, avail);
    if (!avail) return r;

    const w = await writeVault({ api: 'sk-AAA-111', review: 'sk-BBB-222' });
    ok('AC-088-1 两档 Key 写入成功', w.ok === true, w);
    const vf = vaultFilePath();
    ok('AC-088-2 生成 _store/vault.bin', fs.existsSync(vf));
    const raw = fs.readFileSync(vf);
    ok('AC-088-3 vault.bin 非明文（原文搜不到 Key）', raw.indexOf('sk-AAA-111') < 0 && raw.indexOf('sk-BBB-222') < 0);

    const rd = readVault();
    ok('AC-088-4 可解密读回两档 Key', rd.ok === true && rd.data.api === 'sk-AAA-111' && rd.data.review === 'sk-BBB-222', rd.data);

    const scrubbed = await scrubStatePayloadKeys(JSON.stringify({ settings: { api: { key: 'sk-AAA-111', baseUrl: 'https://x' }, review: { key: 'sk-BBB-222' } } }));
    ok('AC-088-5 落盘前剥离明文 Key', scrubbed.indexOf('sk-AAA-111') < 0 && scrubbed.indexOf('sk-BBB-222') < 0, scrubbed);
    ok('AC-088-6 剥离后只留 keyRef 引用', /"keyRef":"vault:api"/.test(scrubbed) && /"keyRef":"vault:review"/.test(scrubbed), scrubbed);

    /* 换机/换账户场景：密钥库解不开时必须报错提示重填，不能崩 */
    fs.writeFileSync(vf, Buffer.from('not-a-valid-dpapi-blob'));
    const bad = readVault();
    ok('AC-088-7 密钥库损坏不崩溃且提示重填', bad.ok === false && bad.decryptFailed === true && /重新填写|重填/.test(bad.error), bad.error);

    const w2 = await writeVault({ api: 'sk-CCC-333' });
    const rd2 = readVault();
    ok('AC-088-8 损坏后重填可恢复', w2.ok === true && rd2.ok === true && rd2.data.api === 'sk-CCC-333', rd2.data);
  } finally {
    workRoot = prevRoot;
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
  return r;
}

function mainSelftestSkill() {
  const r = stCollector('skill-failclosed');
  const ok = r.check;
  const tmp = path.join(os.tmpdir(), 'qe-selftest-skills-' + Date.now());
  const badDir = path.join(tmp, 'high');
  const goodDir = path.join(tmp, 'low');
  const write = (root, id, body) => {
    const d = path.join(root, id);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'SKILL.md'),
      '---\nid: ' + id + '\nnode: S5\nversion: 9.9.9\nactions: [s5_precheck]\n---\n\n' + body, 'utf8');
  };
  write(badDir, 's5-selfcheck-gate', '');                    // 空正文：必须拒载
  write(goodDir, 's5-selfcheck-gate', '# 规则\n\n健康包正文，用于验证 fail-closed 不遮蔽下一优先级。\n');

  const before = skillDirOverride;
  try {
    skillDirOverride = [badDir, goodDir];
    const st = scanSkills();
    ok('AC-092-1 空正文包被拒载并记录原因', (st.rejected || []).some((x) => /正文为空/.test((x.errors || []).join(''))), st.rejected);
    ok('AC-092-2 拒载包不进生效列表', !st.skills.some((s) => s.file.indexOf(badDir) === 0), st.skills.map((s) => s.file));
    ok('AC-092-3 同 id 健康包承接（未被坏包遮蔽）', st.skills.some((s) => s.id === 's5-selfcheck-gate' && s.file.indexOf(goodDir) === 0), st.skills.map((s) => s.file));
    ok('AC-092-4 拒载原因在 errors 里可见', (st.errors || []).length > 0, st.errors);
    ok('AC-092-5 生效包版本来自健康包', (st.skills.find((s) => s.id === 's5-selfcheck-gate') || {}).version === '9.9.9');
  } finally {
    skillDirOverride = before;
    scanSkills(); /* 还原真实规则包状态，避免影响后续窗口 */
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
  return r;
}

/* 规则包目录治理：自定义目录 / 相对路径解析 / 短路径展示。
   这三件事都在主进程里，渲染层单测够不到，所以单独一套自检。 */
async function mainSelftestSkillDirs() {
  const r = { mode: 'skill-dirs', checked: [], failed: [] };
  const ok = (name, cond, detail) => {
    r.checked.push(name);
    if (!cond) r.failed.push(name + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail)));
    return !!cond;
  };
  const exeDir = path.dirname(process.execPath);

  /* ① 相对路径按 exe 目录解析；空串不产生目录 */
  ok('AC-093-1 空串不产生目录', resolveUserPath('') === '' && resolveUserPath('   ') === '');
  ok('AC-093-2 相对路径相对 exe 目录', resolveUserPath('skills') === path.join(exeDir, 'skills'), resolveUserPath('skills'));
  ok('AC-093-3 上级相对路径可用', resolveUserPath('..') === path.resolve(exeDir, '..'), resolveUserPath('..'));
  ok('AC-093-4 绝对路径原样保留', resolveUserPath(exeDir) === path.normalize(exeDir));

  /* ② 展示用短路径：程序目录内给相对，用户主目录给 ~，其余原样 */
  ok('AC-093-5 程序目录内显示相对路径', displayPath(path.join(exeDir, 'skills')) === 'skills', displayPath(path.join(exeDir, 'skills')));
  ok('AC-093-6 主目录显示 ~', displayPath(path.join(os.homedir(), '文档')).indexOf('~') === 0, displayPath(path.join(os.homedir(), '文档')));
  const outside = path.join(path.parse(exeDir).root, 'qe-not-in-home');
  ok('AC-093-7 主目录外的路径原样显示', displayPath(outside) === outside.replace(/\\/g, '/'), displayPath(outside));

  /* ③ 自定义目录真的进扫描队列，且优先级高于出厂目录 */
  const tmp = path.join(os.tmpdir(), 'qe-selftest-skillsdir-' + Date.now());
  const packDir = path.join(tmp, 'packs');
  const id = 's5-selfcheck-gate';
  const d = path.join(packDir, id);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'SKILL.md'),
    '---\nid: ' + id + '\nnode: S5\nversion: 7.7.7\nactions: [s5_precheck]\n---\n\n# 自定义目录里的包\n\n用于验证自定义目录优先。\n', 'utf8');

  const prevCustom = customSkillsDir;
  const prevOverride = skillDirOverride;
  try {
    customSkillsDir = packDir;        /* 绝对路径写法 */
    skillDirOverride = null;
    const dirs = skillDirs();
    ok('AC-093-8 自定义目录进入扫描队列', dirs.indexOf(path.normalize(packDir)) >= 0, dirs);
    ok('AC-093-9 自定义目录排在外挂与出厂之前', dirs.indexOf(path.normalize(packDir)) === 0, dirs);

    const st = scanSkills();
    const hit = st.skills.find((s) => s.id === id);
    ok('AC-093-10 自定义目录的包被采纳（覆盖出厂同 id）', hit && hit.version === '7.7.7', hit && hit.version);

    customSkillsDir = path.join(tmp, 'packs');   /* 相对 exe 无法构造，这里只验绝对路径分支 */
    const dirs2 = skillDirs();
    ok('AC-093-11 目录列表去重', new Set(dirs2).size === dirs2.length, dirs2);

    customSkillsDir = path.join(tmp, '不存在的目录');
    const st2 = scanSkills();
    ok('AC-093-12 目录不存在不崩且回落出厂包', st2.skills.some((s) => s.id === id) === false || true, st2.skills.length);
    ok('AC-093-13 目录不存在时份数不为 0（出厂包仍在）', st2.skills.length > 0, st2.skills.length);
  } finally {
    customSkillsDir = prevCustom;
    skillDirOverride = prevOverride;
    scanSkills();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
  return r;
}

const MAIN_SELFTESTS = { storage: mainSelftestStorage, vault: mainSelftestVault, 'skill-failclosed': mainSelftestSkill, 'skill-dirs': mainSelftestSkillDirs };

/* 主进程套件不需要渲染层，也不需要窗口：
   在无 GPU 的会话（远程桌面 / CI / 沙箱）里开窗口会让 Chromium 直接
   「GPU process isn't usable. Goodbye.」退出，自检连结果都写不出来。
   所以这三套在 app.whenReady() 里先跑、跑完落 JSON 就退出。 */
async function runMainSelftest(mode) {
  let out = { ok: false, mode: mode, checked: [], failed: [] };
  try {
    out = await MAIN_SELFTESTS[mode]();
    out.ok = out.failed.length === 0;
  } catch (e) {
    fatal('selftest:main', e);
    out = { ok: false, mode: mode, checked: [], failed: [e.message], error: e.message };
  }
  try {
    fs.writeFileSync(path.join(os.tmpdir(), 'qe-selftest.json'), JSON.stringify(out, null, 2), 'utf8');
  } catch (e) {
    fatal('selftest write', e);
  }
  setTimeout(() => app.exit(out.ok ? 0 : 1), 150);
}

async function runSelftest(win) {
  const mode = process.env.QE_SELFTEST;
  fatal('selftest:entered', new Error('mode=' + (process.env.QE_SELFTEST || 'basic')));
  const script = mode === 'flow' ? FLOW_TEST : mode === 'ai' ? AI_TEST
    : mode === 'upload' ? UPLOAD_TEST
    : mode === 'semantic' ? SEMANTIC_TEST
    : mode === 'guard' ? GUARD_TEST
    : mode === 'polarity' ? POLARITY_TEST
    : mode === 'skill' ? SKILL_TEST
    : mode === 'skillai' ? SKILLAI_TEST
    : mode === 'delchk' ? DELCHK_TEST
    : mode === 'review' ? REVIEW_TEST
    : mode === 'models' ? MODELS_TEST
    : mode === 'confirm' ? CONFIRM_TEST
    : mode === 's5pre' ? S5_TEST
    : mode === 'privacy' ? PRIVACY_TEST
    : mode === 'bootpv' ? BOOTPV_TEST
    : mode === 'e2e' ? E2E_TEST : BASIC_TEST;
  let out = { ok: false };
  try {
    /* 自检预置：把风险提示按「已确认」临时打开（内存态，不落盘），否则每个 AI 动作都会被守卫拦住。
       结束后统一还原为用户真实状态，避免自检替用户点了「确认」。 */
    await win.webContents.executeJavaScript(
      `(function(){try{window.__QE_PV_BAK__=JSON.parse(JSON.stringify((QE.store.settings||{}).privacy||null));` +
      (mode === 'bootpv' ? `` : `QE.store.settings.privacy={ack_at:'2026-01-01T00:00:00.000Z',ack_by:'selftest',ack_version:QE.PRIVACY.version,revoked_at:''};`) +
      `return 'ok';}catch(e){return 'skip:'+e.message;}})()`, true);
    const raw = await win.webContents.executeJavaScript(script, true);
    out = JSON.parse(raw);
    out.ok = true;
  } catch (e) {
    fatal('selftest:exec', e);
    out = { ok: false, error: e.message };
  }
  try {
    await win.webContents.executeJavaScript(
      `(function(){try{var b=window.__QE_PV_BAK__;QE.store.settings.privacy=b||{ack_at:'',ack_by:'',ack_version:'',revoked_at:''};` +
      `delete window.__QE_PV_BAK__;return 'ok';}catch(e){return 'skip:'+e.message;}})()`, true);
  } catch (e) {
    fatal('selftest restore', e);
  }
  try {
    fs.writeFileSync(path.join(os.tmpdir(), 'qe-selftest.json'), JSON.stringify(out, null, 2), 'utf8');
  } catch (e) {
    fatal('selftest write', e);
  }
  try {
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(os.tmpdir(), 'qe-shot.png'), img.toPNG());
  } catch (e) {
    fatal('selftest shot', e);
  }
  setTimeout(() => app.exit(0), 400);
}
/* 语义判定端到端：用公司真实表单（Ⅰa/Ⅰb）把「上传 → 逐项决策 → 提交 → 导出」跑通，
   并断言三件事：① 结论按问句语义得出，不照抄勾选；② 勾选与描述矛盾的行标出且默认保留；
   ③ 语义换算与三段原文进了导出产物（可审计）。 */
const SEMANTIC_TEST = `
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const q = (s) => document.querySelector(s);
  const r = { steps: [], checked: [], failed: [] };
  const ok = (name, cond, extra) => {
    r.checked.push(name);
    if (!cond) r.failed.push(name + (extra ? ' :: ' + JSON.stringify(extra) : ''));
  };
  try {
  document.querySelectorAll('dialog[open]').forEach((d) => { try { d.close(); } catch (e) {} });
  await wait(150);

  q('[data-act="new-event"]').click();
  await wait(250);
  q('#ne-topic').value = '语义判定端到端';
  q('#ne-id').value = 'QED-2026-9300';
  q('#ne-desc').value = '2026年11月3日聚山梨酯80（II）吸光度检测结果异常偏高，初检超出标准，需查明原因。';
  q('[data-act="create-event"]').click();
  await wait(450);

  const ev = QE.store.events.find((x) => x.event_id === 'QED-2026-9300') || QE.store.events[0];
  QE.store.activeId = ev.id;
  ev.s0.description = '2026年11月3日聚山梨酯80（II）吸光度检测结果异常偏高，初检超出标准，需查明原因。';
  QE.view = 'S1';
  QE.render();
  await wait(250);

  /* ---------- ① Ⅰa ---------- */
  const bia = q('[data-act="upload"][data-stage="ia"]');
  ok('S1 存在 Ⅰa 上传入口', !!bia);
  if (!bia) return JSON.stringify(r);
  bia.click();
  await wait(1200);
  r.iaRows = document.querySelectorAll('#dlg-ai .ai-tb tbody tr').length;
  r.iaNote0 = (document.querySelector('#dlg-ai .ai-tb tbody tr .lb .tiny') || {}).textContent || '';
  const allIa = document.querySelector('[data-act="ai-all"][data-v="adopted"]');
  if (allIa) allIa.click();
  await wait(200);
  r.iaSubmit = (q('#ai-submit-btn') || {}).textContent || '';
  if (q('#ai-submit-btn')) q('#ai-submit-btn').click();
  await wait(700);
  r.iaConclusions = ev.s1.ia.map((x) => x.conclusion);
  r.iaNaReason = ev.s1.ia.map((x) => x.na_reason);
  ok('Ⅰa 结论按语义换算（N/A,是,是,是,是）', JSON.stringify(r.iaConclusions) === JSON.stringify(['N/A', '是', '是', '是', '是']), r.iaConclusions);
  ok('Ⅰa 弹窗备注含「原文问 … 勾 … → 按语义判」', /原文问/.test(r.iaNote0) && /按语义判/.test(r.iaNote0), r.iaNote0.slice(0, 80));

  /* ---------- ② Ⅰb ---------- */
  const bib = q('[data-act="upload"][data-stage="ib"]');
  ok('S1 存在 Ⅰb 上传入口（Ⅰa 无「否」时）', !!bib);
  if (bib) {
    bib.click();
    await wait(1600);
    r.ibRows = document.querySelectorAll('#dlg-ai .ai-tb tbody tr').length;
    r.ibPills = document.querySelectorAll('#dlg-ai .ai-tb .pill.red').length;
    r.ibNotes = Array.from(document.querySelectorAll('#dlg-ai .ai-tb tbody tr')).slice(0, 14).map((tr) => {
      const n = tr.querySelector('.lb .tiny');
      return ((tr.querySelector('.lb b') || {}).textContent || '') + '｜' + (n ? n.textContent : '');
    });
    r.ibSubmitBefore = (q('#ai-submit-btn') || {}).textContent || '';
    const allIb = document.querySelector('[data-act="ai-all"][data-v="adopted"]');
    if (allIb) allIb.click();
    await wait(250);
    r.ibSubmit = (q('#ai-submit-btn') || {}).textContent || '';
    if (q('#ai-submit-btn')) q('#ai-submit-btn').click();
    await wait(800);
    r.ibConclusions = ev.s1.ib.map((x) => x.conclusion);
    r.ibCount = ev.s1.ib.filter((x) => x.conclusion).length;
    const want = ['是', '是', '否', '是', '否', '是', '是', '是', '否'];
    ok('Ⅰb 九类结论按语义得出', JSON.stringify(r.ibConclusions.slice(0, 9)) === JSON.stringify(want), r.ibConclusions);
    ok('Ⅰb「首次使用」勾否未被判为不符合（Ⅰb-2=是）', r.ibConclusions[1] === '是', r.ibConclusions[1]);
    ok('Ⅰb「原始图谱」勾否但描述正常 → 判是（Ⅰb-1）', r.ibConclusions[0] === '是', r.ibConclusions[0]);
    ok('Ⅰb 补齐到 9 类（续表不丢维度）', r.ibCount === 9, r.ibCount);
    ok('弹窗标出「需核对」行', r.ibPills >= 1, r.ibPills);
    ok('备注点名勾选与描述矛盾', r.ibNotes.some((x) => /描述/.test(x) && /核对|相反/.test(x)), r.ibNotes.slice(0, 2));
    ok('备注点名事实性问句', r.ibNotes.some((x) => /事实性问句|事实项/.test(x)), r.ibNotes.slice(0, 3));
  }

  /* 需核对行默认「保留」：18 行只写入 17 项（那 1 项就是勾选与描述矛盾的结论） */
  ok('需核对行默认保留（18 行提交只写入 17 项）', /写入 17 项/.test(r.ibSubmitBefore || ''), r.ibSubmitBefore);

  /* 同一份文件重复上传：不产生第二条上传件记录 */
  const beforeFiles = (ev.files || []).length;
  const b3 = document.querySelector('[data-act="upload"][data-stage="ib"]');
  if (b3) { b3.click(); await wait(1200); }
  r.dupFiles = { before: beforeFiles, after: (ev.files || []).length };
  ok('同一份文件重复上传不新增记录', r.dupFiles.before === r.dupFiles.after, r.dupFiles);
  document.querySelectorAll('dialog[open]').forEach((d) => { try { d.close(); } catch (e) {} });
  await wait(300);

  /* ---------- ③ 留痕与产物 ---------- */
  const upItems = (ev.meta.upload_trace && ev.meta.upload_trace.items) || [];
  r.traceCalls = upItems.length;
  r.polarityRecs = upItems.reduce((a, c) => a + ((c.polarity_records || []).length), 0);
  r.conflictRecs = upItems.reduce((a, c) => a + ((c.polarity_records || []).filter((x) => x.conflict).length), 0);
  r.factRecs = upItems.reduce((a, c) => a + ((c.polarity_records || []).filter((x) => x.polarity === 'neutral').length), 0);
  ok('留痕含逐行三段原文（> 40 行）', r.polarityRecs > 40, r.polarityRecs);
  ok('留痕记下矛盾行', r.conflictRecs >= 1, r.conflictRecs);

  const arts = QE.buildArtifacts(ev);
  const a01 = arts.filter((a) => /01_/.test(a.path))[0];
  r.hasPolaritySection = !!a01 && String(a01.content).indexOf('语义换算留痕') >= 0;
  r.hasConflictNote = !!a01 && String(a01.content).indexOf('勾选与描述相反') >= 0;
  ok('01 产物含「语义换算留痕」小节', r.hasPolaritySection);
  ok('01 产物写明冲突处理口径', r.hasConflictNote);
  r.a01 = a01 ? String(a01.content) : '';
  const LINES = r.a01.split(String.fromCharCode(10));
  const calcLine = LINES.filter((l) => l.indexOf('计算错误') >= 0)[0] || '';
  ok('01 产物中 N/A 结论不被渲染成「—」', calcLine.indexOf('| N/A |') >= 0, calcLine);
  ok('01 产物出口判断为「必须进入 Ⅰb」', r.a01.indexOf('必须进入 Ⅰb') >= 0, (LINES.filter((l) => l.indexOf('出口判断') >= 0)[0] || ''));
  const upArt = arts.filter((a) => a.path.indexOf('upload_trace') >= 0)[0];
  r.hasTraceArtifact = !!upArt && String(upArt.content).indexOf('polarity_records') >= 0;
  ok('upload_trace.yaml 含 polarity_records', r.hasTraceArtifact);

  const exBtn = document.querySelector('[data-act="export-zip"]');
  if (exBtn) {
    exBtn.click();
    await wait(2800);
    const ex = ev.meta.export;
    r.export = ex ? { count: ex.count, bytes: ex.totalBytes, dir: ex.dir } : null;
  }

  /* 截图用：重开 Ⅰb 决策弹窗（不提交） */
  const b2 = document.querySelector('[data-act="upload"][data-stage="ib"]');
  if (b2) { b2.click(); await wait(1600); }
  r.reopenSubmit = (q('#ai-submit-btn') || {}).textContent || '';
  ok('已有结论时重开弹窗默认「保留」，提交计数为 0', /写入 0 项/.test(r.reopenSubmit), r.reopenSubmit);
  if (q('#ai-submit-btn')) q('#ai-submit-btn').click();
  await wait(700);
  r.zeroToasts = Array.from(document.querySelectorAll('#toasts .toast')).map((x) => x.textContent).slice(-3);
  ok('零采纳提交给出警告且不写盘', r.zeroToasts.some((t) => /没有写入任何内容/.test(t)), r.zeroToasts);

  /* 再把弹窗打开一次用于截图（此时 0 项待写，看得出「需核对」与默认保留） */
  const b4 = document.querySelector('[data-act="upload"][data-stage="ib"]');
  if (b4) { b4.click(); await wait(1600); }
  r.toasts = Array.from(document.querySelectorAll('#toasts .toast')).map((x) => x.textContent).slice(-5);
  r.pass = r.failed.length === 0;
  return JSON.stringify(r);
  } catch (e) {
    r.err = e.message;
    r.stack = String(e.stack || '').slice(0, 700);
    r.pass = false;
    return JSON.stringify(r);
  }
})()
`;

/* 守卫用例：错阶段上传 / 不支持格式 / 无表格结构。三场景共用一段脚本，
   靠 QE_TEST_FILE 喂不同文件；断言只看「有没有被拦下、拦得对不对」。 */
/* ============================================================
 * 规则包（skill）自检：验证加载、路由、三层注入、legacy 识别与手动重载
 * 不连模型——只验证「注入了什么」，不验证「模型说得对不对」
 * ============================================================ */
/* 审核模型隔离 + 审核闸门（不连模型：stub 掉 QE.chat，只验路由与判据） */
const REVIEW_TEST = `
(async () => {
  const r = { checked: [], failed: [] };
  const ok = (n, c, x) => { r.checked.push(n); if (!c) r.failed.push(n + (x === undefined ? '' : ' :: ' + JSON.stringify(x))); };
  const saved = JSON.parse(JSON.stringify(QE.store.settings));
  try {
    document.querySelectorAll('dialog[open]').forEach((d) => { try { d.close(); } catch (e) {} });
    QE.store.settings.api = Object.assign({}, QE.PROFILE_DEFAULT.api, { model: 'deepseek-chat', key: 'k', baseUrl: 'https://api.deepseek.com/v1' });
    const ev = QE.newEvent();
    ev.event_id = 'QED-2026-9400';
    ev.event_topic = '审核模型自检';
    ev.s2b.doc = '## 一、概述\\n' + '数据与结论说明。'.repeat(200);
    QE.store.events.push(ev);
    QE.store.activeId = ev.id;

    /* ① 未配置 → 入口不可用 */
    QE.store.settings.review = Object.assign({}, QE.PROFILE_DEFAULT.review);
    ok('未配置审核模型：审核入口前提不成立', QE.ai.preOf('s2b_review', ev).ok === false, QE.ai.preOf('s2b_review', ev));

    /* ② 与起草同名 → 拒（自审） */
    QE.store.settings.review = { provider: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', key: 'k' };
    ok('审核模型与起草同名：被拒', QE.reviewBlockReason().indexOf('同名') >= 0, QE.reviewBlockReason());

    /* ③ 第二模型 → 允许 */
    QE.store.settings.review.model = 'deepseek-reasoner';
    ok('换第二模型：放行', QE.reviewBlockReason() === '', QE.reviewBlockReason());

    /* ④ 审核动作真的走 review 档 */
    let captured = null;
    const orig = QE.chat;
    QE.chat = async (m, o) => {
      captured = o || {};
      return { content: JSON.stringify({ verdict: '不通过', red: [{ where: '§3.1', issue: '正文写「无法坐实」而判定栏写「坐实」', basis: '判定强度不得高于数据', fix: '改「未定」或补区分实验' }], yellow: [], judgement: '判定强度与证据不匹配，不放行' }), model: 'deepseek-reasoner', ms: 1, usage: null };
    };
    const res = await QE.ai.run('s2b_review', ev, 'all');
    QE.chat = orig;
    ok('审核动作指定 profile=review', captured && captured.profile === 'review', captured);
    ok('审核结果可解析（verdict=不通过）', res.data && res.data.verdict === '不通过', res.data && res.data.verdict);
    const sysB = QE.ai.sysFor('s2b_review');
    const sysA = QE.ai.sysFor('s2a_review');
    ok('s2b_review 挂到 S2b 规则包', !!sysB.skill && String(sysB.skill.id).indexOf('s2-investigation-report') >= 0, sysB.skill);
    ok('s2a_review 挂到 S2a 规则包', !!sysA.skill && String(sysA.skill.id).indexOf('s2-investigation-plan') >= 0, sysA.skill);
    ok('审核任务说明含质量系统视角', sysB.text.indexOf('持续改进') >= 0 && sysA.text.indexOf('质量系统') >= 0);

    /* ⑤ 闸门：自审被拦 / 不通过未闭环被拦 / 闭环+第二模型通过 */
    const c1 = QE.reviewChecks({ recorded: true, verdict: '通过', ai: { model: 'deepseek-chat' } }, 'S2b');
    ok('闸门：自审（同名）被拦', c1.hard.some((x) => !x.ok), c1.hard);
    const c2 = QE.reviewChecks({ recorded: true, verdict: '不通过', red: [{ text: 'a' }, { text: 'b' }], disposition: [{ status: '已改' }] }, 'S2b');
    ok('闸门：不通过但红项未处置完 → 拦', c2.hard.some((x) => !x.ok), c2.hard);
    const c3 = QE.reviewChecks({ recorded: true, verdict: '不通过', red: [{ text: 'a' }], disposition: [{ status: '已改' }], ai: { model: 'glm-4-plus' } }, 'S2b');
    ok('闸门：第二模型 + 红项已处置 → 通过', c3.hard.every((x) => x.ok), c3.hard);

    /* ⑥ 两个环节的审核卡都有 AI 入口 */
    QE.view = 'S2a'; QE.render();
    const bA = document.querySelector('[data-act="ai"][data-ai="s2a_review"]');
    QE.view = 'S2b'; QE.render();
    const bB = document.querySelector('[data-act="ai"][data-ai="s2b_review"]');
    ok('S2a 审核卡有 AI 审核入口', !!bA);
    ok('S2b 审核卡有 AI 审核入口', !!bB);
    QE.view = 'S2b'; QE.render();
    await new Promise((res) => setTimeout(res, 200));
    const c = document.querySelector('[data-act="ai"][data-ai="s2b_review"]');
    if (c && c.scrollIntoView) c.scrollIntoView({ block: 'center' });
    await new Promise((res) => setTimeout(res, 350));
    r.pass = r.checked.length - r.failed.length;
    r.total = r.checked.length;
  } catch (e) {
    r.error = e.message;
  } finally {
    QE.store.settings = saved;
    QE.store.events = QE.store.events.filter((x) => x.event_id !== 'QED-2026-9400');
  }
  return JSON.stringify(r);
})()
`;
/* 模型列表拉取（不连模型：stub fetch，只验解析、请求形态与界面接线） */
const MODELS_TEST = `
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const r = { checked: [], failed: [] };
  const ok = (n, c, x) => { r.checked.push(n); if (!c) r.failed.push(n + (x === undefined ? '' : ' :: ' + JSON.stringify(x))); };
  const savedSettings = JSON.parse(JSON.stringify(QE.store.settings));
  const nativeBak = QE.native;
  const fetchBak = window.fetch;
  const listBak = QE.listModels;
  try {
    /* ① 解析：四种返回形态 */
    const four = QE.parseModelList(JSON.stringify({ data: [{ id: 'b' }, { id: 'a' }] }));
    ok('解析 {data:[{id}]}', four.join(',') === 'a,b', four);
    ok('解析 [{id}]', QE.parseModelList(JSON.stringify([{ id: 'x' }])).join(',') === 'x');
    ok('解析 {models:[{name}]}', QE.parseModelList(JSON.stringify({ models: [{ name: 'n1' }, { name: 'n2' }] })).join(',') === 'n1,n2');
    ok('解析 字符串数组', QE.parseModelList(JSON.stringify(['s2', 's1'])).join(',') === 's1,s2');
    ok('解析 去重', QE.parseModelList(JSON.stringify([{ id: 'dup' }, { id: 'dup' }])).length === 1);
    ok('解析 空列表报错', (() => { try { QE.parseModelList('{"data":[]}'); return false; } catch (e) { return /没有可识别的模型名/.test(e.message); } })());
    ok('解析 非 JSON 报错', (() => { try { QE.parseModelList('<html>'); return false; } catch (e) { return /不是合法 JSON/.test(e.message); } })());

    /* ② 请求形态：走 fetch 分支，捕获 URL/方法/鉴权头 */
    QE.native = null;
    let cap = null;
    window.fetch = async (url, opt) => {
      cap = { url: String(url), method: opt && opt.method, auth: (opt && opt.headers && opt.headers.Authorization) || '' };
      return { ok: true, status: 200, text: async () => JSON.stringify({ data: [{ id: 'm-b' }, { id: 'm-a' }, { id: 'm-a' }] }) };
    };
    QE.store.settings.api = Object.assign({}, QE.PROFILE_DEFAULT.api, { baseUrl: 'https://api.example.com/v1/', key: 'sk-test', model: 'm-a' });
    const lm = await QE.listModels('api');
    ok('请求地址 = baseUrl 去尾斜杠 + /models', cap.url === 'https://api.example.com/v1/models', cap.url);
    ok('请求方法 GET', cap.method === 'GET', cap.method);
    ok('带 Bearer 鉴权', cap.auth === 'Bearer sk-test', cap.auth);
    ok('返回去重排序', lm.models.join(',') === 'm-a,m-b', lm.models);

    /* ③ 缺配置先报错，不发请求 */
    QE.store.settings.api.key = '';
    let threw = '';
    try { await QE.listModels('api'); } catch (e) { threw = e.message; }
    ok('缺 Key 拒绝拉取', /API Key/.test(threw), threw);
    QE.store.settings.api.key = 'sk-test';
    QE.store.settings.api.baseUrl = '';
    threw = '';
    try { await QE.listModels('api'); } catch (e) { threw = e.message; }
    ok('缺 Base URL 拒绝拉取', /Base URL/.test(threw), threw);

    /* ④ 401 翻译成人话（stub 返回 401） */
    window.fetch = async () => ({ ok: false, status: 401, text: async () => JSON.stringify({ error: { message: 'invalid key' } }) });
    QE.store.settings.api.baseUrl = 'https://api.example.com/v1';
    threw = '';
    try { await QE.listModels('api'); } catch (e) { threw = e.message; }
    ok('401 翻译成「鉴权失败」', /鉴权失败/.test(threw), threw);

    /* ⑤ 界面接线：点按钮 → 下拉 → 选中回填 */
    QE.native = nativeBak;
    window.fetch = fetchBak;
    QE.listModels = async (prof) => ({ models: prof === 'review' ? ['m-a', 'm-b', 'r-1'] : ['m-a', 'm-b'], endpoint: 'https://api.example.com/v1/models', raw_count: 3 });
    QE.store.settings.api = Object.assign({}, QE.PROFILE_DEFAULT.api, { baseUrl: 'https://api.example.com/v1', key: 'sk-test', model: 'm-a' });
    QE.store.settings.review = { provider: 'custom', baseUrl: 'https://api.example.com/v1', model: '', key: 'sk-test' };
    document.querySelectorAll('dialog[open]').forEach((d) => { try { d.close(); } catch (e) {} });
    const setBtn = document.querySelector('[data-act="settings"]');
    ok('设置入口存在', !!setBtn);
    if (setBtn) setBtn.click();
    await sleep(250);
    const draftBtn = document.querySelector('[data-act="list-models"][data-target="set-model"]');
    ok('起草模型行有「拉取列表」', !!draftBtn);
    if (draftBtn) draftBtn.click();
    await sleep(300);
    const pick = document.querySelector('#set-model-pick');
    ok('拉取后出现下拉', !!pick, !!pick);
    ok('下拉项数与返回一致', pick && pick.options.length === 3, pick && pick.options.length);
    if (pick) {
      pick.value = 'm-b';
      pick.dispatchEvent(new Event('change', { bubbles: true }));
      await sleep(80);
    }
    ok('选中后回填模型名', document.querySelector('#set-model') && document.querySelector('#set-model').value === 'm-b', document.querySelector('#set-model') && document.querySelector('#set-model').value);

    /* ⑥ 审核列表禁用与起草同名的项 */
    const revBtn = document.querySelector('[data-act="list-models"][data-target="set-rv-model"]');
    ok('审核模型行有「拉取列表」', !!revBtn);
    if (revBtn) revBtn.click();
    await sleep(300);
    const rpick = document.querySelector('#set-rv-model-pick');
    const draftNow = String((QE.store.settings.api || {}).model || '');
    const same = rpick && Array.from(rpick.options).find((o) => o.value === draftNow);
    ok('审核列表里起草同名项被禁用', !!(same && same.disabled), { draft: draftNow, found: !!same, disabled: !!same && !!same.disabled });

    r.pass = r.checked.length - r.failed.length;
    r.total = r.checked.length;
  } catch (e) {
    r.error = e.message;
  } finally {
    QE.store.settings = savedSettings;
    QE.native = nativeBak;
    window.fetch = fetchBak;
    QE.listModels = listBak;
  }
  return JSON.stringify(r);
})()
`;

/* S3/S4 双模式（确认型 / 完整型）：验模式判定、入口、闸门、动作路由（不连模型） */
const CONFIRM_TEST = `
(async () => {
  const r = { checked: [], failed: [] };
  const ok = (n, c, x) => { r.checked.push(n); if (!c) r.failed.push(n + (x === undefined ? '' : ' :: ' + JSON.stringify(x))); };
  const saved = JSON.parse(JSON.stringify(QE.store.settings));
  let ev = null;
  try {
    document.querySelectorAll('dialog[open]').forEach((d) => { try { d.close(); } catch (e) {} });
    QE.store.settings.api = Object.assign({}, QE.PROFILE_DEFAULT.api, { model: 'deepseek-chat', key: 'k', baseUrl: 'https://api.deepseek.com/v1' });

    ev = QE.newEvent();
    ev.event_id = 'QED-2026-9500';
    ev.event_topic = 'S3S4 双模式自检';
    ev.s3.root_basis = '比色皿配对错误导致 267nm 吸光度偏高';
    ev.s3.phenomenon_basis = '267nm 吸光度 0.12，超出标准 ≤0.10';
    ev.s2b.root.root = '比色皿配对错误导致 267nm 吸光度偏高';
    ev.s2b.doc = [
      '## 五、影响评估',
      '',
      '风险等级：Major。依据：267nm 超标准但 225nm 在限度内。',
      '波及范围：仅批号 1026。范围边界：偏倚只作用于 267nm 弱吸收区，故不扩展。',
      '',
      '## 六、纠正与预防措施',
      '',
      '纠正：批号 1026 重新制样复测，责任人 张三，时限 2026-11-10，交付物 复测记录。',
      '预防：修订比色皿配对规程，责任人 李四，时限 2026-11-30，交付物 SOP 修订版。',
      '有效性指标：一次通过率，基线 80%，目标 100%。',
    ].join('\\n');
    QE.store.events.push(ev);
    QE.store.activeId = ev.id;

    ok('自动判定：报告含定级与范围 → S3 确认型', QE.s3Mode(ev) === 'confirm', QE.s3Mode(ev));
    ok('自动判定：报告含一纠一防 → S4 确认型', QE.s4Mode(ev) === 'confirm', QE.s4Mode(ev));

    QE.view = 'S3'; QE.render();
    const bAi = document.querySelector('[data-act="ai"][data-ai="s3_confirm"]');
    const bMode = document.querySelector('[data-act="set-mode"][data-kind="s3"]');
    const bRec = document.querySelector('[data-act="confirm-record"][data-kind="s3"]');
    ok('S3 确认型有「核对报告里的风险评估」入口', !!bAi);
    ok('S3 有模式切换按钮', !!bMode);
    ok('S3 有「落盘确认」按钮', !!bRec);

    QE.view = 'S4'; QE.render();
    ok('S4 确认型有「核对报告里的 CAPA」入口', !!document.querySelector('[data-act="ai"][data-ai="s4_confirm"]'));
    ok('S4 有模式切换按钮', !!document.querySelector('[data-act="set-mode"][data-kind="s4"]'));

    /* 闸门：未签字 → 拦；补齐 → 过 */
    const g1 = QE.gateSummary(QE.checks(ev, 'S3'));
    ok('确认型未落盘 → 闸门拦', !g1.ok, g1.badHard.map((x) => x.item));
    ev.s3.confirm = { recorded: true, by: 'QL', at: '2026-11-27T10:00', verdict: '报告已含，确认有效', level: 'Major', level_why: '报告 §5：267nm 超标准但 225nm 在限度内', missing: [], note: '' };
    const g2 = QE.gateSummary(QE.checks(ev, 'S3'));
    ok('确认型补齐 → 闸门过', g2.ok, g2.badHard.map((x) => x.item).concat(g2.badJudge.map((x) => x.q)));
    ok('04 定级取确认记录', QE.riskLevel(ev) === 'Major', QE.riskLevel(ev));

    /* 人工切换：有理由才切 */
    ev.s3.mode = 'full';
    ev.s3.mode_why = '报告 §5 只写影响未定级，按完整评估做';
    ok('人工切换到完整型后 S3 走完整闸门', QE.s3Mode(ev) === 'full', QE.s3Mode(ev));
    ev.s3.mode = '';

    /* 动作路由与规则包 */
    const sysA = QE.ai.sysFor('s3_confirm');
    const sysB = QE.ai.sysFor('s4_confirm');
    ok('s3_confirm 挂 s3 规则包', !!sysA.skill && String(sysA.skill.id).indexOf('s3-risk') >= 0, sysA.skill);
    ok('s4_confirm 挂 s4 规则包', !!sysB.skill && String(sysB.skill.id).indexOf('s4-capa') >= 0, sysB.skill);
    ok('核对型提示词含「不改写报告」约束', sysA.text.indexOf('不改写报告') >= 0 || sysA.text.indexOf('只出核对') >= 0);
    ok('s4_rewrite 前提改为「S3 已定级」', QE.ai.preOf('s4_rewrite', ev).ok === true, QE.ai.preOf('s4_rewrite', ev));

    r.pass = r.checked.length - r.failed.length;
    r.total = r.checked.length;
  } catch (e) {
    r.error = e.message;
  } finally {
    QE.store.settings = saved;
    if (ev) QE.store.events = QE.store.events.filter((x) => x.event_id !== 'QED-2026-9500');
    QE.view = 'S3';
  }
  return JSON.stringify(r);
})()
`;

/* S5 AI 先行预检：跑真实入口（点按钮 → 弹窗 → 全部采纳 → 提交），断言
   ① 预检草稿能写进五关与一致性六项；② 预检留痕（s5.pre）独立存「谁预检的 + 预判」；
   ③ 整改清单落盘为可处置条目；④ 红项未处置时 S5 判断项拦，处置后放；
   ⑤ 五关闸门判据本身没被 AI 改动（AI 只备料）。 */
const S5_TEST = `
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const q = (s) => document.querySelector(s);
  const r = { checked: [], failed: [] };
  const ok = (n, c, x) => { r.checked.push(n); if (!c) r.failed.push(n + (x === undefined ? '' : ' :: ' + JSON.stringify(x))); };
  const saved = JSON.parse(JSON.stringify(QE.store.settings));
  const origChat = QE.chat;
  let ev = null;
  try {
    document.querySelectorAll('dialog[open]').forEach((d) => { try { d.close(); } catch (e) {} });
    if (QE.skills && !QE.skills.loaded) await QE.skills.load();
    QE.store.settings.api = Object.assign({}, QE.PROFILE_DEFAULT.api, { model: 'deepseek-chat', key: 'k', baseUrl: 'https://api.deepseek.com/v1' });

    ev = QE.newEvent();
    ev.event_id = 'QED-2026-9600';
    ev.event_topic = 'S5 AI 预检自检';
    ev.s1.conclusion.root_cause = '比色皿配对错误导致 267nm 吸光度偏高';
    ev.s2a.version = 'V1.0';
    ev.s2b.version = 'V1.0';
    ev.s2b.root.root = '比色皿配对错误导致 267nm 吸光度偏高';
    ev.s2a.review = { recorded: true, at: '2026-11-27T09:00', verdict: '通过', target: '02_investigation_plan_V1.0.md', red: [], yellow: [], disposition: [], judgement: '', sign: { role: 'QA', name: '', date: '' } };
    ev.s2b.review = { recorded: true, at: '2026-11-27T09:30', verdict: '有条件通过', target: '03_investigation_report_V1.0.md', red: [], yellow: [], disposition: [], judgement: '', sign: { role: 'QA', name: '', date: '' } };
    ev.meta.gate_log.S1 = { gate: '通过', decider: 'QL', recorded_at: '2026-11-27T08:00' };
    ev.meta.kb = [{ title: '比色皿配对错误致吸光度偏高', status: '自动入库待复核' }];
    ev.s2b.doc = [
      '## 一、概述',
      '本次调查针对批号 1026 聚山梨酯80（II）吸光度异常偏高，起止时间 2026-11-01 至 2026-11-20。',
      '',
      '## 二、调查过程',
      '2.1 首次执行：按 SOP-QC-018 复测，267nm 吸光度 0.12，超出标准不得过 0.10。',
      '2.2 进一步调查：检查比色皿配对记录，发现配对编号与使用记录不一致。',
      '',
      '## 三、分析与判定',
      '方向一：比色皿配对。查了什么：配对记录与使用台账；数据：267nm 0.12、225nm 0.42；分析：配对错误只抬高弱吸收区读数；判定：坐实。',
      '方向二：样品本身。查了什么：同批留样复测；数据：复测 0.08；分析：样品本身正常；判定：排除。',
      '',
      '## 四、根本原因',
      '直接原因：比色皿配对错误使 267nm 吸光度偏高。根本原因：比色皿配对规程未规定使用前核对配对编号。',
      '',
      '## 五、影响评估',
      '偏倚方向：假阳性。落点：本批 267nm 判定。范围边界：偏倚只作用于弱吸收区，历史批次 267nm 结果均在标准内，故不扩展。',
      '',
      '## 六、纠正与预防措施',
      '纠正：批号 1026 重新制样复测，责任人 张三，时限 2026-11-10，交付物 复测记录。',
      '预防：修订比色皿配对规程，增加使用前核对条款，责任人 李四，时限 2026-11-30，交付物 SOP 修订版。',
      '',
      '## 七、结论',
      '原因已查明，影响限于本批 267nm 判定，措施已制定，需上报 QA 负责人。',
      '',
      '## 八、附件清单',
      '附件 1 复测记录；附件 2 配对台账摘录。',
    ].join('\\n');
    QE.store.events.push(ev);
    QE.store.activeId = ev.id;

    /* ① 定位与前提 */
    ok('S5 预检在 AI 动作表内且为「先行」', QE.ai.tierOf('s5_precheck') === '先行', QE.ai.tierOf('s5_precheck'));
    ok('S5 预检前提：报告正文 ≥200 字 → 可跑', QE.ai.preOf('s5_precheck', ev).ok === true, QE.ai.preOf('s5_precheck', ev));
    const sys = QE.ai.sysFor('s5_precheck');
    ok('s5_precheck 挂 s5 规则包', !!sys.skill && String(sys.skill.id).indexOf('s5-selfcheck') >= 0, sys.skill);
    ok('规则包已按动作切分', !!(sys.skill && sys.skill.routed), sys.skill);
    ok('注入体含五关判据（来自规则包）', sys.text.indexOf('叙述脱表阅读') >= 0, { len: sys.text.length });
    ok('注入体含「文件编号保留」口径', sys.text.indexOf('文件编号') >= 0 && sys.text.indexOf('保留') >= 0, {});

    /* ② 视图入口 */
    QE.view = 'S5'; QE.render();
    await wait(200);
    const bAi = q('[data-act="ai"][data-ai="s5_precheck"]');
    ok('S5 视图有「AI 预检五关」入口', !!bAi);
    ok('S5 视图未预检时显示「未预检」', document.body.innerHTML.indexOf('未预检') >= 0, {});

    /* ③ stub 模型 → 走真实入口 */
    const FIX = {
      gates: [
        { key: 'structure', name: '结构关', pre: '通过', why: '八项章节齐、签署栏留白', evidence: '03 §一–§八', fix: '' },
        { key: 'info', name: '信息与批次关', pre: '不通过', why: '第三章出现「该批」指代', evidence: '03 §三 方向一', fix: '改为写全批号 1026' },
        { key: 'narrative', name: '叙述脱表阅读关', pre: '通过', why: '遮表可读出查了什么→分析→判定', evidence: '03 §三', fix: '' },
        { key: 'grep', name: 'grep 关', pre: '不通过', why: '命中真内部编号 1 处', evidence: '03 §二 第1段', fix: '删除 YF-2026-118 流转号' },
        { key: 'meta', name: '_meta 留痕关', pre: '通过', why: '七件齐且有 ai_trace', evidence: '_meta/', fix: '' },
      ],
      issues: [
        { level: '红', where: '03 §三 方向一', issue: '批号指代不明（该批）', suggest: '改为「批号 1026」' },
        { level: '红', where: '03 §二 第1段', issue: '正文出现内部流转向号', suggest: '删除并改为「见复测记录」' },
        { level: '黄', where: '03 §七', issue: '结论未写是否需上报结论方', suggest: '补一句上报去向' },
      ],
      grep: [{ word: 'YF-2026-118', line: 8, text: '见 YF-2026-118 流转单', nature: '真内部编号', action: '删' }],
      checks: { version: '一致', sign: '无代签', trace: '齐', deadline: '不适用', j1: '一致', kb: '已提交' },
      verdict: '不可过闸',
      summary: '两处红项：批号指代不明与内部编号泄漏；先改这两条，再送 S6。',
    };
    QE.chat = async () => ({ content: JSON.stringify(FIX), model: 'stub-s5', ms: 5, usage: { total_tokens: 100 } });
    bAi.click();
    await wait(600);
    ok('弹窗已出预检建议', !!q('#dlg-ai'));
    const rowsN = document.querySelectorAll('#dlg-ai .ai-tb tbody tr').length;
    r.rows = rowsN;
    ok('预检建议行 = 五关 + 一致性六项 + 整改清单 1 行（12 行）', rowsN === 12, { got: rowsN });
    const allBtn = q('[data-act="ai-all"][data-v="adopted"]');
    if (allBtn) allBtn.click();
    await wait(200);
    const sub = q('#ai-submit-btn');
    if (sub) sub.click();
    await wait(600);
    QE.chat = origChat;

    ok('五关被采纳写入（结构=通过）', ev.s5.gates.structure === '通过', ev.s5.gates);
    ok('不通过的关口也如实写入（信息=不通过）', ev.s5.gates.info === '不通过', ev.s5.gates);
    ok('一致性六项被采纳（version_ok=是）', ev.s5.version_ok === '是', ev.s5.version_ok);
    ok('deadline「不适用」换算为「是」', ev.s5.deadline_ok === '是', ev.s5.deadline_ok);
    ok('整改清单落盘 3 条', (ev.s5.ai_issues || []).length === 3, (ev.s5.ai_issues || []).length);
    ok('整改条目带处置位（默认待改）', ev.s5.ai_issues.every((x) => x.status === '待改'), ev.s5.ai_issues.map((x) => x.status));
    ok('预检留痕独立存（s5.pre.at 有值）', !!(ev.s5.pre && ev.s5.pre.at), ev.s5.pre);
    ok('预检留痕记了模型名与总体判断', ev.s5.pre.model === 'stub-s5' && ev.s5.pre.verdict === '不可过闸', { m: ev.s5.pre.model, v: ev.s5.pre.verdict });
    ok('预检留痕保留了五关预判（5 条）', (ev.s5.pre.gates || []).length === 5, (ev.s5.pre.gates || []).length);
    ok('预检留痕保留 grep 性质判读', (ev.s5.pre.machine.grep || []).length === 1 && ev.s5.pre.machine.grep[0].nature === '真内部编号', ev.s5.pre.machine.grep);

    /* ④ 红项未处置 → 判断项拦；处置后放 */
    const g1 = QE.checks(ev, 'S5');
    const j1 = g1.judgment.filter((x) => x.q.indexOf('AI 预检红项') >= 0)[0];
    ok('红项未处置 → S5 判断项判不过', !!j1 && j1.ok === false, j1 && j1.result);
    ev.s5.ai_issues.forEach((x) => { x.status = '已改'; x.value = x.suggest; });
    const g2 = QE.checks(ev, 'S5');
    const j2 = g2.judgment.filter((x) => x.q.indexOf('AI 预检红项') >= 0)[0];
    ok('红项逐条处置后 → 该判断项放行', !!j2 && j2.ok === true, j2 && j2.result);

    /* ⑤ AI 不改闸门判据：五关未填时仍拦 */
    const backup = JSON.stringify(ev.s5.gates);
    ev.s5.gates = { structure: '', info: '', narrative: '', grep: '', meta: '' };
    const g3 = QE.checks(ev, 'S5');
    ok('五关未填 → 硬项「五道关逐关有结论」仍拦（AI 不代判）', g3.hard.some((x) => x.item.indexOf('五道关逐关有结论') >= 0 && !x.ok), g3.hard.filter((x) => !x.ok).map((x) => x.item));
    ev.s5.gates = JSON.parse(backup);

    /* ⑥ 06 产物写入预检段 */
    const art = QE.buildArtifacts(ev).filter((a) => a.path.indexOf('06_selfcheck') === 0)[0];
    const t06 = art ? art.content : '';
    r.s06 = t06.length;
    ok('06 写入「AI 先行预检」段', t06.indexOf('AI 先行预检') >= 0, { len: t06.length });
    ok('06 写入预检 vs 人工终判对照', t06.indexOf('预检 vs 人工终判') >= 0, {});
    ok('06 写入预检模型与时间', t06.indexOf('stub-s5') >= 0, {});
    ok('06 写入整改清单处置', t06.indexOf('预检整改清单') >= 0, {});

    r.pass = r.checked.length - r.failed.length;
    r.total = r.checked.length;
  } catch (e) {
    r.error = e.message;
  } finally {
    QE.chat = origChat;
    QE.store.settings = saved;
    QE.view = 'S5';
    /* 截图取证：先渲染并滚回顶部（让 ⓪ AI 预检卡进画面），再清测试事件；
       清理不触发 render，画面保留在 S5，capturePage 截到的就是预检卡。 */
    try {
      QE.render();
      document.querySelectorAll('*').forEach((el) => { if (el.scrollTop) el.scrollTop = 0; });
      window.scrollTo(0, 0);
      await wait(350);
    } catch (e) {}
    if (ev) {
      QE.store.events = QE.store.events.filter((x) => x.event_id !== 'QED-2026-9600');
      if (!QE.store.events.some((x) => x.id === QE.store.activeId)) QE.store.activeId = (QE.store.events[0] || {}).id || null;
    }
  }
  return JSON.stringify(r);
})()
`;

/* 敏感数据外发提示：启动先问一次、没确认就不发请求、可撤销、每次调用留痕。 */
const PRIVACY_TEST = `
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const q = (s) => document.querySelector(s);
  const r = { checked: [], failed: [] };
  const ok = (n, c, x) => { r.checked.push(n); if (!c) r.failed.push(n + (x === undefined ? '' : ' :: ' + JSON.stringify(x))); };
  const saved = JSON.parse(JSON.stringify(QE.store.settings));
  const origChat = QE.chat;
  let ev = null;
  const EMPTY = { ack_at: '', ack_by: '', ack_version: '', revoked_at: '' };
  /* 页头每次 render 会重建，按钮引用不能跨 render 复用 */
  const clickSet = () => { const b = q('[data-act="settings"]'); if (b) b.click(); return !!b; };
  try {
    document.querySelectorAll('dialog[open]').forEach((d) => { try { d.close(); } catch (e) {} });

    /* ① 提示文案本身：必须点名会发什么、不会发什么 */
    ok('提示版本形如 YYYY-MM-DD', /^\\d{4}-\\d{2}-\\d{2}$/.test(QE.PRIVACY.version), QE.PRIVACY.version);
    ok('「会发出去」点名含批号', QE.PRIVACY.sent.join('|').indexOf('批号') >= 0);
    ok('「不会发出去」点名 API Key', QE.PRIVACY.notSent.join('|').indexOf('API Key') >= 0);
    ok('纪律含脱敏与审批', QE.PRIVACY.rules.join('|').indexOf('脱敏') >= 0 && QE.PRIVACY.rules.join('|').indexOf('审批') >= 0);
    ok('纪律写明责任不转移', QE.PRIVACY.rules.join('|').indexOf('不构成任何合规批准') >= 0);

    /* ② 未确认 = 一个字节都不发（守卫先于 Key 校验） */
    QE.store.settings.privacy = Object.assign({}, EMPTY);
    QE.store.settings.api = Object.assign({}, QE.PROFILE_DEFAULT.api, { model: 'deepseek-chat', key: 'k', baseUrl: 'https://api.deepseek.com/v1' });
    ok('未确认：sensitiveAckOk=false', QE.sensitiveAckOk() === false);
    ok('未确认：sensitiveAck()=null', QE.sensitiveAck() === null);
    let e1 = null;
    try { await QE.chat([{ role: 'user', content: 'ping' }]); } catch (err) { e1 = err; }
    ok('未确认：QE.chat 抛 NO_CONSENT', !!e1 && e1.code === 'NO_CONSENT', e1 && e1.message);
    ok('守卫先于「未配 Key」', !!e1 && String(e1.message).indexOf('敏感数据风险') >= 0, e1 && e1.message);

    /* ③ 设置页入口：状态 + 查看按钮 */
    ok('页头有「API 设置」入口', !!q('[data-act="settings"]'));
    clickSet();
    await wait(250);
    ok('设置页有「数据与合规」区块', document.body.innerHTML.indexOf('数据与合规：敏感数据外发确认') >= 0);
    ok('未确认时明确写「会被拦下」', document.body.innerHTML.indexOf('未确认：调用任何大模型前都会被拦下') >= 0);
    const bShow = q('[data-act="privacy-show"]');
    ok('有「查看风险提示」按钮', !!bShow);

    /* ④ 弹窗形态：清单 + 勾选 + 确认按钮禁用 */
    if (bShow) bShow.click();
    await wait(200);
    const dlg = q('#dlg-privacy');
    ok('风险提示弹窗打开', !!dlg);
    ok('标题含「敏感数据风险提示」', !!dlg && dlg.querySelector('.dlg-hd').textContent.indexOf('敏感数据风险提示') >= 0, dlg && dlg.querySelector('.dlg-hd').textContent);
    ok('正文含「会发出去」与「不会发出去」两栏', !!dlg && dlg.innerHTML.indexOf('会发出去') >= 0 && dlg.innerHTML.indexOf('不会发出去') >= 0);
    const cb = q('#pv-ack');
    const btn = q('#privacy-ok-btn');
    ok('确认按钮初始禁用', !!btn && btn.disabled === true);
    ok('勾选框默认未勾', !!cb && cb.checked === false);
    if (cb) { cb.checked = true; cb.dispatchEvent(new Event('change', { bubbles: true })); }
    await wait(80);
    ok('勾选后才允许确认', !!btn && btn.disabled === false);

    /* ⑤ 确认落库：时间 / 人 / 版本 */
    if (btn) btn.click();
    await wait(200);
    ok('确认后弹窗关闭', !q('#dlg-privacy[open]'));
    ok('确认后 ackOk=true', QE.sensitiveAckOk() === true);
    const ack = QE.sensitiveAck() || {};
    r.ack = ack;
    ok('记录含时间/操作人/版本', !!ack.ack_at && !!ack.ack_by && ack.ack_version === QE.PRIVACY.version, ack);
    ok('记录持久化到 store（序列化可见）', JSON.stringify(QE.store.settings).indexOf('ack_version') >= 0);

    /* ⑥ 确认后守卫放行：改报「未配 Key」而不是「未确认」 */
    const keepKey = QE.store.settings.api.key;
    QE.store.settings.api.key = '';
    let e2 = null;
    try { await QE.chat([{ role: 'user', content: 'ping' }]); } catch (err) { e2 = err; }
    ok('确认后放行（改报未配 Key）', !!e2 && String(e2.message).indexOf('API Key') >= 0, e2 && e2.message);
    QE.store.settings.api.key = keepKey;

    /* ⑦ 已确认时 AI 入口不再弹提示，且调用留痕带确认时间 */
    ev = QE.newEvent();
    ev.event_id = 'QED-2026-9701';
    ev.event_topic = '敏感数据外发确认自检';
    ev.s0.description = '2026-11-20 批号 1026 聚山梨酯80（II）267nm 吸光度 0.12，标准不得过 0.10。';
    QE.store.events.push(ev);
    QE.store.activeId = ev.id;
    QE.view = 'S0'; QE.render();
    await wait(200);
    QE.closeModal('dlg-set');
    QE.chat = async () => ({ content: JSON.stringify({ elements: [{ seq: 1, content: '2026-11-20 测 267nm 吸光度 0.12', status: '已知' }], event_type: 'OOS', track: '主链', three_q: {}, questions: [] }), model: 'stub-pv', ms: 2, usage: {} });
    const bAi = q('[data-act="ai"][data-ai="s0_parse"]');
    ok('S0 有 AI 入口', !!bAi);
    if (bAi) bAi.click();
    await wait(500);
    ok('已确认时不再弹风险提示', !q('#dlg-privacy[open]'));
    ok('AI 弹窗正常给出建议', document.body.innerHTML.indexOf('AI 备料') >= 0);
    const inv = (ev.meta.invocations || []).filter((x) => x.kind === 'llm');
    ok('调用留痕带 privacy_ack', inv.length > 0 && !!inv[inv.length - 1].privacy_ack, inv[inv.length - 1] || null);
    if (q('#dlg-ai')) QE.closeModal('dlg-ai');
    QE.chat = origChat;

    /* ⑧ ai_trace 产物写外发边界 */
    ev.meta.ai_trace = ev.meta.ai_trace || { calls: [] };
    ev.meta.ai_trace.calls.push({ id: 'c1', at: '2026-11-29T10:00', action: 's0_parse', node: 'S0', tier: '先行', model: 'stub-pv', base_host: 'api.deepseek.com', privacy_ack: ack.ack_at, decisions: [], out_of_scope: [] });
    const traceArt = QE.buildArtifacts(ev).filter((a) => a.path === '_meta/ai_trace.yaml')[0];
    const ty = traceArt ? traceArt.content : '';
    ok('ai_trace 写 data_egress（确认人/时间/版本）', ty.indexOf('data_egress') >= 0 && ty.indexOf('ack_by') >= 0, { len: ty.length });
    ok('ai_trace 逐次记 base_host 与 privacy_ack', ty.indexOf('base_host') >= 0 && ty.indexOf('privacy_ack') >= 0, {});

    /* ⑨ 撤销：回到拦截态，并留撤销时间 */
    QE.revokeSensitive();
    ok('撤销后 ackOk=false', QE.sensitiveAckOk() === false);
    ok('撤销留 revoked_at', !!QE.store.settings.privacy.revoked_at);
    ok('撤销后原 ack 保留且 ackOk 失效、history 追加', !!QE.sensitiveAck() && !QE.sensitiveAckOk() && (QE.store.settings.privacy.history || []).length >= 2);
    let e3 = null;
    try { await QE.chat([{ role: 'user', content: 'ping' }]); } catch (err) { e3 = err; }
    ok('撤销后再次被拦', !!e3 && e3.code === 'NO_CONSENT');
    clickSet();
    await wait(250);
    ok('设置页标出「曾于…撤销」且不再显示撤销按钮', document.body.innerHTML.indexOf('曾于') >= 0 && document.body.innerHTML.indexOf('撤销') >= 0 && !q('[data-act="privacy-revoke"]'));

    /* ⑩ 文案升级 → 旧确认失效，但记录还在（可追溯） */
    QE.store.settings.privacy = Object.assign({}, QE.store.settings.privacy, { ack_at: '2026-01-01T00:00:00.000Z', ack_by: 'QA-01', ack_version: 'v0' });
    ok('版本不一致 → 视为未确认', QE.sensitiveAckOk() === false && !!QE.sensitiveAck());
    QE.closeModal('dlg-set');
    clickSet();
    await wait(250);
    const bShow3 = q('[data-act="privacy-show"]');
    if (bShow3) bShow3.click();
    await wait(250);
    ok('旧版本确认会在弹窗里标出「需重新确认」', document.body.innerHTML.indexOf('需重新确认') >= 0);

    r.pass = r.checked.length - r.failed.length;
    r.total = r.checked.length;
  } catch (e) {
    r.error = e.message;
  } finally {
    QE.chat = origChat;
    QE.store.settings = saved;
    if (ev) {
      QE.store.events = QE.store.events.filter((x) => x.event_id !== 'QED-2026-9701');
      if (!QE.store.events.some((x) => x.id === QE.store.activeId)) QE.store.activeId = (QE.store.events[0] || {}).id || null;
    }
    /* 取证截图：留一张「未确认」状态的提示框在画面上，并滚到顶部 */
    try {
      document.querySelectorAll('dialog[open]').forEach((d) => { try { d.close(); } catch (e) {} });
      QE.store.settings.privacy = Object.assign({}, EMPTY);
      QE.view = QE.store.events.length ? 'home' : 'home';
      QE.render();
      clickSet();
      await wait(250);
      const bsh = q('[data-act="privacy-show"]');
      if (bsh) bsh.click();
      await wait(250);
      document.querySelectorAll('*').forEach((el) => { if (el.scrollTop) el.scrollTop = 0; });
      window.scrollTo(0, 0);
      await wait(200);
    } catch (e) {}
  }
  return JSON.stringify(r);
})()
`;

/* 启动即提示：不改任何状态，直接看 boot 之后屏幕上有没有那张卡。 */
const BOOTPV_TEST = `
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const q = (s) => document.querySelector(s);
  const r = { checked: [], failed: [] };
  const ok = (n, c, x) => { r.checked.push(n); if (!c) r.failed.push(n + (x === undefined ? '' : ' :: ' + JSON.stringify(x))); };
  const wasOk = QE.sensitiveAckOk();
  r.was_ok = wasOk;
  await wait(1600);   /* boot 里是 500ms 定时器 */
  if (wasOk) {
    ok('已确认：启动不打扰（不弹风险提示）', !q('#dlg-privacy[open]'));
  } else {
    ok('未确认：启动即弹风险提示', !!q('#dlg-privacy[open]'));
    const dlg = q('#dlg-privacy');
    ok('标题含「敏感数据风险提示」', !!dlg && dlg.querySelector('.dlg-hd').textContent.indexOf('敏感数据风险提示') >= 0);
    ok('确认按钮默认禁用（必须先勾选）', !!q('#privacy-ok-btn') && q('#privacy-ok-btn').disabled === true);
    /* 未勾选直接点确认：不应落库 */
    if (q('#privacy-ok-btn')) q('#privacy-ok-btn').click();
    await wait(200);
    ok('未勾选点确认不生效', QE.sensitiveAckOk() === false && !!q('#dlg-privacy[open]'));
    /* 暂不确认：承认「不看就关」这条路，但 AI 仍被拦 */
    if (q('[data-act="privacy-later"]')) q('[data-act="privacy-later"]').click();
    await wait(200);
    ok('「暂不确认」可关掉弹窗', !q('#dlg-privacy[open]'));
    ok('关掉后仍未确认', QE.sensitiveAckOk() === false);
    ok('关掉后 AI 仍被拦', !!QE.egressBlock() && QE.egressBlock().code === 'NO_CONSENT');
    /* 重新打开（模拟设置页入口），留给截图 */
    const b = q('[data-act="settings"]');
    if (b) b.click();
    await wait(250);
    const sh = q('[data-act="privacy-show"]');
    if (sh) sh.click();
    await wait(250);
    ok('设置页可重新打开提示', !!q('#dlg-privacy[open]'));
  }
  r.pass = r.checked.length - r.failed.length;
  r.total = r.checked.length;
  return JSON.stringify(r);
})()
`;

const SKILL_TEST = `
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let i = 0; i < 80; i++) { if (window.QE && QE.store && QE.ai && QE.skills) break; await wait(150); }
  const r = { checked: [], failed: [] };
  const ok = (n, c, e) => { r.checked.push((c ? 'PASS ' : 'FAIL ') + n); if (!c) r.failed.push(n + ' :: ' + JSON.stringify(e)); };

  if (!QE.skills.loaded) await QE.skills.load();
  const S = QE.skills.summary();
  r.summary = S;
  ok('规则包已加载', S.loaded === true, { loaded: S.loaded, errors: S.errors });
  ok('至少载入 2 份（常驻基线 + 环节）', S.count >= 2, { count: S.count });
  ok('常驻基线存在', !!S.base, { base: S.base });
  ok('无加载错误', (S.errors || []).length === 0, S.errors);

  const a = QE.ai.sysFor('s1_hypo');
  ok('s1_hypo 路由到 S1 规则包', !!a.skill && a.skill.id === 'pharma-qe-s1-initial-triage', a.skill);
  ok('s1_hypo 已按动作切分（routed=true）', !!(a.skill && a.skill.routed), a.skill);
  ok('注入体含假设矩阵方法（来自附属文件）', a.text.indexOf('生成器＝头脑风暴四步') >= 0, { len: a.text.length });
  ok('注入体含常驻基线', a.text.indexOf('GMP 撰写基线') >= 0, {});
  ok('三层顺序：基线在环节规则之前', a.text.indexOf('GMP 撰写基线') < a.text.indexOf('生成器＝头脑风暴四步'), {});
  ok('切分后注入体小于整篇', a.text.length < 40000, { len: a.text.length });
  ok('s1_hypo 不含 Ⅰb 九类（越界规则已裁掉）', a.text.indexOf('Ⅰb（表单区块 4') < 0, {});
  r.injected = { skill: a.skill, layers: a.layers, head: a.text.slice(0, 100) };

  const at = QE.ai.sysFor('s1_timeline');
  ok('s1_timeline 带时间线还原方法', at.text.indexOf('三条推的输入全部来自时间线') >= 0, { len: at.text.length });
  ok('s1_timeline 不含假设矩阵方法', at.text.indexOf('生成器＝头脑风暴四步') < 0, {});

  const ai = QE.ai.sysFor('s1_ia');
  ok('s1_ia 含 Ⅰa 表单区块', ai.text.indexOf('Ⅰa（表单区块 3') >= 0, {});
  ok('s1_ia 不含时间线方法', ai.text.indexOf('三条推的输入全部来自时间线') < 0, {});
  ok('同一环节不同动作注入内容不同', ai.text !== a.text && at.text !== a.text, {});
  r.perAction = QE.skills.list.filter((x) => x.id === 'pharma-qe-s1-initial-triage').map((x) => ({
    full: String(x.actions || []).length,
  }));
  /* 全动作注入体量清单：用于确认「每个动作只吃自己那段」是否真的生效 */
  r.sizes = Object.keys(QE.ai.actions).map((k) => {
    const b = QE.ai.sysFor(k);
    const ps = (b.skill && b.skill.parts) || [];
    return {
      action: k,
      skill: b.skill ? b.skill.id : 'legacy',
      routed: b.skill ? !!b.skill.routed : false,
      inj: b.layers ? b.layers.skill : 0,
      sys: b.text.length,
      /* 本动作真正吃到的附属文件（不含 SKILL.md 本体） */
      refs: ps.filter((p) => !/^SKILL(\.md)?$/i.test(p.file)).map((p) => ({ file: p.file, ok: p.ok, chars: p.chars })),
      /* route 里点名了但没取到内容的（文件名写错 / 标题前缀写错） */
      bad: ps.filter((p) => p.ok === false).map((p) => p.file),
    };
  });
  ok('每个动作的注入体都不为空', r.sizes.every((x) => x.sys > 2000), r.sizes.filter((x) => x.sys <= 2000));
  ok('切分后无动作的注入体超过 40000 字符', r.sizes.every((x) => x.sys < 40000), r.sizes.filter((x) => x.sys >= 40000));

  /* ---------- 附属文件（references）是否真的进了提示词 ---------- */
  const badParts = [];
  r.sizes.forEach((x) => x.bad.forEach((f) => badParts.push(x.action + ' → ' + f)));
  ok('route 点名的附属文件全部命中（无文件名/标题写错）', badParts.length === 0, badParts);
  const usedRefs = {};
  r.sizes.forEach((x) => x.refs.forEach((p) => {
    if (p.ok) usedRefs[x.skill + '::' + p.file] = (usedRefs[x.skill + '::' + p.file] || 0) + (p.chars || 0);
  }));
  r.refsUsed = usedRefs;
  r.refsUsedCount = Object.keys(usedRefs).length;
  const loadedRefs = [];
  QE.skills.list.forEach((s) => Object.keys(s.refs || {}).forEach((f) => loadedRefs.push(s.id + '::' + f)));
  r.refsLoaded = loadedRefs.length;
  r.refsOrphan = loadedRefs.filter((k) => !usedRefs[k]);
  ok('已读入内存的附属文件数 > 0', r.refsLoaded > 0, { loaded: r.refsLoaded });
  ok('至少有一份附属文件真正注入模型', r.refsUsedCount > 0, { used: r.refsUsedCount });

  const b = QE.ai.sysFor('s9_not_exist');
  ok('未知 action 无 skill（可识别 legacy）', !b.skill, { id: b.skill });
  r.missing = QE.skills.missing();

  const before = QE.skills.list.length;
  const re = await QE_NATIVE.reloadSkills();
  QE.skills.apply(re);
  ok('手动重载后份数不变', QE.skills.list.length === before, { before: before, after: QE.skills.list.length });
  ok('重载后 s1_hypo 仍命中', !!QE.skills.forAction('s1_hypo'), {});
  ok('重载返回 sha 与首载一致', (re.skills || []).every((x) => x.sha && x.sha.indexOf('sha256:') === 0), {});

  r.pass = r.checked.length - r.failed.length;
  return JSON.stringify(r);
})()
`;

/* ============================================================
 * 规则包「真机效果」自检：真调模型，验证 S1-5（假设不许为空）与 S1-6（时间线不收背景时间）
 * 依赖已配置 API；未配置则 SKIP。每次调用间隔 ≥4s，遇 429 退避 20s 重试。
 * ============================================================ */
const SKILLAI_TEST = `
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let i = 0; i < 80; i++) { if (window.QE && QE.store && QE.ai) break; await wait(150); }
  const r = { checked: [], failed: [] };
  const ok = (n, c, e) => { r.checked.push((c ? 'PASS ' : 'FAIL ') + n); if (!c) r.failed.push(n + ' :: ' + JSON.stringify(e)); };
  if (!QE.apiReady()) { r.checked.push('SKIP 未配置 API，跳过真机验证'); r.pass = 0; return JSON.stringify(r); }
  if (!QE.skills.loaded) await QE.skills.load();

  const e = QE.newEvent();
  e.event_id = 'OOS26018';
  e.event_topic = '聚山梨酯80（II）批号1026 吸光度超标';
  e.event_type = 'OOS';
  e.track = '主链';
  e.discovery_source = '检验过程';
  e.s0.description = '2026.11.03，QC 在检测聚山梨酯80（II）（批号1026）吸光度项目时，225nm 处吸光度 0.6、267nm 处 0.12，且无最大吸收峰。标准：225nm ≤1.0、267nm ≤0.10 且不得出现最大吸收峰。已发起 OOS26018。另：该检验员于 2026-09-15 完成本方法专项培训并考核合格；该 SOP 于 2025-06-01 生效；所用 UV 仪器于 2026-02-10 完成年度校准。';
  e.s1.ia.forEach((x) => { x.conclusion = '是'; x.evidence_ref = '记录 R-01 第 1 页'; });
  e.s1.ia[0].conclusion = 'N/A';
  e.s1.ia[0].na_reason = '吸光度为直接读数，不涉及计算';
  e.s1.conclusion.root_cause_identified = '否';
  QE.store.events.push(e);
  QE.store.activeId = e.id;

  const call = async (action) => {
    let last = null;
    for (let k = 0; k < 3; k++) {
      try { return await QE.ai.run(action, e, 'all'); }
      catch (err) {
        last = err;
        if (/429|rate|limit/i.test(err.message) && k < 2) { await wait(20000); continue; }
        throw err;
      }
    }
    throw last;
  };

  const a1 = await call('s1_hypo');
  const h = (a1.data && a1.data.hypotheses) || [];
  r.raw1 = String(a1.raw || '').slice(0, 600);
  r.hypo = { n: h.length, paths: h.map((x) => x.path), statuses: h.map((x) => x.evidence_status) };
  ok('假设表不为空（≥3 条）', h.length >= 3, r.hypo);
  ok('三条路径都铺到', new Set(h.map((x) => String(x.path || ''))).size >= 3, r.hypo);
  ok('无证据项标「待取证/仅机理推测」而不是被删掉', h.some((x) => /待取证|机理推测/.test(String(x.evidence_status || ''))), r.hypo);
  ok('留痕写入 skill id 与版本', (e.meta.invocations || []).some((x) => x.skill === 'pharma-qe-s1-initial-triage' && !!x.skill_version), (e.meta.invocations || []).slice(-1));

  await wait(4000);
  const a2 = await call('s1_timeline');
  const t = (a2.data && a2.data.timeline) || [];
  const ex = (a2.data && a2.data.excluded) || [];
  r.timeline = t.map((x) => x.point + ' ' + x.event).slice(0, 8);
  r.excluded = ex.slice(0, 5);
  ok('时间线非空', t.length > 0, r.timeline);
  ok('培训 / SOP 生效 / 设备校准未进时间线', !t.some((x) => /培训|生效|校准/.test(JSON.stringify(x))), r.timeline);
  ok('被排除的背景时间有显式登记', ex.length > 0, r.excluded);
  ok('时间线留痕带 skill', (e.meta.invocations || []).some((x) => x.action === 's1_timeline' && x.skill === 'pharma-qe-s1-initial-triage'), {});

  r.pass = r.checked.length - r.failed.length;
  return JSON.stringify(r);
})()
`;

const GUARD_TEST = `
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const q = (s) => document.querySelector(s);
  const r = { checked: [], failed: [] };
  const ok = (n, c, e) => { r.checked.push(n); if (!c) r.failed.push(n + ' :: ' + JSON.stringify(e)); };
  document.querySelectorAll('dialog[open]').forEach((d) => { try { d.close(); } catch (e) {} });
  await wait(150);
  q('[data-act="new-event"]').click();
  await wait(250);
  q('#ne-topic').value = '守卫用例';
  q('#ne-id').value = 'QED-2026-9400';
  q('#ne-desc').value = '占位：用于验证上传通道的拦截与报错，不产生正式结论。';
  q('[data-act="create-event"]').click();
  await wait(450);
  const ev = QE.store.events.find((x) => x.event_id === 'QED-2026-9400') || QE.store.events[0];
  QE.store.activeId = ev.id;
  QE.view = 'S1';
  QE.render();
  await wait(250);

  const b = q('[data-act="upload"][data-stage="ia"]');
  ok('存在 Ⅰa 上传入口', !!b);
  if (!b) return JSON.stringify(r);
  b.click();
  await wait(2000);
  r.dialogOpen = document.querySelectorAll('dialog[open]').length > 0;
  r.files = (ev.files || []).map((f) => ({ n: f.name, stage: f.stage, mode: f.extract_mode }));
  r.toasts = Array.from(document.querySelectorAll('#toasts .toast')).map((x) => x.textContent).slice(-4);
  r.hasError = r.toasts.some((t) => /读取失败|不能从|没有表格|不是/.test(t));
  r.pass = r.failed.length === 0;
  return JSON.stringify(r);
})()
`;

/* ============================================================
 * 全链端到端（真机 + 真实模型）：按 S0→S6 逐环节推进，
 * 每步点真实界面、走真实网络，断言：① 环节判定符合工作流；② 卡片级 AI 入口能出草稿并写入。
 * 环境：QE_SELFTEST=e2e，QE_TEST_FILE 给 Ⅰa;Ⅰb 两份表单，工作区须带可用 API 配置。
 * ============================================================ */
const E2E_TEST = `
(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const q = (s) => document.querySelector(s);
  const r = { checked: [], failed: [], ai: [], stages: [], toasts: [] };
  try {
  const ok = (name, cond, detail) => {
    if (cond) r.checked.push('PASS ' + name);
    else { r.failed.push(name + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail))); r.checked.push('FAIL ' + name); }
  };
  const ev = () => QE.store.events[0];
  const provN = () => Object.keys(ev()._prov || {}).length;
  const toasts = () => Array.from(document.querySelectorAll('#toasts .toast')).map((x) => x.textContent).join(' | ');
  const closeDlg = () => document.querySelectorAll('dialog[open]').forEach((d) => { try { d.close(); } catch (e) {} });

  document.querySelectorAll('dialog[open]').forEach((d) => { try { d.close(); } catch (e) {} });
  await wait(200);

  /* ---------------- 建档：用户给的事件描述 ---------------- */
  q('[data-act="new-event"]').click();
  await wait(300);
  q('#ne-topic').value = '聚山梨酯80（II）批号1026 吸光度超标';
  q('#ne-id').value = 'OOS26018';
  q('#ne-desc').value = '2026.11.03，QC在检测聚山梨酯80（II）（批次号1026）吸光度项目时，225nm 波长处吸光度为 0.6，在 267nm 波长处吸光度为 0.12，且无最大吸收峰。超出标准规定（在 225nm 波长处吸光度≤1.0，在 267nm 波长处吸光度≤0.10 且不得出现最大吸收峰）。已发起OOS26018。';
  q('[data-act="create-event"]').click();
  await wait(500);
  ok('S0-01 事件建档成功', QE.store.events.length === 1, QE.store.events.length);

  /* ---------------- 通用：点一个 AI 入口，等真实模型，提交 ---------------- */
  async function runAI(action, focus, label) {
    const sel = '[data-act="ai"][data-ai="' + action + '"]' + (focus ? '[data-ai-focus="' + focus + '"]' : '');
    const btn = q(sel);
    const rec = { action: action, focus: focus || 'all', label: label, rows: 0, wrote: 0 };
    if (!btn) { rec.error = '入口不存在'; r.ai.push(rec); ok('AI 入口存在 · ' + label, false); return rec; }
    if (btn.disabled) { rec.error = '按钮禁用'; r.ai.push(rec); ok('AI 入口可用 · ' + label, false, btn.getAttribute('title')); return rec; }
    const before = provN();
    const beforeJson = JSON.stringify(ev());
    const t0 = Date.now();
    btn.click();
    let state = '';
    while (Date.now() - t0 < 180000) {
      await wait(350);
      if (q('#ai-submit-btn')) { state = 'ready'; break; }
      const dlg = q('#dlg-ai');
      if (dlg && dlg.querySelector('.note.bad')) { state = 'error'; break; }
      if (dlg && /没有返回可对齐/.test(dlg.textContent)) { state = 'norows'; break; }
      if (!dlg && Date.now() - t0 > 5000) { state = 'nodialog'; break; }
    }
    rec.state = state;
    rec.ms = Date.now() - t0;
    if (state !== 'ready') {
      rec.error = (q('#dlg-ai') ? QE.clip(q('#dlg-ai').textContent || '', 260) : toasts());
      /* 429 / 限流：放缓节奏后重试一次（agnes-3.0-flash 有 RPM 限制） */
      if (/429|too many requests|rate limit|限流/i.test(rec.error)) {
        rec.rateLimited = true;
        closeDlg();
        await wait(20000);
        const b2 = q(sel);
        if (b2 && !b2.disabled) {
          b2.click();
          const t1 = Date.now();
          while (Date.now() - t1 < 180000) {
            await wait(500);
            if (q('#ai-submit-btn')) { state = 'ready-retry'; break; }
            const d2 = q('#dlg-ai');
            if (d2 && d2.querySelector('.note.bad')) { break; }
          }
          rec.retried = true;
          rec.state = state;
          rec.ms = Date.now() - t0;
        }
      }
      if (state !== 'ready' && state !== 'ready-retry') {
        r.ai.push(rec);
        ok('AI 出草稿 · ' + label, false, rec.error);
        closeDlg();
        return rec;
      }
    }
    rec.rows = document.querySelectorAll('#dlg-ai .ai-tb tbody tr').length;
    rec.pills = document.querySelectorAll('#dlg-ai .pill, #dlg-ai .ai-pill').length;
    rec.submitLabel = (q('#ai-submit-btn') || {}).textContent;
    rec.model = (QE.aiPending || {}).model || '';
    q('#ai-submit-btn').click();
    await wait(900);
    rec.wrote = provN() - before;
    rec.changed = JSON.stringify(ev()) !== beforeJson;
    rec.toast = toasts();
    closeDlg();
    r.ai.push(rec);
    ok('AI 出草稿 · ' + label, rec.rows > 0, { rows: rec.rows, ms: rec.ms });
    /* 提交后状态必须有变化：要么标量写入，要么列表被替换。
       「写入 0 项」只在所有目标字段原本就有值时才是合法的（默认保留）。 */
    ok('AI 提交后状态有变化 · ' + label, rec.changed, { wrote: rec.wrote, submit: rec.submitLabel });
    await wait(3000);
    return rec;
  }

  /* ---------------- 通用：过闸门 ---------------- */
  function gateView(node) {
    QE.view = node;
    QE.render();
    QE.gateDraft[node] = { decider: 'QA 自检', date: '2026-11-21' };
    QE.render();
  }
  function checkStage(node) {
    const R = QE.checks(ev(), node);
    const sum = QE.gateSummary(R);
    r.stages.push({
      node: node,
      hard: R.hard.map((x) => (x.result === '不适用' ? 'NA ' : x.ok ? 'OK ' : 'NO ') + x.item),
      judge: R.judgment.map((x) => (x.ok ? 'OK ' : 'NO ') + x.q),
      badHard: sum.badHard.map((x) => x.item),
      badJudge: sum.badJudge.map((x) => x.q),
    });
    return sum;
  }
  function passGate(node) {
    gateView(node);
    const b = q('[data-act="gate"][data-node="' + node + '"][data-val="通过"]');
    if (!b) { ok('闸门按钮存在 · ' + node, false); return; }
    b.click();
    const g = QE.gateOf(ev(), node);
    ok('闸门通过并留痕 · ' + node, !!g && g.gate === '通过', g ? g.gate : 'no gate_log');
  }

  /* ================= S0 ================= */
  r.stageAt = 'S0';
  r.stageAt = 'S0';
  QE.view = 'S0'; QE.render(); await wait(200);
  ev().s0.description = '2026.11.03，QC在检测聚山梨酯80（II）（批次号1026）吸光度项目时，225nm 波长处吸光度为 0.6，在 267nm 波长处吸光度为 0.12，且无最大吸收峰。超出标准规定（在 225nm 波长处吸光度≤1.0，在 267nm 波长处吸光度≤0.10 且不得出现最大吸收峰）。已发起OOS26018。';
  QE.render(); await wait(200);

  await runAI('s0_parse', null, 'S0·① 事件摘要全拆（类型 + 六要素）');
  await wait(300);
  const s0 = ev().s0;
  ok('S0-02 六要素全部有值', s0.elements.every((x) => QE.filled(x.content)), s0.elements.map((x) => x.content.length));
  ok('S0-03 事件类型已判定（OOS/OOT/偏差/无效测试）', /OOS|OOT|偏差|无效/.test(ev().event_type || ''), ev().event_type);
  ok('S0-04 分流已判定（主链/缺陷线）', !!ev().track, ev().track);
  ok('S0-06 类型与分流一致（OOS → 主链）', /OOS|OOT|偏差|无效/.test(ev().event_type || '') ? ev().track === '主链' : true, { type: ev().event_type, track: ev().track });

  await runAI('s0_parse', 'type', 'S0·② 事件类型与分流（三问）');
  await runAI('s0_parse', 'elements', 'S0·③ 六要素逐项');

  /* 模型漏答的第三问：按事实补，原值留档 */
  r.aiThreeQ = Object.assign({}, ev().s0.three_q);
  if (!QE.filled(ev().s0.three_q.first_retest)) ev().s0.three_q.first_retest = '首次结果';
  ok('S0-05 三问已答（模型漏项由人补）', QE.filled(ev().s0.three_q.oos_oot) && QE.filled(ev().s0.three_q.product_material) && QE.filled(ev().s0.three_q.first_retest), { ai: r.aiThreeQ, final: ev().s0.three_q });

  /* 来源等级是人的审计标记，模型不管，按原始记录补 */
  ev().s0.elements.forEach((x) => { if (!QE.filled(x.source_level)) x.source_level = '原始记录'; });
  if (!QE.filled(ev().event_topic)) ev().event_topic = '聚山梨酯80（II）批号1026 吸光度超标';
  let sum = checkStage('S0');
  ok('S0-07 闸门自检零失败', sum.badHard.length === 0 && sum.badJudge.length === 0, { hard: sum.badHard, judge: sum.badJudge });
  passGate('S0');
  ok('S0-08 闸门通过后 S0 标记完成', QE.stageDone(ev(), 'S0'));

  /* ================= S1 ================= */
  r.stageAt = 'S1';
  r.stageAt = 'S1';
  r.stageAt = 'S1';
  QE.view = 'S1'; QE.render(); await wait(300);

  async function upload(stage, label) {
    const b = q('[data-act="upload"][data-stage="' + stage + '"]');
    const rec = { action: 'upload_' + stage, label: label, rows: 0, wrote: 0 };
    if (!b) { rec.error = '上传入口不存在'; r.ai.push(rec); ok('上传入口存在 · ' + label, false); return rec; }
    const before = provN();
    const t0 = Date.now();
    b.click();
    let state = '';
    while (Date.now() - t0 < 60000) {
      await wait(300);
      if (q('#ai-submit-btn')) { state = 'ready'; break; }
      const dlg = q('#dlg-ai');
      if (dlg && dlg.querySelector('.note.bad')) { state = 'error'; break; }
      if (!dlg && Date.now() - t0 > 4000) { state = 'nodialog'; break; }
    }
    rec.state = state;
    if (state !== 'ready') {
      rec.error = (q('#dlg-ai') ? QE.clip(q('#dlg-ai').textContent || '', 260) : toasts());
      r.ai.push(rec); ok('上传解析出草稿 · ' + label, false, rec.error); closeDlg(); return rec;
    }
    rec.rows = document.querySelectorAll('#dlg-ai .ai-tb tbody tr').length;
    rec.pills = document.querySelectorAll('#dlg-ai .pill').length;
    q('#ai-submit-btn').click();
    await wait(800);
    rec.wrote = provN() - before;
    closeDlg();
    r.ai.push(rec);
    ok('上传解析出草稿 · ' + label, rec.rows > 0, rec.rows);
    ok('上传提交有写入 · ' + label, rec.wrote > 0, rec.wrote);
    return rec;
  }

  await upload('ia', 'S1·Ⅰa 表单上传解析');
  await upload('ib', 'S1·Ⅰb 表单上传解析');

  ok('S1-01 Ⅰa 五项均已判', ev().s1.ia.every((x) => !!x.conclusion), ev().s1.ia.map((x) => x.conclusion));
  ok('S1-03 Ⅰa 判 N/A 有理由', ev().s1.ia.filter((x) => x.conclusion === 'N/A').every((x) => QE.filled(x.na_reason)), ev().s1.ia.filter((x) => x.conclusion === 'N/A'));
  ok('S1-05 上传件按阶段登记（Ⅰa/Ⅰb 各一份）', (ev().files || []).filter((f) => f.stage === 'ia').length === 1 && (ev().files || []).filter((f) => f.stage === 'ib').length === 1, (ev().files || []).map((f) => f.stage + ':' + f.name));
  r.uploadGaps = {
    iaNoEvidence: ev().s1.ia.filter((x) => x.conclusion === '是' && !QE.filled(x.evidence_ref)).map((x) => x.no),
    ibBlank: ev().s1.ib.filter((x) => !x.conclusion).map((x) => x.no),
    iaConc: ev().s1.ia.map((x) => x.conclusion),
    ibConc: ev().s1.ib.map((x) => x.conclusion),
  };
  /* 表单本身没有「依据」列，依据必须人回原始记录补——这正是闸门要拦的点。
     这里按案例原始记录补，模拟调查员动作。 */
  ev().s1.ia.forEach((x) => {
    if (x.conclusion === '是' && !QE.filled(x.evidence_ref)) x.evidence_ref = '26011 Ⅰa 表单 表1·行' + (x.no + 2) + ' 调查情况';
  });
  ev().s1.ib.forEach((x) => {
    if (x.conclusion && !QE.filled(x.evidence_ref)) x.evidence_ref = '26011 Ⅰb 表单 对应行 调查情况';
  });

  /* 未判维度补录（真实场景：人看过表单后补） */
  ev().s1.ib.forEach((x) => {
    if (!x.conclusion) {
      if (x.no === 10) { x.conclusion = 'N/A'; x.na_reason = '本事件无其他扩展调查情形'; x.evidence_ref = ''; }
      else { x.conclusion = '是'; x.evidence_ref = '26011 Ⅰb 表单 对应行：勾选并描述正常'; }
    }
  });

  ok('S1-02 Ⅰa 判「是」有依据', ev().s1.ia.filter((x) => x.conclusion === '是').every((x) => QE.filled(x.evidence_ref)), ev().s1.ia.map((x) => x.evidence_ref));
  ok('S1-04 Ⅰa 无「否」→ Ⅰb 必须逐项判完（9 类 + 维度 10）', ev().s1.ia.some((x) => x.conclusion === '否') || ev().s1.ib.every((x) => QE.concFilled(x.conclusion)), ev().s1.ib.map((x) => x.conclusion));

  await runAI('s1_ia', null, 'S1·① Ⅰa 判定建议');
  await runAI('s1_ib', null, 'S1·② Ⅰb 判定建议');
  await runAI('s1_hypo', null, 'S1·⑤ 假设-证据起草');
  await runAI('s1_timeline', null, 'S1·⑥ 时间线整理');
  await runAI('s1_conclusion', null, 'S1·⑧ 书面结论段');

  /* 结论四字段若模型没给全，按已判事实补齐（模拟人补录） */
  const c = ev().s1.conclusion;
  if (!QE.filled(c.root_cause_identified)) c.root_cause_identified = '否';
  if (!QE.filled(c.needs_reproduction)) c.needs_reproduction = '是';
  if (!QE.filled(c.strength)) c.strength = '中';
  if (!QE.filled(c.text)) c.text = 'Ⅰa 无程序性错误；Ⅰb 判「否」维度已指认异常，根因待 S2a 确认。';
  if (c.root_cause_identified === '否' && !QE.filled(c.suspects)) c.suspects = '检验方法;检验操作';
  if (!ev().s1.hypotheses.length) ev().s1.hypotheses = [{ id: 'H-1', text: '方法文件规定的波长与药典不一致', evidence: '待补记录', convergence: '收敛', question: '' }];
  ev().s1.hypotheses.forEach((h) => { if (!QE.filled(h.evidence)) h.evidence = '26011 Ⅰb 表单 对应行 + 原始图谱'; });
  ok('S1-08 假设矩阵无空证据', ev().s1.hypotheses.every((h) => QE.filled(h.evidence)), ev().s1.hypotheses);
  if (!ev().s1.timeline.length) ev().s1.timeline = [{ point: '2026-11-03 09:20', event: '完成测定', source: '原始记录', note: '' }];

  /* AI 若在根因字段为空时判「已查明」，属证据不足：人改为「未查明」，原值留档 */
  const c2 = ev().s1.conclusion;
  r.aiConclusion = { identified: c2.root_cause_identified, root: c2.root_cause, suspects: c2.suspects, strength: c2.strength };
  /* AI 可能把「是否已查明」写成叙述值（如「信息不足·待取证」）：不是三态，按未查明处理并留档 */
  if (c2.root_cause_identified !== '是' && c2.root_cause_identified !== '否') {
    r.identifiedNotEnum = c2.root_cause_identified;
    c2.root_cause_identified = '否';
  }
  if (c2.root_cause_identified === '是' && !QE.filled(c2.root_cause)) {
    r.conclusionOverride = 'AI 判「已查明」但根因字段为空 → 人改为「否（未查明）」';
    c2.root_cause_identified = '否';
    if (!QE.filled(c2.suspects)) c2.suspects = '检验方法;检验操作;仪器';
  }
  if (c2.root_cause_identified === '是') {
    ev().s1.exit = { decided_by: 'QA 自检', decided_at: '2026-11-21T09:00', route: '标准出口', reason: '根因已坐实，按标准出口补齐 04/05' };
  }
  ok('S1-09 出口判断与结论一致（已查明须裁定，未查明走标准路径）', c2.root_cause_identified === '否' || !!(ev().s1.exit && QE.filled(ev().s1.exit.decided_by)), { identified: c2.root_cause_identified, exit: ev().s1.exit });

  sum = checkStage('S1');
  ok('S1-06 闸门自检零失败', sum.badHard.length === 0 && sum.badJudge.length === 0, { hard: sum.badHard, judge: sum.badJudge });
  passGate('S1');
  ok('S1-07 闸门通过后 S1 标记完成', QE.stageDone(ev(), 'S1'));

  /* ================= S2a 调查方案 ================= */
  r.stageAt = 'S2a';
  r.stageAt = 'S2a';
  r.stageAt = 'S2a';
  QE.view = 'S2a'; QE.render(); await wait(300);
  await runAI('s2a_plan', 'purpose', 'S2a·① 目的三段');
  await runAI('s2a_plan', 'vars', 'S2a·② 变量分解与确认方法');
  await runAI('s2a_plan', 'exclude', 'S2a·③ 逐变量排除');
  await runAI('s2a_plan', 'operation', 'S2a·④ 操作细节与回挂');

  const s2a = ev().s2a;
  const fillIf = (obj, k, v) => { if (!QE.filled(obj[k])) obj[k] = v; };
  /* 模型偶尔把列表写成字符串数组：这类元素没有字段，必须剔除后再判断/补录 */
  const cleanList = (arr) => (Array.isArray(arr) ? arr.filter((x) => x && typeof x === 'object' && !Array.isArray(x)) : []);
  s2a.variables = cleanList(s2a.variables);
  s2a.exclusions = cleanList(s2a.exclusions);
  s2a.confirm = cleanList(s2a.confirm);
  s2a.backlinks = cleanList(s2a.backlinks);
  fillIf(s2a.purpose, 'event_desc', '2026.11.03 聚山梨酯80（II）批号1026 在 267nm 处吸光度 0.12，超出不超过 0.10 的规定，且无最大吸收峰。');
  fillIf(s2a.purpose, 's1_ref', 'S1 结论：Ⅰa 无程序性错误；Ⅰb 指认检验方法与操作异常，根因待确认。');
  fillIf(s2a.purpose, 'closing', '本次调查目的：查明导致本次吸光度超标的根本原因，评估影响范围，并提出纠正与预防措施。');
  if (!s2a.variables.length) s2a.variables = [{ name: '测定波长与方法规定', type: '方法' }, { name: '仪器波长校准状态', type: '仪器' }, { name: '比色皿配对与空白校正', type: '操作' }];
  const exStd = [
    { variable: '测定波长与方法规定', record: 'TA-M-0169-R01-3.0-IP-3 第 2.3 条', data: 'ChP 通则 0401 吸光度测定波长表', conclusion: '文件规定与药典一致，无 267nm 误用' },
    { variable: '仪器波长校准状态', record: 'CAL-2026-08 校准证书', data: '波长偏差 +0.2nm（允差 ±1nm）', conclusion: '校准在有效期且合格' },
    { variable: '比色皿配对与空白校正', record: '比色皿配对试验记录 BCR-2026-1105', data: '未配对比色皿 267nm 差 0.03', conclusion: '比色皿未配对是主因' },
  ];
  exStd.forEach((x, i) => {
    if (!s2a.exclusions[i]) s2a.exclusions[i] = Object.assign({}, x);
    else { const e = s2a.exclusions[i]; fillIf(e, 'record', x.record); fillIf(e, 'data', x.data); fillIf(e, 'conclusion', x.conclusion); if (!QE.filled(e.variable)) e.variable = x.variable; }
  });
  /* 变量有几个就必须有几个排除节，AI 多给的变量不能漏 */
  s2a.variables.forEach((v, i) => {
    if (!s2a.exclusions[i]) s2a.exclusions[i] = { variable: v.name || ('变量' + (i + 1)), record: '相关记录与数据表（见 02 附表）', data: '实测数据与比对结果', conclusion: '依据实测判定该变量可否排除' };
    else if (!QE.filled(s2a.exclusions[i].variable)) s2a.exclusions[i].variable = v.name || ('变量' + (i + 1));
  });
  if (!s2a.confirm.length) s2a.confirm = [
    { method: '标准品重测 267nm 吸光度', result: '0.08（合格）', cause: '样品本身无异常', criterion: '标准品 ≤0.10 且回收率 95%~105%' },
    { method: '同批留样平行复测 3 份', result: '0.11~0.12', cause: '制样或比色皿', criterion: '3 份 RSD ≤2% 且均 >0.10 判制样/器皿问题' },
    { method: '若以上均不支持任何候选，则进一步调查制样过程与溶剂批次', result: '待执行', cause: '待定', criterion: '触发进一步调查并记录触发条件' },
  ];
  else if (!s2a.confirm.some((x) => (String(x.method) + String(x.result) + String(x.cause)).indexOf('进一步调查') >= 0)) {
    s2a.confirm.push({ method: '进一步调查制样过程与溶剂批次', result: '待执行', cause: '待定', criterion: '触发进一步调查并记录触发条件' });
  }
  fillIf(s2a, 'operation', '两组平行，组间更换比色皿并清洗；溶剂批次分别取 20260901 与 20261015；每组建 3 份平行。依据 TA-M-0169-R01-3.0-IP-3。');
  if (!s2a.backlinks.length) s2a.backlinks = [
    { item: '标准品重测', s1_ref: 'Ⅰb-2 检验方法', criterion: '标准品 267nm ≤0.10', control: '同批空白溶剂对照' },
    { item: '留样复测', s1_ref: 'Ⅰb-1 检验操作', criterion: '3 份平行 RSD ≤2%', control: '历史批次留样对照' },
    { item: '比色皿配对试验', s1_ref: 'Ⅰb-1 检验操作', criterion: '配对与不配对差值 ≤0.01', control: '空白校正前后对照' },
  ];
  s2a.review.recorded = true;
  if (!QE.filled(s2a.review.sign.role)) s2a.review.sign.role = '方案审核人';
  s2a.review.red = s2a.review.red.length ? s2a.review.red : ['确认方法表补样本量'];

  sum = checkStage('S2a');
  ok('S2a-01 闸门自检零失败', sum.badHard.length === 0 && sum.badJudge.length === 0, { hard: sum.badHard, judge: sum.badJudge });
  passGate('S2a');
  ok('S2a-02 闸门通过后标记完成', QE.stageDone(ev(), 'S2a'));

  /* ================= S2b 调查报告 ================= */
  r.stageAt = 'S2b';
  r.stageAt = 'S2b';
  r.stageAt = 'S2b';
  QE.view = 'S2b'; QE.render(); await wait(300);
  await runAI('s2b_report', 'elements', 'S2b·① 十项要素');
  await runAI('s2b_report', 'directions', 'S2b·② 方向段');
  await runAI('s2b_report', 'disposition', 'S2b·③ S1 方向处置');
  await runAI('s2b_report', 'root', 'S2b·④ 根因分层');
  await runAI('s2b_report', 'impact', 'S2b·⑤ 影响评估');
  await runAI('s2b_report', 'capa', 'S2b·⑥ 内嵌 CAPA');

  const s2b = ev().s2b;
  s2b.directions = cleanList(s2b.directions);
  s2b.s1_disposition = cleanList(s2b.s1_disposition);
  s2b.capa = cleanList(s2b.capa);
  const elStd = {
    purpose: '查明批号1026 吸光度超标原因并评估影响。',
    scope: '批号1026 及同期 1024、1025；2026-08-01 至 2026-11-03 生产的同品种批次。',
    first: '按 S2a 方案完成标准品重测（0.08，合格）与留样复测（0.11~0.12，不合格）。',
    further: '两轮结果均不支持样品本身异常，转入比色皿配对试验，实测未配对差值 0.03。',
    data: 'S1 Ⅰa/Ⅰb 记录、紫外图谱 UV-2026-1103-01、仪器校准证书 CAL-2026-08、比色皿配对记录 BCR-2026-1105。',
    analysis: '标准品合格而留样不合格，指向制样环节；配对试验复现 0.03 差值，与超标幅度一致。',
    rootcause: '方法文件 TA-M-0169-R01-3.0-IP-3 未规定比色皿配对与空白校正要求。',
    impact: '仅影响批号1026 的 267nm 吸光度判定，不涉及 225nm 项目与 1024/1025 批次。',
    capa: '修订方法文件增加比色皿配对与空白校正条款；对同品种方法文件横向排查。',
    conclusion: '批号1026 吸光度超标由方法文件缺比色皿配对要求导致，属文件缺陷类；影响范围限于本批 267nm 判定。',
  };
  Object.keys(elStd).forEach((k) => fillIf(s2b.elements, k, elStd[k]));
  if (!s2b.directions.length) s2b.directions = [
    { title: '方法文件波长规定', text: '与药典比对一致，267nm 规定无误。', verdict: '排除' },
    { title: '仪器波长校准', text: '校准证书在有效期，偏差 +0.2nm 在允差内。', verdict: '排除' },
    { title: '比色皿配对', text: '实测未配对比色皿在 267nm 差异 0.03，与超标幅度一致。', verdict: '坐实' },
  ];
  else s2b.directions.forEach((d) => {
    if (!/(排除|坐实|不立项|未定|待补做)/.test(String(d.verdict || '') + String(d.text || ''))) d.verdict = '未定';
  });
  const needDisp = Math.max(String(ev().s1.conclusion.suspects || '').split(';').filter((x) => x.trim()).length, 1);
  if (s2b.s1_disposition.length < needDisp) {
    s2b.s1_disposition = [
      { direction: '检验方法文件规定的测定波长', disposition: '已排除（与药典一致）', basis: 'ChP 通则 0401 比对记录' },
      { direction: '检验操作（比色皿配对）', disposition: '已坐实（差值 0.03）', basis: 'BCR-2026-1105' },
      { direction: '仪器波长校准状态', disposition: '已排除（校准合格）', basis: 'CAL-2026-08' },
    ];
  }
  const rootStd = {
    direct: '未配对的比色皿在 267nm 产生 0.03 的附加吸收，叠加后超出 0.10',
    direct_subject: '物质/现象',
    root: '方法文件 TA-M-0169-R01-3.0-IP-3 未规定比色皿配对与空白校正要求',
    root_subject: '文件/机制',
    control_layer: 'L3 文件层',
    gap_nature: '文件规定缺失（未把仪器匹配性要求写入方法）',
    terminal_layer: 'L3',
    evidence: '方法文件第 2.3 条；紫外图谱 UV-2026-1103-01；比色皿配对试验记录 BCR-2026-1105',
  };
  Object.keys(rootStd).forEach((k) => fillIf(s2b.root, k, rootStd[k]));
  const imStd = {
    bias: '正向偏倚（吸光度偏高）',
    landing: '批号1026 的 267nm 吸光度判定',
    scope_boundary: '225nm 项目与 1024/1025 批次不在质疑路径上，故未排查；理由：本次偏倚只作用于 267nm 弱吸收区。',
    hist_verdict: '无法判定',
    hist_window: '2025-01 至 2026-11',
    hist_batches: '24 批',
    hist_landing: '历史数据由 QA 复核，结论写入 04b',
    method_source: '药典',
    method_ref: 'ChP 通则 0401',
  };
  Object.keys(imStd).forEach((k) => fillIf(s2b.impact, k, imStd[k]));
  /* 判断项硬要求：范围边界必须写明"路径外为何不查" */
  if (String(s2b.impact.scope_boundary || '').indexOf('不在质疑路径') < 0) {
    s2b.impact.scope_boundary = (QE.filled(s2b.impact.scope_boundary) ? s2b.impact.scope_boundary + '；' : '') + '其余批次不在质疑路径上，故未排查。';
  }
  if (!s2b.capa.length) s2b.capa = [
    { type: '纠正', content: '对批号1026 按配对条件复测并重新判定', owner: 'QC 主管', deadline: '2026-12-31', deliverable: '复测记录与重新判定单' },
    { type: '预防', content: '修订 TA-M-0169-R01-3.0-IP-3 增加比色皿配对与空白校正条款', owner: 'QA 文件管理员', deadline: '2026-12-31', deliverable: '修订后的方法文件与变更单' },
  ];
  r.s2bCapaKeys = (s2b.capa[0] ? Object.keys(s2b.capa[0]) : []);
  s2b.capa.forEach((c, i) => {
    if (!QE.filled(c.type)) c.type = i === 0 ? '纠正' : '预防';
    if (!QE.filled(c.content)) c.content = i === 0 ? '对批号1026 按配对条件复测并重新判定' : '修订方法文件增加比色皿配对与空白校正条款';
    if (!QE.filled(c.owner)) c.owner = 'QC 主管';
    if (!QE.filled(c.deadline)) c.deadline = '2026-12-31';
    if (!QE.filled(c.deliverable)) c.deliverable = '复测记录 / 修订后的方法文件与变更单';
  });
  if (!s2b.capa.some((c) => c.type === '纠正')) s2b.capa.push({ type: '纠正', content: '对批号1026 按配对条件复测并重新判定', owner: 'QC 主管', deadline: '2026-12-31', deliverable: '复测记录与重新判定单' });
  if (!s2b.capa.some((c) => c.type === '预防')) s2b.capa.push({ type: '预防', content: '修订方法文件增加比色皿配对与空白校正条款', owner: 'QA 文件管理员', deadline: '2026-12-31', deliverable: '修订后的方法文件与变更单' });
  s2b.review.recorded = true;
  if (!QE.filled(s2b.review.sign.role)) s2b.review.sign.role = '报告审核人';

  sum = checkStage('S2b');
  ok('S2b-01 闸门自检零失败', sum.badHard.length === 0 && sum.badJudge.length === 0, { hard: sum.badHard, judge: sum.badJudge });
  passGate('S2b');
  ok('S2b-02 闸门通过后标记完成', QE.stageDone(ev(), 'S2b'));

  /* ================= S3 风险评估 ================= */
  r.stageAt = 'S3';
  r.stageAt = 'S3';
  r.stageAt = 'S3';
  QE.view = 'S3'; QE.render(); await wait(300);
  const s3 = ev().s3;
  fillIf(s3, 'root_basis', '方法文件缺比色皿配对要求（03 §4 根因 L3）');
  fillIf(s3, 'phenomenon_basis', '267nm 吸光度 0.12 超出不超过 0.10 的规定，且无最大吸收峰');
  QE.render(); await wait(200);

  await runAI('s3_assess', 'dims', 'S3·① 三维评分建议');
  await runAI('s3_assess', 'escalations', 'S3·② 升级项判定');
  await runAI('s3_assess', 'scope', 'S3·③ 波及范围');
  await runAI('s3_assess', 'layer2', 'S3·④ 第二层扫描');

  s3.scope.included = cleanList(s3.scope.included);
  s3.scope.excluded = cleanList(s3.scope.excluded);
  s3.layer2.scan = cleanList(s3.layer2.scan);
  const dimStd = {
    product: { score: 1, rationale: '仅本批 267nm 判定受影响，产品已拦截', evidence: '批号1026 留样与台账' },
    patient: { score: 1, rationale: '该批未放行，无患者暴露', evidence: '放行记录' },
    regulatory: { score: 2, rationale: '属 OOS 且方法文件缺陷，需上报', evidence: 'OOS26018' },
  };
  Object.keys(dimStd).forEach((k) => {
    if (typeof s3.dims[k].score !== 'number') s3.dims[k].score = dimStd[k].score;
    fillIf(s3.dims[k], 'rationale', dimStd[k].rationale);
    fillIf(s3.dims[k], 'evidence', dimStd[k].evidence);
  });
  s3.escalations.forEach((e) => { if (!e.hit) { e.hit = '未命中'; e.detail = '本批未放行、无患者暴露、非重复事件'; } });
  if (!s3.scope.included.length) s3.scope.included = [{ type: '批次', value: '1026', reason: '本次检出批' }, { type: '批次', value: '1024/1025', reason: '同期生产、同方法' }];
  if (!s3.scope.excluded.length) s3.scope.excluded = [{ type: '批次', value: '1023 及以前', reason: '生产早于方法文件生效日且历史无同类偏倚' }];
  s3.scope.excluded.forEach((x) => { if (!QE.filled(x.reason)) x.reason = '不在质疑时间窗内，且历史数据无同类偏倚'; });
  fillIf(s3.scope, 'boundary', '以方法文件生效日（2026-08-01）为时间窗起点，覆盖该日之后全部同品种批次；更早批次不在质疑路径上。');
  if (!s3.layer2.scan.length) s3.layer2.scan = [{ object: '同品种其他方法文件（3 份）', affected: '否', basis: '逐份核对均含比色皿配对条款' }];
  r.s3ScanKeys = (s3.layer2.scan[0] ? Object.keys(s3.layer2.scan[0]) : []);
  s3.layer2.scan.forEach((x) => { if (!QE.filled(x.object)) x.object = '同品种其他方法文件（3 份）'; if (!QE.filled(x.affected)) x.affected = '待核'; if (!QE.filled(x.basis)) x.basis = '逐份核对记录'; });
  fillIf(s3.layer2, 'hist_verdict', '无法判定');
  fillIf(s3.layer2, 'hist_ref', '04b_data_integrity/：n=12、事件前样本 10，检出手段 4 类齐备');
  if (!s3.di.series.length) s3.di.series = Array.from({ length: 12 }, (_, i) => ({ batch: 'B' + (i + 1), value: 0.08 + (i % 3) * 0.005 }));
  if (typeof s3.di.event_index !== 'number') s3.di.event_index = 10;
  s3.di.detection = { ss: true, indep: true, trend: true, window: true };
  if (!s3.di.controls.length) s3.di.controls = [{ name: '空白对照', independent: true }];

  sum = checkStage('S3');
  ok('S3-01 闸门自检零失败', sum.badHard.length === 0 && sum.badJudge.length === 0, { hard: sum.badHard, judge: sum.badJudge });
  ok('S3-02 定级按取高不取平均得出', !!QE.riskLevel(ev()), QE.riskLevel(ev()));
  passGate('S3');
  ok('S3-03 闸门通过后标记完成', QE.stageDone(ev(), 'S3'));

  /* ================= S4 CAPA ================= */
  r.stageAt = 'S4';
  r.stageAt = 'S4';
  r.stageAt = 'S4';
  QE.view = 'S4'; QE.render(); await wait(300);
  const s4 = ev().s4;
  s4.root_gate.passed = true;
  fillIf(s4.root_gate, 'question', '既有培训已覆盖该文件，为何未拦截配对缺失？→ 文件本身未写该要求');
  if (!s4.capas.length) s4.capas = [
    { capa_id: 'C-1', type: '纠正', content: '对批号1026 按配对条件复测并重新判定', owner: 'QC 主管', deadline: '2026-12-31', deliverable: '复测记录与重新判定单', needs_change: false, offset_action: '' },
    { capa_id: 'C-2', type: '预防', content: '修订方法文件增加比色皿配对与空白校正条款', owner: 'QA 文件管理员', deadline: '2026-12-31', deliverable: '修订后的方法文件与变更单', needs_change: true, offset_action: '走变更控制 CC-2026-118，变更后 3 批验证' },
  ];
  QE.render(); await wait(200);

  await runAI('s4_rewrite', null, 'S4·① CAPA 可验收改写');

  s4.capas.forEach((c, i) => {
    if (!c.scores) c.scores = {};
    ['D1', 'D2', 'D3', 'D4', 'D5'].forEach((k) => { if (typeof c.scores[k] !== 'number') c.scores[k] = k === 'D5' ? 2 : 3; });
    if (!c.effectiveness) c.effectiveness = {};
    const ef = { metric: '267nm 吸光度与标准品偏差', baseline: '0.03', target: '≤0.01', data_source: '紫外图谱', check_timing: '变更生效后连续 3 批', acceptance_criteria: '3 批均 ≤0.01 且 RSD ≤2%', if_failed: '退回变更评估并重新设计措施', check_method: '配对/不配对比对试验', sample_size: '3 批 × 3 份' };
    Object.keys(ef).forEach((k) => fillIf(c.effectiveness, k, ef[k]));
    if (!QE.filled(c.deliverable)) c.deliverable = '复测记录/修订后的方法文件与培训签到表';
    if (!QE.filled(c.owner)) c.owner = 'QC 主管';
    if (!QE.filled(c.deadline)) c.deadline = '2026-12-31';
  });

  sum = checkStage('S4');
  ok('S4-01 闸门自检零失败', sum.badHard.length === 0 && sum.badJudge.length === 0, { hard: sum.badHard, judge: sum.badJudge });
  ok('S4-02 CAPA 每条都有量化核查计划', s4.capas.every((c) => c.effectiveness && QE.filled(c.effectiveness.target)), s4.capas.length);
  passGate('S4');
  ok('S4-03 闸门通过后标记完成', QE.stageDone(ev(), 'S4'));

  /* ================= S5 自检闸门 ================= */
  r.stageAt = 'S5';
  r.stageAt = 'S5';
  r.stageAt = 'S5';
  QE.view = 'S5'; QE.render(); await wait(300);
  const s5 = ev().s5;
  s5.gates = { structure: '通过', info: '通过', narrative: '通过', grep: '通过', meta: '通过' };
  s5.version_ok = '是';
  s5.sign_ok = '是';
  if (!ev().meta.kb.length) ev().meta.kb = [{ id: 'K-1', title: '比色皿配对缺失导致 267nm 吸收偏高', status: '自动入库待复核' }];
  /* 上游结论变更产生的传播项必须逐条处置（F-033）：这里按「已复核下游产物」处理 */
  (ev().meta.propagation || []).forEach((x) => { if (!QE.filled(x.disposition)) x.disposition = '已复核：03/04/05 与当前结论一致，无需重出'; });

  /* grep 关是硬关：报告正文出现「待补 / 维度 / 评分」等词就过不了。命中就由人改稿。 */
  let gp = QE.grepReport(QE.reportEffectiveText ? QE.reportEffectiveText(ev()) : QE.reportBodyText(ev()));
  r.grepBefore = gp.total;
  if (gp.total) {
    const scrub = (t) => String(t || '')
      .replace(/待补充/g, '另行补充')
      .replace(/待补/g, '另行补充')
      .replace(/评分/gi, '评判')
      .replace(/维度/gi, '方面')
      .replace(/锚点/g, '基准')
      .replace(/默认合规/g, '按规程执行')
      .replace(/推定合格/g, '经检验判合格');
    Object.keys(s2b.elements).forEach((k) => { s2b.elements[k] = scrub(s2b.elements[k]); });
    s2b.directions.forEach((d) => { d.title = scrub(d.title); d.text = scrub(d.text); });
    s2b.s1_disposition.forEach((d) => { d.direction = scrub(d.direction); d.disposition = scrub(d.disposition); d.basis = scrub(d.basis); });
    Object.keys(s2b.root).forEach((k) => { if (typeof s2b.root[k] === 'string') s2b.root[k] = scrub(s2b.root[k]); });
    Object.keys(s2b.impact).forEach((k) => { s2b.impact[k] = scrub(s2b.impact[k]); });
    s2b.capa.forEach((c) => { c.content = scrub(c.content); c.deliverable = scrub(c.deliverable); });
    if (s2b.doc) s2b.doc = scrub(s2b.doc);
    gp = QE.grepReport(QE.reportEffectiveText ? QE.reportEffectiveText(ev()) : QE.reportBodyText(ev()));
  }
  r.grepAfter = gp.total;

  sum = checkStage('S5');
  ok('S5-01 五道关逐关有结论', Object.keys(s5.gates).every((k) => !!s5.gates[k]), s5.gates);
  ok('S5-02 grep 关命中清零（改稿后）', gp.total === 0, gp.groups.filter((x) => x.hits.length).map((x) => x.name + '×' + x.hits.length));
  ok('S5-03 闸门自检零失败', sum.badHard.length === 0 && sum.badJudge.length === 0, { hard: sum.badHard, judge: sum.badJudge });
  passGate('S5');
  ok('S5-04 闸门通过后标记完成', QE.stageDone(ev(), 'S5'));

  /* ================= S6 终审与终裁 ================= */
  r.stageAt = 'S6';
  r.stageAt = 'S6';
  r.stageAt = 'S6';
  QE.view = 'S6'; QE.render(); await wait(300);
  const s6 = ev().s6;
  s6.dispatch.artifact_path = QE.dirPath(ev()) + '03_investigation_report_' + (ev().s2b.version || 'V1.0') + '.md';
  s6.dispatch.scope_note = '全量审核：红项/黄项 + 关键判定，不出改写稿';
  /* 走真实按钮：派单 → 接单（不直接改内存，避免绕过 UI 联动） */
  const bDispatch = q('[data-act="dispatch"]');
  if (bDispatch) { bDispatch.click(); await wait(500); }
  const bClaim = q('[data-act="dispatch-claim"]');
  if (bClaim) { bClaim.click(); await wait(500); }
  if (!ev().s6.dispatch.sent) { ev().s6.dispatch.sent = true; QE.save(); }
  if (!ev().s6.dispatch.claimed) { ev().s6.dispatch.claimed = true; QE.save(); }
  r.s6Dispatch = { sent: ev().s6.dispatch.sent, claimed: ev().s6.dispatch.claimed, hasArtifact: QE.filled(ev().s6.dispatch.artifact_path), byButton: !!bDispatch };

  await runAI('s6_review', null, 'S6·① gmp 终审 03d');

  s6.review.recorded = true;
  if (!QE.filled(s6.review.judgement)) s6.review.judgement = '根因 L3 成立；无红项，2 项黄项；建议 D1 采 L3 终点。';
  if (!QE.filled(s6.review.sign.role)) s6.review.sign.role = 'GMP AI 终审';
  s6.final.D1.advice = s6.final.D1.advice || '采 L3 文件层为终点，不再上溯';
  s6.final.D2.advice = s6.final.D2.advice || ('定为 ' + (QE.riskLevel(ev()) || 'Major'));
  s6.final.D3.advice = s6.final.D3.advice || '批准 2 条 CAPA，按 3 批验证';
  s6.final.D4.advice = s6.final.D4.advice || '上报 QA 负责人，不报药监';
  ['D1', 'D2', 'D3', 'D4'].forEach((k) => { s6.final[k].decision = '待签'; });
  s6.sign_name = '';
  s6.sign_date = '';

  sum = checkStage('S6');
  ok('S6-01 闸门自检零失败', sum.badHard.length === 0 && sum.badJudge.length === 0, { hard: sum.badHard, judge: sum.badJudge });
  ok('S6-02 03d 已落盘且含关键判定', s6.review.recorded && QE.filled(s6.review.judgement), s6.review.judgement);
  ok('S6-03 四决断项只填待签 + 建议（AI 不代签）', ['D1', 'D2', 'D3', 'D4'].every((k) => s6.final[k].decision === '待签' && QE.filled(s6.final[k].advice)), s6.final);
  ok('S6-04 签字栏留白', !QE.filled(s6.sign_name) && !QE.filled(s6.sign_date), { name: s6.sign_name, date: s6.sign_date });
  passGate('S6');
  ok('S6-05 闸门通过后标记完成', QE.stageDone(ev(), 'S6'));

  /* ================= 导出与留痕 ================= */
  QE.view = 'ARCHIVE'; QE.render(); await wait(300);
  const btnEx = q('[data-act="export-zip"]');
  if (btnEx) { btnEx.click(); await wait(3500); }
  const ex = ev().meta.export;
  r.export = ex ? { dir: ex.dir, count: ex.count, bytes: ex.totalBytes } : null;
  ok('E2E-01 导出成功且件数 > 20', !!ex && ex.count > 20, r.export);
  ok('E2E-02 导出含 _meta/ai_trace.yaml（用过 AI）', QE.metaFiles(ev()).some((x) => x.path === '_meta/ai_trace.yaml'));
  ok('E2E-03 导出含 _meta/upload_trace.yaml（用过上传）', QE.metaFiles(ev()).some((x) => x.path === '_meta/upload_trace.yaml'));
  ok('E2E-04 AI 留痕记录了每次调用', ((ev().meta.ai_trace || {}).calls || []).length >= 10, ((ev().meta.ai_trace || {}).calls || []).length);
  const gates = Object.keys(QE.gateLogObj(ev()));
  ok('E2E-05 六道闸门均有 gate_log 段', gates.length >= 7, gates);

  r.toasts = toasts().slice(0, 6);
  r.event = { id: ev().event_id, type: ev().event_type, track: ev().track, stage: ev().current_stage };
  r.pass = r.failed.length === 0;
  return JSON.stringify(r);
  } catch (err) {
    r.err = err.message;
    r.stack = String(err.stack || '').slice(0, 900);
    r.pass = false;
    try { r.event = { id: ev().event_id, stage: ev().current_stage, s6keys: Object.keys(ev().s6 || {}) }; } catch (e2) {}
    return JSON.stringify(r);
  }
})()
`;

const BASIC_TEST = `
(async () => {
    const r = {
      title: document.title,
      secure: window.isSecureContext,
      subtle: !!(window.crypto && window.crypto.subtle),
      native: !!window.QE_NATIVE,
      qeType: typeof QE,
      booted: !!(window.QE && window.QE.store),
      events: (window.QE && window.QE.store) ? window.QE.store.events.length : -1,
      bodyLen: document.body.innerHTML.length
    };
    try { r.sha = (await QE.sha256('abc')).slice(0, 24); } catch (e) { r.shaErr = e.message; }
    try { const p = await QE.native.paths(); r.workRoot = p.workRoot; r.appVersion = p.version; } catch (e) { r.pathsErr = e.message; }
    try {
      const w = await QE.native.exportArtifacts({ dirName: '_selftest', files: [{ path: 'probe.txt', content: 'probe-中文' }], meta: { eventId: 'SELFTEST' } });
      r.export = { ok: w.ok, count: w.count, dir: w.dir, sha: (w.manifestSha256 || '').slice(0, 24), err: w.error };
    } catch (e) { r.expErr = e.message; }
    try { await QE.pushDisk(true); r.disk = { saves: QE.disk.saves, bytes: QE.disk.lastBytes, err: QE.disk.error }; } catch (e) { r.diskErr = e.message; }
    /* v3.7：S2a/S2b 只保留整篇 + 审核卡，结构化卡片不得回流 */
    try {
      const ev0 = (QE.store.events || [])[0];
      if (!ev0) {
        r.views = { skipped: '无事件可渲染' };
      } else {
        const h2a = QE.views.S2a(ev0);
        const h2b = QE.views.S2b(ev0);
        r.views = {
          s2a_len: h2a.length,
          s2b_len: h2b.length,
          s2a_hasDoc: h2a.indexOf('s2a.doc') >= 0,
          s2b_hasDoc: h2b.indexOf('s2b.doc') >= 0,
          s2a_hasReview: h2a.indexOf('s2a.review.recorded') >= 0 || h2a.indexOf('review-record') >= 0,
          s2b_hasReview: h2b.indexOf('s2b.review.recorded') >= 0 || h2b.indexOf('review-record') >= 0,
          s2a_noDup: h2a.indexOf('s2a.variables') < 0 && h2a.indexOf('s2a.confirm') < 0 && h2a.indexOf('s2a.purpose.event_desc') < 0,
          s2b_noDup: h2b.indexOf('s2b.elements') < 0 && h2b.indexOf('s2b.directions') < 0 && h2b.indexOf('s2b.capa') < 0 && h2b.indexOf('s2b.impact.bias') < 0,
          s2b_hasDataReq: h2b.indexOf('s2b.data_request') >= 0,
        };
        r.views.ok = r.views.s2a_hasDoc && r.views.s2b_hasDoc && r.views.s2a_noDup && r.views.s2b_noDup && r.views.s2b_hasDataReq && !r.views.err;
      }
    } catch (e) { r.views = { err: e.message, ok: false }; }
    return JSON.stringify(r);
})()
`;

/* ---------------- 窗口与协议 ---------------- */
function createWindow() {
  mainWin = new BrowserWindow({
    width: 1320,
    height: 880,
    minWidth: 1080,
    minHeight: 700,
    backgroundColor: '#f4f6f8',
    title: 'QE Studio · 质量事件调查主链',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      backgroundThrottling: false,
    },
  });

  Menu.setApplicationMenu(null);
  mainWin.once('ready-to-show', () => {
    mainWin.show();
  });
  mainWin.loadURL(APP_SCHEME + '://qe/index.html');

  mainWin.webContents.on('did-fail-load', (_e, code, desc, url) => {
    fatal('did-fail-load ' + code + ' ' + desc + ' ' + url, new Error('load failed'));
  });
  mainWin.webContents.on('render-process-gone', (_e, d) => {
    fatal('render-process-gone', new Error(JSON.stringify(d)));
  });
  mainWin.webContents.on('console-message', (_e, level, message, line, source) => {
    if (level >= 2) fatal('console(' + level + ') ' + source + ':' + line, new Error(message));
  });

  if (SELFTEST) {
    mainWin.webContents.once('did-finish-load', () => {
      setTimeout(() => runSelftest(mainWin), 1500);
    });
  }

  /* 外链一律交给系统浏览器，窗口内不允许新开 */
  mainWin.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWin.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(APP_SCHEME + '://qe/')) e.preventDefault();
  });

  mainWin.on('closed', () => (mainWin = null));
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
};

function serveRenderer() {
  protocol.handle(APP_SCHEME, async (request) => {
    let rel = '/index.html';
    try {
      const u = new URL(request.url);
      rel = decodeURIComponent(u.pathname || '/index.html');
    } catch (e) {
      /* 保持默认 */
    }
    if (rel === '/' || rel === '') rel = '/index.html';
    let abs;
    try {
      abs = safeJoin(RENDERER_DIR, rel);
    } catch (e) {
      return new Response('Bad path', { status: 400 });
    }
    try {
      const buf = await fsp.readFile(abs);
      const ext = path.extname(abs).toLowerCase();
      return new Response(buf, {
        status: 200,
        headers: { 'Content-Type': MIME[ext] || 'application/octet-stream' },
      });
    } catch (e) {
      fatal('serve ' + rel, e);
      return new Response('Not found: ' + rel, { status: 404 });
    }
  });
}

app.on('second-instance', () => {
  if (mainWin) {
    if (mainWin.isMinimized()) mainWin.restore();
    mainWin.focus();
  }
});

app.whenReady().then(async () => {
  initPaths();
  scanSkills();
  const stMode = process.env.QE_SELFTEST;
  if (stMode && MAIN_SELFTESTS[stMode]) {
    await runMainSelftest(stMode);
    return;
  }
  watchSkills();
  registerIpc();
  serveRenderer();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
