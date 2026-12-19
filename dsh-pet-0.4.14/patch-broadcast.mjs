#!/usr/bin/env node
/**
 * 小喇叭界面补丁（随 pet-longterm-memory 分发的自包含版本）：把同目录素材
 * _broadcast_ui.js 同步到 dsh-pet 的 shared-core.js，并让 sprite/menu.js 传递桌宠命中矩形。
 * 参数：--pet <dsh-pet 目录>（可选，默认当前用户的 desktop profile）。
 *
 * 用法：
 *   node patch-broadcast-compact.mjs           应用（幂等，首次写入 .before-broadcast-compact.bak）
 *   node patch-broadcast-compact.mjs --check   只检查是否已同步
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.join(here, '_broadcast_ui.js'), 'utf8').trimEnd();
const petArg = process.argv.indexOf('--pet');
const petDir = petArg > 0 ? path.resolve(process.argv[petArg + 1]) : path.join(os.homedir(), '.dsh', 'profiles', 'desktop', 'node_modules', 'dsh-pet');
const helper = path.join(petDir, 'runtime', 'electron-helper');
const sharedPath = path.join(helper, 'shared-core.js');
const menuPath = path.join(helper, 'sprite', 'menu.js');
const checkOnly = process.argv.includes('--check');

let shared = fs.readFileSync(sharedPath, 'utf8');
let menu = fs.readFileSync(menuPath, 'utf8');
const menuFind = '    const m = S.mountBroadcastDialog({\n      petId: this.pet.id,';
const menuReplace =
  '    const m = S.mountBroadcastDialog({\n      petId: this.pet.id,\n      getCharacterRect: () => this.hit.getBoundingClientRect(),';
const menuAlready = menu.includes('getCharacterRect: () => this.hit.getBoundingClientRect(),');
const start = shared.indexOf('/**\n * 小喇叭的避让排版') >= 0 ? shared.indexOf('/**\n * 小喇叭的避让排版') : shared.indexOf('/**\n * 「小喇叭」桌面弹窗');
const end = start >= 0 ? shared.indexOf('exports.mountChatDialog = mountChatDialog', start) : -1;
const sharedAlready = start >= 0 && end > start && shared.slice(start, end).trimEnd() === source && shared.includes('exports.placeBroadcastDialog = placeBroadcastDialog');

if (checkOnly) {
  console.log(`shared-core 紧凑避让小窗: ${sharedAlready ? '已同步' : '未同步'}`);
  console.log(`menu 传递命中矩形: ${menuAlready ? '已同步' : '未同步'}`);
  process.exit(sharedAlready && menuAlready ? 0 : 1);
}

if (!sharedAlready) {
  if (start < 0 || end < 0) throw new Error('shared-core.js 找不到小喇叭函数边界，补丁已中止');
  shared = shared.slice(0, start) + source + '\n\n' + shared.slice(end);
}
if (!shared.includes('exports.placeBroadcastDialog = placeBroadcastDialog')) {
  const anchor = 'exports.mountBroadcastDialog = mountBroadcastDialog\n';
  if (!shared.includes(anchor)) throw new Error('shared-core.js 找不到 exports.mountBroadcastDialog');
  shared = shared.replace(anchor, anchor + 'exports.placeBroadcastDialog = placeBroadcastDialog\n');
}
if (!menuAlready) {
  if (menu.split(menuFind).length !== 2) throw new Error('menu.js 小喇叭挂载点数量异常，补丁已中止');
  menu = menu.replace(menuFind, menuReplace);
}

if (!sharedAlready) {
  const bak = sharedPath + '.before-broadcast-image.bak';
  if (!fs.existsSync(bak)) fs.copyFileSync(sharedPath, bak);
  fs.writeFileSync(sharedPath, shared, 'utf8');
}
if (!menuAlready) {
  const bak = menuPath + '.before-broadcast-compact.bak';
  if (!fs.existsSync(bak)) fs.copyFileSync(menuPath, bak);
  fs.writeFileSync(menuPath, menu, 'utf8');
}
console.log(`shared-core: ${sharedAlready ? '已是最新素材' : '已更新'}；menu: ${menuAlready ? '已是新版' : '已更新'}`);
console.log(`备份: ${path.basename(sharedPath)}.before-broadcast-image.bak（菜单改动前另有 .before-broadcast-compact.bak）`);
