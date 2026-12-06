# QE Studio 质量事件调查主链（Windows x64）

桌面端（Electron，免安装）封装 **S0–S6 质量事件调查主链** 与缺陷回复 / 药典对标等 QC 技能。
本仓库为 **源码**；预编译的 Windows 二进制在 [Releases](../../releases)（下载 zip 解压后双击 `QE Studio.exe`）。

## 仓库结构

| 路径 | 说明 |
|---|---|
| `main.js` / `preload.js` | Electron 主进程 / 预加载 |
| `extract.js` | 产物抽取 |
| `renderer/index.html` | 界面 |
| `assets/` | 资源 |
| `skills/` | QC 方法论：`s0`–`s6` 主链 + `defect-response` + `_base`（详见 `skills/README.md`） |
| `使用说明.txt` | 快速上手（启动 / 数据落盘 / 导出 / 卸载） |
| `docs/QE-Studio-使用手册-v1.9.6.html` | 使用手册 |

## 从源码运行

需要 [Electron](https://www.electronjs.org)（本应用无其它 npm 依赖）：

```bash
npx electron .
# 或
npm install -g electron && npm start
```

`build:renderer` 脚本（`python ../build.py --app`）不在本仓库内（构建侧脚本），发布用预编译版即可。

## 许可

- **源码**：MIT，见 [`LICENSE`](LICENSE)。
- **预编译二进制**内嵌的第三方运行时组件保留其**原始许可**，不随本仓库 MIT 覆盖：
  Chromium（见随附 `LICENSES.chromium.html`）、Microsoft DirectX（`d3dcompiler_47.dll` / `dxcompiler.dll` / `dxil.dll`）、ffmpeg、ANGLE/Vulkan（`libEGL.dll` / `libGLESv2.dll` / `vk_swiftshader.dll` / `vulkan-1.dll`）。

## 敏感数据提示

应用首次启动会弹出「敏感数据风险提示」；启用 AI 功能前需勾选确认。AI 功能会把数据外发，详见 `使用说明.txt` 与 `skills/` 各 `_origin_frontmatter.yaml`。
