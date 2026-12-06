/*
 * 预加载层：只暴露受控的、命名清楚的桌面能力。
 * 渲染进程拿不到 require / fs / ipcRenderer 本体，只能调下面这些方法。
 */
const { contextBridge, ipcRenderer } = require('electron');

const call = (ch, ...args) => ipcRenderer.invoke('qe:' + ch, ...args);

contextBridge.exposeInMainWorld('QE_NATIVE', {
  isNative: true,
  kind: 'electron',

  /* 环境 */
  paths: () => call('paths'),
  chooseRoot: () => call('choose-root'),
  pickRoot: () => call('pick-root'),
  setRoot: (dir) => call('set-root', dir),
  openRoot: () => call('open-root'),

  /* 存档（每次保存写全量 state 到工作区 _store/state.json，写前留底） */
  autosave: (store, opts) => call('autosave', store, opts),
  loadState: () => call('load-state'),
  backupState: (tag) => call('backup-state', tag),

  /* 密钥库（Windows DPAPI / Electron safeStorage → _store/vault.bin） */
  vaultStatus: () => call('vault-status'),
  vaultSet: (patch) => call('vault-set', patch),
  vaultGet: (slot) => call('vault-get', slot),

  /* 产物落盘 */
  exportArtifacts: (payload) => call('export', payload),
  writeInDir: (payload) => call('write-in-dir', payload),

  /* 文件系统辅助 */
  reveal: (target) => call('reveal', target),
  pickFile: (opts) => call('pick-file', opts),
  extractFile: (opts) => call('extract-file', opts),
  saveDialog: (opts) => call('save-dialog', opts),
  saveBinary: (opts) => call('save-binary', opts),

  /* 网络：模型请求走主进程，绕开渲染层 CORS */
  httpPost: (req) => call('http-post', req),
  httpGet: (req) => call('http-get', req),

  /* 规则包（skill）：扫描 / 手动重载 / 自定义目录 / 目录变更推送 */
  skills: () => call('skills'),
  reloadSkills: () => call('skills-reload'),
  setSkillsDir: (dir) => call('set-skills-dir', dir),
  onSkillsChanged: (fn) => {
    ipcRenderer.on('qe:skills-changed', (_e, d) => {
      try {
        fn(d);
      } catch (err) {
        /* 渲染层处理失败不影响主进程 */
      }
    });
  },

  /* 诊断 */
  log: (msg) => call('log', msg),
});
