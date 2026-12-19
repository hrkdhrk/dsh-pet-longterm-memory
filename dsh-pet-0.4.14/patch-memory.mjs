/**
 * 给桌宠（dsh-pet）加「查看记忆」：右键菜单多一项，点开是长期记忆 / 短期记忆两个界面。
 *
 * 为什么是给 dsh-pet 打补丁而不是写插件：两端的菜单项是封闭枚举（MENU_ORDER + MENU_LABELS），
 * 第三方菜单项只能挂在「更多」下、且点完只能由第三方自己弹窗口，做不出「原生的一级菜单 + 面板」。
 * 所以这里改 dsh-pet 自己的产物：桌面端（runtime/electron-helper，原生 JS）开一个独立小窗，
 * 网页端（lib/client.js，React）开一个浮层 —— 两边内容都来自记忆插件自己的页面 127.0.0.1:7357，
 * 一份 UI 两处用，不复制。
 *
 * 幂等：所有替换都带 MEMORY-PANEL 标记，已经打过就跳过；首次改写前留 `<文件>.mempanel.bak`。
 * dsh-pet 升级会覆盖 lib/ 与 runtime/ —— 升级后重跑本脚本即可（原 .bak 存在时不覆盖，保留最原始版本）。
 *
 * 用法：node patch-dsh-pet-memory.mjs [--pet <dsh-pet 目录>] [--check]
 */
import { readFileSync, writeFileSync, existsSync, copyFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';

const MEMORY_URL = 'http://127.0.0.1:7357/';
const MARK = 'MEMORY-PANEL';

/** 默认从 ~/.dsh/profiles/<profile>/node_modules/dsh-pet 里找。 */
function findPetDir() {
  const argIndex = process.argv.indexOf('--pet');
  if (argIndex > 0) return resolve(process.argv[argIndex + 1]);
  const profiles = join(homedir(), '.dsh', 'profiles');
  if (!existsSync(profiles)) return null;
  for (const name of readdirSync(profiles)) {
    const candidate = join(profiles, name, 'node_modules', 'dsh-pet');
    if (existsSync(join(candidate, 'package.json'))) return candidate;
  }
  return null;
}

/** 网页端的浮层面板（React 那侧的 bundle 里没有 React 可用，直接操作 DOM 更省事）。 */
const CLIENT_PANEL_REGION = `//#region src/client/pet/memory-panel.ts
/** ${MARK}：记忆面板浮层。内容来自记忆插件页面，本文件只负责开合与定位。 */
const MEMORY_PANEL_URL = ${JSON.stringify(MEMORY_URL)};
let memoryPanelState = null;
/** 关掉浮层（重复调用是幂等的）。 */
function closePetMemoryPanel() {
	if (memoryPanelState === null) return;
	const { host, onKey } = memoryPanelState;
	memoryPanelState = null;
	document.removeEventListener("keydown", onKey, true);
	host.remove();
}
/** 打开记忆面板：右上角浮层，Esc 或点关闭都关掉；重复点只重开一次。 */
function openPetMemoryPanel(pool, petId) {
	closePetMemoryPanel();
	// MULTI-PET：桌面端优先开独立窗；带上当前桌宠 id，面板只显示/写入这只自己的那一份记忆。
	const panelQuery = petId ? "?pet=" + encodeURIComponent(String(petId)) : "";
	const panelUrl = MEMORY_PANEL_URL + panelQuery + (pool === "dialogs" ? "#dialogs" : "#facts");
	const panelBridge = typeof window !== "undefined" ? window.petBridge : void 0;
	if (panelBridge && typeof panelBridge.openMemoryWindow === "function") {
		panelBridge.openMemoryWindow(panelUrl);
		return;
	}
	const host = document.createElement("div");
	host.setAttribute("data-dsh-pet-memory-panel", "");
	host.style.cssText = [
		"position:fixed",
		"top:16px",
		"right:16px",
		"z-index:2147483000",
		"width:min(420px,calc(100vw - 32px))",
		"height:min(660px,calc(100vh - 32px))",
		"display:flex",
		"flex-direction:column",
		"background:#0f1115",
		"border:1px solid #2a2f3a",
		"border-radius:14px",
		"box-shadow:0 18px 48px rgba(0,0,0,.45)",
		"overflow:hidden"
	].join(";");
	const bar = document.createElement("div");
	bar.style.cssText = "display:flex;align-items:center;justify-content:space-between;padding:8px 10px;border-bottom:1px solid #23262f;background:#14171d";
	const label = document.createElement("span");
	label.textContent = "记忆";
	label.style.cssText = "font:600 13px/1 system-ui;color:#cfd5e2;letter-spacing:.5px";
	const close = document.createElement("button");
	close.type = "button";
	close.textContent = "✕";
	close.title = "关闭（Esc）";
	close.style.cssText = "font:13px/1 system-ui;cursor:pointer;background:transparent;border:0;color:#8b93a5;padding:4px 6px;border-radius:6px";
	close.onmouseenter = () => { close.style.background = "#23262f"; };
	close.onmouseleave = () => { close.style.background = "transparent"; };
	close.onclick = () => closePetMemoryPanel();
	bar.append(label, close);
	const frame = document.createElement("iframe");
	frame.src = panelUrl;
	frame.style.cssText = "flex:1 1 auto;width:100%;border:0;background:#0f1115";
	frame.setAttribute("title", "记忆面板");
	host.append(bar, frame);
	document.body.appendChild(host);
	const onKey = (event) => {
		if (event.key === "Escape") closePetMemoryPanel();
	};
	document.addEventListener("keydown", onKey, true);
	memoryPanelState = { host, onKey };
}

//#endregion
`;

const spritePanelFns = `
/**
 * ${MARK}：记忆面板（桌面端）。openMemoryPanel 让主进程开一个独立小窗，内容就是记忆插件页面。
 * 桌面宠物窗口只有一只宠物那么大，面板塞不进来；开新窗既够宽，又不抢宠物窗口的命中区。
 */
function openMemoryPanel(pool, petId) {
  // MULTI-PET：带上当前这只桌宠的 id，记忆插件按它只显示/写入这只自己的那一份。
  const query = petId ? '?pet=' + encodeURIComponent(String(petId)) : '';
  const url = ${JSON.stringify(MEMORY_URL)} + query + (pool === 'dialogs' ? '#dialogs' : '#facts');
  const bridge = window.petBridge;
  if (bridge && typeof bridge.openMemoryWindow === 'function') {
    bridge.openMemoryWindow(url);
    return;
  }
  // 没有 preload 桥（网页形态）时退回系统浏览器：至少点了一定有反应。
  window.open(url, '_blank', 'noopener');
}
`;

const MEMORY_WINDOW_MODULE = String.raw`/**
 * 记忆面板窗口（dsh-pet 桌面 Helper 主进程侧）。
 *
 * 桌宠那只窗只有一只宠物那么大，塞不下面板；这里开一个普通置顶窗显示记忆插件页面
 * （http://127.0.0.1:7357/）。同一进程只保留一只，重复点就把已有的提到前面，不会开出一串。
 * 关闭走系统按钮，不影响宠物窗口。
 *
 * MEMORY-PANEL：宠物窗自己就是 alwaysOnTop，普通置顶窗会被它压在下面（真机踩过：
 * UIA 能查到窗、isOffscreen=false，屏幕上看不见）。所以这里用 screen-saver 层级 + moveTop，
 * 并在 ready-to-show 与 1.5s 兜底各抬一次。
 */
'use strict';

const PANEL_URL = process.env.DSH_PET_MEMORY_URL || "http://127.0.0.1:7357/";

/** MEMORY-PANEL：兜底抬窗延时（ready-to-show 有时在首帧前就来了）。 */
const RAISE_FALLBACK_MS = 1500;

/**
 * 注册 IPC：渲染端发 'pet:memory-window' 即开/聚焦面板窗。
 * @param {{ ipcMain: any, BrowserWindow: any }} deps - 主进程 Electron 依赖。
 */
function registerMemoryWindow({ ipcMain, BrowserWindow }) {
  /** @type {any} 当前面板窗；关掉后置空，下次点击重开。 */
  let win = null;

  /** MEMORY-PANEL：把面板窗抬到宠物窗之上；窗没了就什么都不做。 */
  const raise = () => {
    if (win === null || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.setAlwaysOnTop(true, 'screen-saver');
    win.show();
    win.moveTop();
    win.focus();
  };

  /**
   * 诊断日志：面板窗这一路的状态机在真机上「点了没反应」时抓不到证据，
   * 默认只在 DSH_PET_MEMORY_DEBUG=1 时写 %TEMP%\pet-memory-open.log。
   */
  const LOG = (message) => {
    if (process.env.DSH_PET_MEMORY_DEBUG === '0') return;
    try {
      require('node:fs').appendFileSync(
        require('node:path').join(process.env.TEMP || '.', 'pet-memory-open.log'),
        new Date().toISOString() + ' ' + message + '\n',
      );
    } catch {
      /* 诊断日志失败不影响面板 */
    }
  };

  const open = (rawUrl) => {
    const url = typeof rawUrl === 'string' && /^https?:\/\//.test(rawUrl) ? rawUrl : PANEL_URL;
    // MULTI-PET：窗口复用时要按目标 URL 里的 pet 参数判断——切换桌宠时把已有窗口重新载到那只的页面。
    const petOf = (value) => {
      try {
        return new URL(value).searchParams.get('pet') || '';
      } catch {
        return '';
      }
    };
    if (win !== null && !win.isDestroyed()) {
      const loadedPet = petOf(win.webContents.getURL());
      if (petOf(url) !== loadedPet) {
        LOG('reuse existing window, switch pet url=' + url);
        win.loadURL(url).catch((error) => {
          LOG('loadURL reject: ' + (error && error.message));
        });
      } else {
        LOG('reuse existing window');
      }
      raise();
      return;
    }
    LOG('create url=' + url);
    win = new BrowserWindow({
      width: 440,
      height: 680,
      minWidth: 360,
      minHeight: 480,
      title: '记忆 · 大肥鱼',
      backgroundColor: '#0f1115',
      autoHideMenuBar: true,
      alwaysOnTop: true,
      show: false,
      skipTaskbar: false,
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    win.setMenuBarVisibility(false);
    win.once('ready-to-show', () => {
      LOG('ready-to-show');
      raise();
    });
    win.webContents.on('did-fail-load', (_event, code, desc, failedUrl) => {
      LOG('did-fail-load code=' + code + ' desc=' + desc + ' url=' + failedUrl);
    });
    win.webContents.on('did-finish-load', () => {
      LOG('did-finish-load visible=' + win.isVisible());
    });
    win.loadURL(url).catch((error) => {
      LOG('loadURL reject: ' + (error && error.message));
    });
    setTimeout(raise, RAISE_FALLBACK_MS);
    win.on('closed', () => {
      LOG('closed');
      win = null;
    });
  };

  ipcMain.on('pet:memory-window', (_event, payload) => {
    open(payload && typeof payload.url === 'string' ? payload.url : undefined);
  });
}

module.exports = { registerMemoryWindow };
`;

/** 每条替换：名字、原文锚点、替换成、幂等标记检查。 */
const EDITS = [
  // ---------- 网页端：lib/client.js ----------
  {
    file: 'lib/client.js',
    name: 'client MENU_ORDER',
    find: '\t"note",\n\t"whisper",',
    replace: '\t"note",\n\t"memory",\n\t"whisper",',
    skipIf: (text) => text.includes('\t"memory",\n\t"whisper",'),
  },
  {
    file: 'lib/client.js',
    name: 'client MENU_LABELS',
    find: '\tnote: "笔记",\n\twhisper: "碎碎念",',
    replace: '\tnote: "笔记",\n\tmemory: "查看记忆",\n\twhisper: "碎碎念",',
    skipIf: (text) => text.includes('memory: "查看记忆"'),
  },
  {
    file: 'lib/client.js',
    name: 'client 睡觉放行',
    find: '\t"reload",\n\t"third-party"\n];',
    replace: '\t"reload",\n\t"third-party",\n\t"memory"\n];',
    skipIf: (text) => text.includes('\t"third-party",\n\t"memory"\n];'),
  },
  {
    file: 'lib/client.js',
    name: 'client 菜单项',
    find: '\t\t\t\t\t{\n\t\t\t\t\t\tlabel: MENU_LABELS.whisper,\n\t\t\t\t\t\taction: "whisper"\n\t\t\t\t\t},',
    replace: '\t\t\t\t\t{\n\t\t\t\t\t\tlabel: MENU_LABELS.memory,\n\t\t\t\t\t\taction: "memory"\n\t\t\t\t\t},\n\t\t\t\t\t{\n\t\t\t\t\t\tlabel: MENU_LABELS.whisper,\n\t\t\t\t\t\taction: "whisper"\n\t\t\t\t\t},',
    skipIf: (text) => text.includes('label: MENU_LABELS.memory,'),
  },
  {
    file: 'lib/client.js',
    name: 'client 动作派发',
    find: '\t\tif (leaf$1.action === "todo") {\n\t\t\tdeps.openTodo();\n\t\t\treturn;\n\t\t}',
    replace:
      '\t\tif (leaf$1.action === "todo") {\n\t\t\tdeps.openTodo();\n\t\t\treturn;\n\t\t}\n\t\tif (leaf$1.action === "memory") {\n\t\t\tconsole.info("[dsh-pet] 菜单查看记忆 pet=" + petId);\n\t\t\topenPetMemoryPanel(void 0, petId);\n\t\t\treturn;\n\t\t}',
    skipIf: (text) => text.includes('if (leaf$1.action === "memory")'),
  },
  {
    file: 'lib/client.js',
    name: 'client 面板实现',
    find: '//#region src/client/index.ts',
    replace: `${'__REGION__'}\n//#region src/client/index.ts`,
    skipIf: (text) => text.includes(MARK + '：记忆面板浮层'),
    region: CLIENT_PANEL_REGION,
  },

  {
    file: 'runtime/electron-helper/shared-core.js',
    name: 'memory hotkey 定义',
    find: '\treturn isBareKey(e, "d");\n}\n\n//#endregion\n//#region src/shared/note/types.ts',
    replace:
      '\treturn isBareKey(e, "d");\n}\n\n//#endregion\n' +
      '//#region src/shared/memory/hotkey.ts\n' +
      'const MEMORY_HOTKEY_HINT = "Y 键";\n' +
      'function isMemoryHotkey(e) {\n' +
      '\treturn isBareKey(e, "y");\n' +
      '}\n\n' +
      '//#endregion\n//#region src/shared/note/types.ts',
    skipIf: (text) => text.includes('MEMORY_HOTKEY_HINT'),
  },
  {
    file: 'runtime/electron-helper/shared-core.js',
    name: 'memory hotkey 导出',
    find: 'exports.NOTE_HOTKEY_HINT = NOTE_HOTKEY_HINT',
    replace: 'exports.MEMORY_HOTKEY_HINT = MEMORY_HOTKEY_HINT\nexports.NOTE_HOTKEY_HINT = NOTE_HOTKEY_HINT',
    skipIf: (text) => text.includes('exports.MEMORY_HOTKEY_HINT'),
  },
  {
    file: 'runtime/electron-helper/shared-core.js',
    name: 'memory hotkey 函数导出',
    find: 'exports.isNoteHotkey = isNoteHotkey',
    replace: 'exports.isMemoryHotkey = isMemoryHotkey\nexports.isNoteHotkey = isNoteHotkey',
    skipIf: (text) => text.includes('exports.isMemoryHotkey'),
  },
  {
    file: 'runtime/electron-helper/sprite/menu.js',
    name: 'memory 菜单项 Y 提示',
    find: "{ label: S.MENU_LABELS.memory, action: 'memory' },",
    replace: "{ label: S.MENU_LABELS.memory, action: 'memory', hint: S.MEMORY_HOTKEY_HINT },",
    skipIf: (text) => text.includes('hint: S.MEMORY_HOTKEY_HINT'),
  },
  {
    file: 'runtime/electron-helper/sprite/menu.js',
    name: 'memory 面板函数上原型',
    find: 'Object.assign(PetSprite.prototype, {\n',
    replace: 'Object.assign(PetSprite.prototype, {\n  openMemoryPanel,\n',
    skipIf: (text) => text.includes('Object.assign(PetSprite.prototype, {\n  openMemoryPanel,'),
  },
  {
    file: 'runtime/electron-helper/sprite/input.js',
    name: 'memory Y 键分发',
    find:
      '    if (S.isTodoHotkey(e)) {\n' +
      '      e.preventDefault();\n' +
      '      this.toggleTodo();\n' +
      '      return;\n' +
      '    }\n',
    replace:
      '    if (S.isTodoHotkey(e)) {\n' +
      '      e.preventDefault();\n' +
      '      this.toggleTodo();\n' +
      '      return;\n' +
      '    }\n' +
      '    if (S.isMemoryHotkey(e)) {\n' +
      '      e.preventDefault();\n' +
      '      this.openMemoryPanel(undefined, this.pet && this.pet.id);\n' +
      '      return;\n' +
      '    }\n',
    skipIf: (text) => text.includes('S.isMemoryHotkey'),
  },
  // ---------- 桌面端：runtime/electron-helper ----------
  {
    file: 'lib/client.js',
    name: 'client 面板优先独立窗',
    find: 'function openPetMemoryPanel(pool, petId) {\n\tclosePetMemoryPanel();',
    replace:
      'function openPetMemoryPanel(pool) {\n\tclosePetMemoryPanel();\n' +
      '\t// ' + MARK + '：桌面端优先开独立窗。宠物窗是 1200×1066 的透明层，被拖到屏幕边缘外时\n' +
      '\t// 浮层 right:16px 会整块跑到屏幕外——真机表现为「点了没反应」。独立窗不受宠物窗位置影响。\n' +
      '\tconst panelBridge = typeof window !== "undefined" ? window.petBridge : void 0;\n' +
      '\tif (panelBridge && typeof panelBridge.openMemoryWindow === "function") {\n' +
      '\t\tpanelBridge.openMemoryWindow(MEMORY_PANEL_URL + (pool === "dialogs" ? "#dialogs" : "#facts"));\n' +
      '\t\treturn;\n' +
      '\t}',
    skipIf: (text) => text.includes('panelBridge.openMemoryWindow'),
  },
  {
    file: 'runtime/electron-helper/shared-core.js',
    name: 'core MENU_ORDER',
    find: '\t"note",\n\t"whisper",',
    replace: '\t"note",\n\t"memory",\n\t"whisper",',
    skipIf: (text) => text.includes('\t"memory",\n\t"whisper",'),
  },
  {
    file: 'runtime/electron-helper/shared-core.js',
    name: 'core MENU_LABELS',
    find: '\tnote: "笔记",\n\twhisper: "碎碎念",',
    replace: '\tnote: "笔记",\n\tmemory: "查看记忆",\n\twhisper: "碎碎念",',
    skipIf: (text) => text.includes('memory: "查看记忆"'),
  },
  {
    file: 'runtime/electron-helper/shared-core.js',
    name: 'core 睡觉放行',
    find: '\t"reload",\n\t"third-party"\n];',
    replace: '\t"reload",\n\t"third-party",\n\t"memory"\n];',
    skipIf: (text) => text.includes('\t"third-party",\n\t"memory"\n];'),
  },
  {
    file: 'runtime/electron-helper/sprite/menu.js',
    name: 'sprite 菜单项',
    find: "      { label: S.MENU_LABELS.todo, action: 'todo', hint: S.TODO_HOTKEY_HINT },",
    replace:
      "      { label: S.MENU_LABELS.todo, action: 'todo', hint: S.TODO_HOTKEY_HINT },\n      // 「查看记忆」：+ " +
      MARK +
      "，点开是独立面板窗（长期 / 短期两个界面）。读记忆不打扰宠物，睡觉时也放行（见 shared-core 的放行表）。\n      { label: S.MENU_LABELS.memory, action: 'memory' },",
    skipIf: (text) => text.includes("action: 'memory'"),
  },
  {
    file: 'runtime/electron-helper/sprite/menu.js',
    name: 'sprite 动作派发',
    find: "    if (leaf.action === 'todo') {\n      this.toggleTodo(); // 打开待办面板（右键菜单入口）\n      return;\n    }",
    replace:
      "    if (leaf.action === 'todo') {\n      this.toggleTodo(); // 打开待办面板（右键菜单入口）\n      return;\n    }\n    if (leaf.action === 'memory') {\n      // + " +
      MARK +
      "：主进程开一个独立小窗（宠物窗口太小，塞不下面板），内容与网页端同一个页面。\n      openMemoryPanel(undefined, this.pet && this.pet.id);\n      return;\n    }",
    skipIf: (text) => text.includes("if (leaf.action === 'memory')"),
  },
  {
    file: 'runtime/electron-helper/sprite/menu.js',
    name: 'sprite 面板函数',
    find: "Object.assign(PetSprite.prototype, {",
    replace: '__SPRITE_FNS__\nObject.assign(PetSprite.prototype, {',
    skipIf: (text) => text.includes('function openMemoryPanel('),
    region: spritePanelFns,
  },
  {
    file: 'runtime/electron-helper/preload.js',
    name: 'preload 桥',
    find: "  openDshSite(url, scheme) {\n    ipcRenderer.send('pet:open-site', { url, scheme });\n  },",
    replace:
      "  openDshSite(url, scheme) {\n    ipcRenderer.send('pet:open-site', { url, scheme });\n  },\n  // " +
      MARK +
      "：右键菜单「查看记忆」——主进程开一个显示记忆面板页面的独立窗（重复点只聚焦已有那只）。\n  openMemoryWindow(url) {\n    ipcRenderer.send('pet:memory-window', { url });\n  },",
    skipIf: (text) => text.includes('openMemoryWindow'),
  },
  {
    file: 'runtime/electron-helper/main.js',
    name: 'main 引入',
    find: "const { createLinuxPointer } = require('./x11-pointer.js');",
    replace:
      "const { createLinuxPointer } = require('./x11-pointer.js');\n// " +
      MARK +
      "：右键菜单「查看记忆」的独立面板窗\nconst { registerMemoryWindow } = require('./main/memory-window.js');",
    skipIf: (text) => text.includes('registerMemoryWindow'),
  },
  {
    file: 'runtime/electron-helper/main.js',
    name: 'main 注册',
    find: '  registerIpc({ ipcMain, petWindows, shell, openTarget: OPEN_TARGET, petRoute: PET_ROUTE });',
    replace:
      '  registerIpc({ ipcMain, petWindows, shell, openTarget: OPEN_TARGET, petRoute: PET_ROUTE });\n  // ' +
      MARK +
      "：记忆面板窗（独立于宠物窗，关掉不影响宠物）\n  registerMemoryWindow({ ipcMain, BrowserWindow });",
    skipIf: (text) => text.includes('registerMemoryWindow({ ipcMain, BrowserWindow })'),
  },
];

const NEW_FILES = [{ file: 'runtime/electron-helper/main/memory-window.js', content: MEMORY_WINDOW_MODULE, versionNeedle: 'switch pet url=' }];

function patchFile(petDir, edit) {
  const full = join(petDir, edit.file);
  const text = readFileSync(full, 'utf8');
  if (edit.skipIf(text)) return { name: edit.name, state: 'skip' };
  // dsh-pet 0.4.14 起源码缩进从 Tab 改成 2 空格：同一处锚点给出两种缩进变体，
  // 谁在上游恰好出现一次就用谁，避免升级后补丁整体失效。
  const variants = [[edit.find, edit.replace]];
  if (edit.find.includes('\t')) {
    variants.push([edit.find.replace(/\t/g, '  '), String(edit.replace).replace(/\t/g, '  ')]);
  }
  const hit = variants.find(([find]) => text.split(find).length - 1 === 1);
  if (hit === undefined) {
    return { name: edit.name, state: 'anchor', count: text.split(edit.find).length - 1 };
  }
  const payload = edit.region !== undefined ? hit[1].replace('__REGION__', edit.region).replace('__SPRITE_FNS__', edit.region) : hit[1];
  const backup = full + '.mempanel.bak';
  if (!existsSync(backup)) copyFileSync(full, backup);
  writeFileSync(full, text.replace(hit[0], payload));
  return { name: edit.name, state: 'patched' };
}

function main() {
  const check = process.argv.includes('--check');
  const petDir = findPetDir();
  if (petDir === null) {
    console.error('没找到 dsh-pet（用 --pet 指定目录）');
    process.exit(2);
  }
  console.log('dsh-pet: ' + petDir);

  let patched = 0;
  let skipped = 0;
  let broken = 0;
  let pending = 0;
  for (const edit of EDITS) {
    if (check) {
      const text = readFileSync(join(petDir, edit.file), 'utf8');
      const done = edit.skipIf(text);
      if (!done) pending += 1;
      console.log((done ? '✓ 已打过 ' : '· 待打   ') + edit.name);
      continue;
    }
    const result = patchFile(petDir, edit);
    if (result.state === 'patched') patched += 1;
    else if (result.state === 'skip') skipped += 1;
    else {
      broken += 1;
      console.error('✗ ' + result.name + ' 锚点不唯一（命中 ' + result.count + ' 次），dsh-pet 版本可能变了');
    }
    if (result.state !== 'anchor') console.log((result.state === 'patched' ? '+ ' : '· ') + result.name);
  }

  if (check) {
    const missing = NEW_FILES.filter((item) => {
      const full = join(petDir, item.file);
      if (!existsSync(full)) return true;
      if (item.versionNeedle === undefined) return false;
      return !readFileSync(full, 'utf8').includes(item.versionNeedle);
    });
    for (const item of missing) console.log('· 待打   ' + item.file + (existsSync(join(petDir, item.file)) ? '（需升级）' : '（待新建）'));
    console.log('\n待打 ' + (pending + missing.length) + ' 处 / 共 ' + (EDITS.length + NEW_FILES.length) + ' 处');
    return;
  }

  for (const item of NEW_FILES) {
    const full = join(petDir, item.file);
    if (existsSync(full)) {
      const current = readFileSync(full, 'utf8');
      const upToDate = current.includes(MARK) && (item.versionNeedle === undefined || current.includes(item.versionNeedle));
      if (upToDate) {
        console.log('· ' + item.file + '（已存在）');
        continue;
      }
      // 旧版补丁升级：先留一份升级前副本，再整文件换成新版
      const bak = full + '.before-upgrade.bak';
      if (!existsSync(bak)) copyFileSync(full, bak);
      writeFileSync(full, item.content);
      patched += 1;
      console.log('+ ' + item.file + '（升级到多桌宠版）');
      continue;
    }
    writeFileSync(full, item.content);
    patched += 1;
    console.log('+ ' + item.file + '（新建）');
  }

  console.log('\n改动 ' + patched + ' 处，跳过 ' + skipped + ' 处' + (broken ? '，失败 ' + broken + ' 处' : ''));
  if (broken) process.exit(1);
}

/* ---------------------------------------------------------------- 第二部分
 * 给桌宠一个「自己往长期记忆里写」的通道。
 *
 * 为什么必须走文本标记：桌宠的对话是纯补全（chat.ts 只发 messages，不注册任何 tool），
 * 它没有工具调用能力，也没有「主动写入」的接口可用——PowerContext 契约里只有 recall / capture，
 * capture 由宿主每轮自动调用。所以模型说「没人给我权限」是大实话。
 * 这里顺着它已有的标记约定（[图:名称] / [动作:名称]）加一条 [记忆:内容]：
 * 宿主把标记从气泡里剥掉，内容随本轮 capture 以「记忆：内容」追加进正文，记忆插件再把它写进事实池。
 */
const MEM_NOTE_FNS = "/* MEMORY-LEAK-FIX：模型的备注可能写成 [记忆:内容] / [记忆：内容] 或 [记忆] 内容。\n * 后一种不带冒号，若不在这里剥掉，会被气泡和 TTS 原样念出来；三种都在源头剥离并收集成 note。 */\nconst MEM_MARK = /\\[记忆(?:\\s*[:：]\\s*([^\\]\\n]+?)\\s*\\]|\\s*\\]\\s*[:：]?\\s*([^\\n]+))/g;\nfunction extractChatMemory(text) {\n\tif (typeof text !== \"string\" || text === \"\") return { text: \"\", notes: [] };\n\tconst notes = [];\n\tconst body = text\n\t\t.replace(MEM_MARK, (_all, raw, trailing) => {\n\t\t\tconst note = String(raw ?? trailing ?? \"\").trim();\n\t\t\tif (note !== \"\" && !notes.includes(note)) notes.push(note);\n\t\t\treturn \"\";\n\t\t})\n\t\t.replace(/\\n{3,}/g, \"\\n\\n\")\n\t\t.trim();\n\treturn { text: body, notes: notes.slice(0, 3).map((note) => note.slice(0, 200)) };\n}\nfunction memoryInstruction() {\n\treturn \"\\n\\n[记忆] 聊到值得长期留着的事（主人的偏好、约定、人物、日期、答应过的事），你可以自己把它记进长期记忆：只按格式在回复最后另起一行写 [记忆:一句话说清的内容]（冒号必须是英文或中文冒号，标记要完整）。宿主会替你落盘，这个标记不会出现在气泡和语音里，正文里别解释它。不必等主人说「记住」——你自己觉得值得长期留的就写，一轮最多一条。你已经具备这个能力——不要说没人给你权限，也不要边说边把它念出来。\";\n}\nfunction memoryNoteLines(notes) {\n\tif (!Array.isArray(notes) || notes.length === 0) return \"\";\n\treturn \"\\n\" + notes.map((note) => \"记忆：\" + note).join(\"\\n\");\n}\n";

EDITS.push(
  {
    file: 'lib/index.js',
    name: '记忆标记：解析与指令',
    find: 'function imageInstruction(pool) {',
    replace: '__REGION__function imageInstruction(pool) {',
    region: MEM_NOTE_FNS,
    skipIf: (text) => text.includes('function extractChatMemory('),
  },
  {
    file: 'lib/index.js',
    name: '记忆指令拼进正文',
    find:
      'const instruction = (wantImage ? imageInstruction(pool) : "") + (wantAction ? actionInstruction(actions) : "");',
    replace:
      'const instruction = memoryInstruction() + (wantImage ? imageInstruction(pool) : "") + (wantAction ? actionInstruction(actions) : "");',
    // 现场可能已是「按 canRemember 门控」的加强版（wantMemory ? … : ""），那也算打过
    skipIf: (text) =>
      text.includes('memoryInstruction() + (wantImage') ||
      text.includes('(wantMemory ? memoryInstruction() : "")'),
  },
  {
    file: 'lib/index.js',
    name: '早退分支也剥标记',
    find: 'if (!wantImage && !wantAction) return {\n\t\tok: true,\n\t\ttext\n\t};',
    replace:
      '/* ' +
      MARK +
      ':early */\n\tconst noted = extractChatMemory(text);\n\tif (!wantImage && !wantAction) return {\n\t\tok: true,\n\t\ttext: noted.text,\n\t\t...(noted.notes.length === 0 ? {} : { memory: noted.notes })\n\t};',
    skipIf: (text) => text.includes(MARK + ':early'),
  },
  {
    file: 'lib/index.js',
    name: '配图/动作改用剥完的正文',
    find: 'const acted = wantAction ? extractChatAction(text, actions) : { text };',
    replace: 'const acted = wantAction ? extractChatAction(noted.text, actions) : { text: noted.text };',
    skipIf: (text) => text.includes('extractChatAction(noted.text, actions)'),
  },
  {
    file: 'lib/index.js',
    name: '返回值带上 notes',
    find:
      '\treturn {\n\t\tok: true,\n\t\ttext: picked.text,\n\t\t...picked.image ? { image: picked.image } : {},\n\t\t...acted.action ? { action: acted.action } : {}\n\t};',
    replace:
      '/* ' +
      MARK +
      ':tail */\n\treturn {\n\t\tok: true,\n\t\ttext: picked.text,\n\t\t...picked.image ? { image: picked.image } : {},\n\t\t...acted.action ? { action: acted.action } : {},\n\t\t...(noted.notes.length === 0 ? {} : { memory: noted.notes })\n\t};',
    skipIf: (text) => text.includes(MARK + ':tail'),
  },
  {
    file: 'lib/index.js',
    name: 'capture 带上记忆行',
    find: '\t\t\treplyText: generated.text,',
    replace: '\t\t\treplyText: generated.text + memoryNoteLines(generated.memory),',
    skipIf: (text) => text.includes('memoryNoteLines(generated.memory)'),
  },
  {
    file: 'lib/index.js',
    name: 'wantMemory：解构里带上 canRemember',
    find: '\tconst { llm, sel, system, history, userText, pool, actions, image } = once;',
    replace:
      '\tconst { llm, sel, system, history, userText, pool, actions, image, canRemember } = once;',
    skipIf: (text) => text.includes('actions, image, canRemember } = once;'),
  },
  {
    file: 'lib/index.js',
    name: 'wantMemory：没接收方就不教它写 [记忆:]',
    find:
      '\tconst instruction = memoryInstruction() + (wantImage ? imageInstruction(pool) : "") + (wantAction ? actionInstruction(actions) : "");',
    replace:
      '/* ' +
      MARK +
      ':gate */\n\tconst wantMemory = canRemember !== false;\n\tconst instruction = (wantMemory ? memoryInstruction() : "") + (wantImage ? imageInstruction(pool) : "") + (wantAction ? actionInstruction(actions) : "");',
    skipIf: (text) =>
      text.includes(MARK + ':gate') || text.includes('(wantMemory ? memoryInstruction() : "")'),
  },
  {
    file: 'lib/index.js',
    name: 'wantMemory：generateChat 透传给 generateWith',
    find:
      '\t\t\tpool,\n\t\t\tactions,\n\t\t\timage\n\t\t});\n\t\tif (result.ok) return result;',
    replace:
      '\t\t\tpool,\n\t\t\tactions,\n\t\t\timage,\n\t\t\tcanRemember: input.canRemember\n\t\t});\n\t\tif (result.ok) return result;',
    skipIf: (text) => text.includes('canRemember: input.canRemember'),
  },
  {
    file: 'lib/index.js',
    name: 'wantMemory：chatWithPet 把 canRemember 传进来',
    find:
      '\t\t\tpreferred: configuredModel(found.conf, "chatModel"),\n\t\t\timage\n\t\t});',
    replace:
      '\t\t\tpreferred: configuredModel(found.conf, "chatModel"),\n\t\t\timage,\n\t\t\tcanRemember: prepared.canRemember\n\t\t});',
    skipIf: (text) => text.includes('canRemember: prepared.canRemember'),
  },
);


EDITS.push({
  file: 'lib/index.js',
  name: '记忆标记：兼容 [记忆] 内容 并避免被念出',
  find: "/** MEMORY-PANEL：桌宠自己写长期记忆的通道。没有工具调用，只能靠标记表态：\n * 回复里另起一行写 [记忆:内容]，宿主把标记从气泡里剥掉，内容随本轮 capture 送进记忆插件。\n * 在此之前它只能嘴上说「记上了」——用户看到的「我没权限」就是这么来的。 */\nconst MEM_MARK = /\\[记忆[:：]\\s*([^\\]\\n]+?)\\s*\\]/g;\nfunction extractChatMemory(text) {\n\tif (typeof text !== \"string\" || text === \"\") return { text: \"\", notes: [] };\n\tconst notes = [];\n\tconst body = text\n\t\t.replace(MEM_MARK, (_all, raw) => {\n\t\t\tconst note = String(raw ?? \"\").trim();\n\t\t\tif (note !== \"\" && !notes.includes(note)) notes.push(note);\n\t\t\treturn \"\";\n\t\t})\n\t\t.replace(/\\n{3,}/g, \"\\n\\n\")\n\t\t.trim();\n\treturn { text: body, notes: notes.slice(0, 3).map((note) => note.slice(0, 200)) };\n}\n",
  replace: "/* MEMORY-LEAK-FIX：兼容模型把内部备注写成 [记忆] 内容（无冒号）。 */\n/* MEMORY-LEAK-FIX：模型的备注可能写成 [记忆:内容] / [记忆：内容] 或 [记忆] 内容。\n * 后一种不带冒号，若不在这里剥掉，会被气泡和 TTS 原样念出来；三种都在源头剥离并收集成 note。 */\nconst MEM_MARK = /\\[记忆(?:\\s*[:：]\\s*([^\\]\\n]+?)\\s*\\]|\\s*\\]\\s*[:：]?\\s*([^\\n]+))/g;\nfunction extractChatMemory(text) {\n\tif (typeof text !== \"string\" || text === \"\") return { text: \"\", notes: [] };\n\tconst notes = [];\n\tconst body = text\n\t\t.replace(MEM_MARK, (_all, raw, trailing) => {\n\t\t\tconst note = String(raw ?? trailing ?? \"\").trim();\n\t\t\tif (note !== \"\" && !notes.includes(note)) notes.push(note);\n\t\t\treturn \"\";\n\t\t})\n\t\t.replace(/\\n{3,}/g, \"\\n\\n\")\n\t\t.trim();\n\treturn { text: body, notes: notes.slice(0, 3).map((note) => note.slice(0, 200)) };\n}\n",
  skipIf: (text) => text.includes('MEMORY-LEAK-FIX'),
});

/* ---------------------------------------------------------------- 第三部分（2026-12-18）
 * 新功能用到的宿主侧改动：扩展钩子（碎碎念落短期记忆 + 双宠对话需要调 chatWithPet）、
 * chatWithPet 的 dialogue 模式（不写普通历史、不触发动作，双方短期记忆由对话模块记）。
 * 注意 createHostSetup(ctx) 与 apply(ctx) 是两个作用域，钩子表由 setup 返回的 petExtensions 传给 apply。
 */
EDITS.push(
  {
    file: 'lib/index.js',
    name: '扩展钩子：提供 extensions.register 与 petExtensions',
    find: `\tconst state = new PollStateStore();
\tconst menuRegistry = new MenuRegistry();
\tctx.provide("petApi7340", {
\t\tbalance: {
\t\t\tregister: registerBalanceProvider,
\t\t\tlist: listBalanceProviders
\t\t},
\t\tvoice: {
\t\t\tregister: registerVoiceProvider,
\t\t\tlist: listCatalog
\t\t},
\t\tspeech: {
\t\t\tregister: registerSpeechProvider,
\t\t\tlist: listSpeechCatalog
\t\t},
\t\tmemory: {
\t\t\tregister: registerChatMemoryProvider,
\t\t\tlist: listChatMemoryProviders,
\t\t\tresolve: resolveChatMemoryProvider
\t\t}
\t});`,
    replace: `\t/* ${MARK}:ext-3 */
\tconst state = new PollStateStore();
\tconst menuRegistry = new MenuRegistry();
\tconst petExtensionHooks = new Set();
\tlet petExtensionRuntime = null;
\tconst notifyPetExtensions = (method, payload) => {
\t\tfor (const hooks of petExtensionHooks) {
\t\t\ttry {
\t\t\t\thooks[method]?.(payload);
\t\t\t} catch (error) {
\t\t\t\tlog.warn("[dsh-pet] 扩展钩子 " + method + " 失败：" + (error instanceof Error ? error.message : String(error)));
\t\t\t}
\t\t}
\t};
\tconst petExtensions = {
\t\tnotify: notifyPetExtensions,
\t\tsetRuntime(runtime) {
\t\t\tpetExtensionRuntime = runtime;
\t\t\tfor (const hooks of [...petExtensionHooks]) {
\t\t\t\ttry {
\t\t\t\t\thooks.onReady?.(runtime);
\t\t\t\t} catch (error) {
\t\t\t\t\tlog.warn("[dsh-pet] 扩展钩子 onReady 失败：" + (error instanceof Error ? error.message : String(error)));
\t\t\t\t}
\t\t\t}
\t\t}
\t};
\tctx.provide("petApi7340", {
\t\tbalance: {
\t\t\tregister: registerBalanceProvider,
\t\t\tlist: listBalanceProviders
\t\t},
\t\tvoice: {
\t\t\tregister: registerVoiceProvider,
\t\t\tlist: listCatalog
\t\t},
\t\tspeech: {
\t\t\tregister: registerSpeechProvider,
\t\t\tlist: listSpeechCatalog
\t\t},
\t\tmemory: {
\t\t\tregister: registerChatMemoryProvider,
\t\t\tlist: listChatMemoryProviders,
\t\t\tresolve: resolveChatMemoryProvider
\t\t},
\t\textensions: {
\t\t\tregister(hooks) {
\t\t\t\tif (!hooks || typeof hooks !== "object") throw new TypeError("dsh-pet extension hooks must be an object");
\t\t\t\tpetExtensionHooks.add(hooks);
\t\t\t\tif (petExtensionRuntime !== null) {
\t\t\t\t\tqueueMicrotask(() => {
\t\t\t\t\t\ttry {
\t\t\t\t\t\t\thooks.onReady?.(petExtensionRuntime);
\t\t\t\t\t\t} catch (error) {
\t\t\t\t\t\t\tlog.warn("[dsh-pet] 扩展钩子 onReady 失败：" + (error instanceof Error ? error.message : String(error)));
\t\t\t\t\t\t}
\t\t\t\t\t});
\t\t\t\t}
\t\t\t\treturn () => { petExtensionHooks.delete(hooks); };
\t\t\t}
\t\t}
\t});`,
    skipIf: (text) => text.includes('const petExtensions = {'),
  },
  {
    file: 'lib/index.js',
    name: '扩展钩子：createHostSetup 返回 petExtensions',
    find: `\t\tEXTERNAL_WORK_SESSION,
\t\tnextExternalWorkSeq
\t};
}

//#endregion
//#region src/host/fetch-json.ts`,
    replace: `\t\tEXTERNAL_WORK_SESSION,
\t\tnextExternalWorkSeq,
\t\tpetExtensions
\t};
}

//#endregion
//#region src/host/fetch-json.ts`,
    skipIf: (text) => /nextExternalWorkSeq,\r?\n\t\tpetExtensions/.test(text),
  },
  {
    file: 'lib/index.js',
    name: '扩展钩子：apply 解构 petExtensions',
    find: '\tconst { userRoot, log, configPaths, thumbUserRoot, memeDirsFor, standaloneAiPolicy, standaloneAiBalance, state, playback, workStatus, EXTERNAL_WORK_SESSION, nextExternalWorkSeq } = setup;',
    replace: '\tconst { userRoot, log, configPaths, thumbUserRoot, memeDirsFor, standaloneAiPolicy, standaloneAiBalance, state, playback, workStatus, EXTERNAL_WORK_SESSION, nextExternalWorkSeq, petExtensions } = setup;',
    skipIf: (text) => text.includes('nextExternalWorkSeq, petExtensions } = setup;'),
  },
  {
    file: 'lib/index.js',
    name: '扩展钩子：碎碎念生成成功后通知',
    find: `\t\tlog.info(\`[dsh-pet] 碎碎念生成成功 pet=\${petId}，\${result.text.length} 字\` + (result.image ? \`，配图=\${result.image}\` : ""));
\t\treturn {`,
    replace: `\t\tlog.info(\`[dsh-pet] 碎碎念生成成功 pet=\${petId}，\${result.text.length} 字\` + (result.image ? \`，配图=\${result.image}\` : ""));
\t\tconst whisperEvent = { petId, text: result.text, kind, ts: Date.now() };
\t\tglobalThis[Symbol.for("dsh-pet.longterm-memory.whisper")]?.(whisperEvent);
\t\treturn {`,
    skipIf: (text) => text.includes('globalThis[Symbol.for("dsh-pet.longterm-memory.whisper")]?.(whisperEvent);'),
  },
  {
    file: 'lib/index.js',
    name: '对话模式：不触发动作',
    find: '\t\t\tactions: options.silent ? [] : actions,',
    replace: '\t\t\tactions: options.silent || options.dialogue === true ? [] : actions,',
    skipIf: (text) => text.includes('options.silent || options.dialogue === true ? [] : actions'),
  },
  {
    file: 'lib/index.js',
    name: '对话模式：不写普通对话历史/不捕获',
    find: `\t\tconst now = Date.now();
\t\tconst persisted = await writeTurn({
\t\t\tpetId,
\t\t\tentryKey: found.entry,
\t\t\ttext,
\t\t\treply: {
\t\t\t\ttext: generated.text,
\t\t\t\t...generated.image !== void 0 ? { image: generated.image } : {},
\t\t\t\t...generated.action !== void 0 ? { action: generated.action } : {}
\t\t\t},
\t\t\t...image === void 0 ? {} : { image },
\t\t\tts: now,
\t\t\tepochAtStart
\t\t});
\t\tif (persisted) captureTurn(provider, {
\t\t\tpetId,
\t\t\tuserText: text,
\t\t\treplyText: generated.text + memoryNoteLines(generated.memory),
\t\t\tts: now,
\t\t\t...generated.action !== void 0 ? { action: generated.action } : {},
\t\t\t...generated.image !== void 0 ? { image: generated.image } : {}
\t\t});
\t\telse log.info("[dsh-pet] 生成期间历史被删除，跳过写回与接收 pet=" + petId);`,
    replace: `\t\tconst now = Date.now();
\t\tif (options.dialogue !== true) {
\t\t\tconst persisted = await writeTurn({
\t\t\t\tpetId,
\t\t\t\tentryKey: found.entry,
\t\t\t\ttext,
\t\t\t\treply: {
\t\t\t\t\ttext: generated.text,
\t\t\t\t\t...generated.image !== void 0 ? { image: generated.image } : {},
\t\t\t\t\t...generated.action !== void 0 ? { action: generated.action } : {}
\t\t\t\t},
\t\t\t\t...image === void 0 ? {} : { image },
\t\t\t\tts: now,
\t\t\t\tepochAtStart
\t\t\t});
\t\t\tif (persisted) captureTurn(provider, {
\t\t\t\tpetId,
\t\t\t\tuserText: text,
\t\t\t\treplyText: generated.text + memoryNoteLines(generated.memory),
\t\t\t\tts: now,
\t\t\t\t...generated.action !== void 0 ? { action: generated.action } : {},
\t\t\t\t...generated.image !== void 0 ? { image: generated.image } : {}
\t\t\t});
\t\t\telse log.info("[dsh-pet] 生成期间历史被删除，跳过写回与接收 pet=" + petId);
\t\t}`,
    skipIf: (text) => text.includes('if (options.dialogue !== true) {'),
  },
  {
    file: 'lib/index.js',
    name: '对话模式：不播动作',
    find: '\t\tif (!options.silent && generated.action !== void 0) {',
    replace: '\t\tif (!options.silent && options.dialogue !== true && generated.action !== void 0) {',
    skipIf: (text) => text.includes('options.silent && options.dialogue !== true && generated.action !== void 0'),
  },
  {
    file: 'lib/index.js',
    name: '扩展钩子：chatMemory 就绪后交给 setup 的钩子表',
    find: `\tconst { lastWhisperAt, publishWhisper, publishSleepTalk, chatWithPet, getActivePetId, setActivePetId } = chatMemory;

/* BEGIN fish QQ group */`,
    replace: `\tconst { lastWhisperAt, publishWhisper, publishSleepTalk, chatWithPet, getActivePetId, setActivePetId } = chatMemory;
\tpetExtensions.setRuntime({ chatWithPet });

/* BEGIN fish QQ group */`,
    skipIf: (text) => text.includes('petExtensions.setRuntime({ chatWithPet });'),
  },
  {
    file: 'runtime/electron-helper/events.js',
    name: '语音播完回传插件（双桌宠对话等待 TTS）',
    find: `  S.subscribeVoiceUtterance((event) => {
    // 状态机只认 hold/release，语音给的是 start/end：翻译与网页端共用同一份，别再各写一遍。
    const hold = S.utteranceToHold(event);
    for (const s of sprites) if (s.whisperText === event.text) s.applyWhisperHold(hold);
  });`,
    replace: `  S.subscribeVoiceUtterance((event) => {
    // 状态机只认 hold/release，语音给的是 start/end：翻译与网页端共用同一份，别再各写一遍。
    const hold = S.utteranceToHold(event);
    for (const s of sprites) if (s.whisperText === event.text) s.applyWhisperHold(hold);
    // VOICE-WAIT：把本窗口这只宠物的 start/end 回报给记忆插件（7357），双桌宠对话据此等语音播完再进下一轮。
    // no-cors + text/plain 是简单请求，不触发预检；插件没开时静默忽略。
    if ((event.kind === 'start' || event.kind === 'end') && sprites.length > 0 && sprites[0].pet) {
      try {
        const petId = sprites[0].pet.id;
        void fetch('http://127.0.0.1:7357/voice-event', {
          method: 'POST',
          mode: 'no-cors',
          headers: { 'content-type': 'text/plain' },
          body: JSON.stringify({ petId: String(petId), kind: event.kind, text: String(event.text ?? ''), seq: event.seq }),
        }).catch(() => {});
      } catch {
        /* 回传失败不影响语音播放 */
      }
    }
  });`,
    skipIf: (text) => text.includes('VOICE-WAIT'),
  },
);

main();
