/**
 * 小喇叭发图片：校验图片入参、同一份附件引用传给两只桌宠、双份短期记忆、无图回归、HTTP 入口及界面接线。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBroadcastManager, createStore, parseBroadcastImage, startServer } from '../index.js';

const dir = mkdtempSync(join(tmpdir(), 'pet-broadcast-image-'));
const configFile = join(dir, 'main-config.jsonc');
writeFileSync(configFile, JSON.stringify({
  voiceEnabled: false,
  pets: [{ id: 'main', name: '大肥鱼', display: 'desktop' }, { id: 'pet-2', name: '小肥鱼', display: 'desktop' }],
}), 'utf8');
process.env.DSH_PET_MAIN_CONFIG = configFile;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(fn, timeoutMs = 3000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (fn()) return true;
    await sleep(5);
  }
  return false;
}
let failures = 0;
const out = [];
async function check(name, fn) {
  try {
    await fn();
    out.push('  ✓ ' + name);
  } catch (error) {
    failures += 1;
    out.push('  ✗ ' + name + '\n      ' + (error?.stack ?? error));
  }
}
const newStore = (tag) => {
  const store = createStore({ file: join(dir, `${tag}.json`), limit: 5, dialogLimit: 50, maxTextChars: 600 });
  store.load();
  return store;
};
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+X3XhWQAAAABJRU5ErkJggg==', 'base64');
const DATA = PNG.toString('base64');
const PREVIEW = 'data:image/png;base64,' + DATA;
const attachment = () => ({ mediaType: 'image/png', data: DATA, previewUrl: PREVIEW });
function fakePet(replies) {
  const calls = [];
  const chat = async (petId, text, image, options) => {
    calls.push({ petId, text, image, options });
    const next = replies[Math.min(calls.length - 1, replies.length - 1)];
    return { ok: true, text: typeof next === 'function' ? next(calls.length - 1, petId) : next };
  };
  return { calls, chat };
}

await check('图片入参：四种类型可用；空图、坏 base64、非支持类型、超大和不安全预览被拒绝或丢弃', () => {
  for (const mediaType of ['image/png', 'image/jpeg', 'image/webp', 'image/gif']) {
    const parsed = parseBroadcastImage({ mediaType, data: DATA, previewUrl: PREVIEW });
    assert.equal(parsed.mediaType, mediaType);
    assert.deepEqual([...parsed.bytes], [...PNG]);
    assert.equal(parsed.previewUrl, PREVIEW);
  }
  assert.equal(parseBroadcastImage(undefined), null);
  assert.equal(parseBroadcastImage(null), null);
  assert.throws(() => parseBroadcastImage([]), /图片参数不对/);
  assert.throws(() => parseBroadcastImage({ mediaType: 'image/svg+xml', data: DATA }), /只支持/);
  assert.throws(() => parseBroadcastImage({ mediaType: 'image/png', data: '' }), /图片内容为空/);
  assert.throws(() => parseBroadcastImage({ mediaType: 'image/png', data: 'not-base64!!' }), /图片数据不完整/);
  assert.throws(() => parseBroadcastImage({ mediaType: 'image/png', data: DATA.slice(0, -1) }), /图片数据不完整/);
  assert.throws(() => parseBroadcastImage({ mediaType: 'image/png', data: 'A'.repeat(7000002) }), /图片太大/);
  const hostile = parseBroadcastImage({ mediaType: 'image/png', data: DATA, previewUrl: 'data:image/png;base64,AAAA" onerror="x' });
  assert.equal(hostile.previewUrl, null, '预览只接受纯 base64 data URL，且可省略');
});

await check('带图带文字：先校验并保存一次附件 → 同一 ref 依次给两只桌宠；气泡与双方短期记忆一致，不写长期事实', async () => {
  const store = newStore('with-caption');
  const pet = fakePet(['大肥鱼：主人发来的小图好可爱。', '小肥鱼：我看到了！像一颗小星星。']);
  const saved = [];
  const ref = { id: 'att-test-1', mediaType: 'image/png' };
  const mgr = createBroadcastManager({
    store, logger: null, getChatWithPet: () => pet.chat,
    saveImageAttachment: async (input) => { saved.push(input); return ref; },
  });
  const initial = mgr.start({ petId: 'main', text: '你们看看这张图', attachment: attachment() });
  assert.equal(initial.status, 'running');
  assert.equal(initial.messages.length, 1);
  assert.equal(initial.messages[0].text, '[图片] 你们看看这张图');
  assert.equal(initial.messages[0].image.mediaType, 'image/png');
  assert.equal(initial.messages[0].image.previewUrl, PREVIEW);
  assert.equal(await until(() => !mgr.active()), true);
  const done = mgr.snapshot();
  assert.equal(done.status, 'done');
  assert.deepEqual(done.messages.map((m) => m.text), ['[图片] 你们看看这张图', '主人发来的小图好可爱。', '我看到了！像一颗小星星。']);
  assert.equal(done.messages[0].image.previewUrl, PREVIEW, '用户气泡仍带预览，桌宠回复不带图');
  assert.equal(done.messages[1].image, undefined);
  assert.equal(saved.length, 1, '附件只存一份，供两只桌宠共用');
  assert.equal(saved[0].mediaType, 'image/png');
  assert.ok(saved[0].bytes instanceof Uint8Array);
  assert.deepEqual([...saved[0].bytes], [...PNG]);
  assert.deepEqual(pet.calls.map((c) => c.petId), ['main', 'pet-2']);
  assert.ok(pet.calls.every((c) => c.image === ref), '两只桌宠收到同一个附件引用');
  assert.ok(pet.calls.every((c) => c.options?.dialogue === true));
  assert.match(pet.calls[0].text, /主人：\[图片\] 你们看看这张图/);
  assert.match(pet.calls[0].text, /请以大肥鱼的身份直接回应用户/);
  assert.match(pet.calls[1].text, /大肥鱼：主人发来的小图好可爱/);
  for (const id of ['main', 'pet-2']) {
    const scope = store.findScopeByTitle('dsh-pet:' + id).scope_id;
    const dialogs = store.list({ pool: 'dialogs', scopeId: scope, limit: 50 }).map((x) => x.text).reverse();
    assert.deepEqual(dialogs, ['用户：[图片] 你们看看这张图', '大肥鱼：主人发来的小图好可爱。', '小肥鱼：我看到了！像一颗小星星。']);
    assert.equal(store.list({ pool: 'facts', scopeId: scope }).length, 0);
  }
  assert.equal(store.permanentCount(), 0);
});

await check('纯图片：无需配文，提示词告诉桌宠看图回应，题注不会误用上一条文字', async () => {
  const store = newStore('image-only');
  const pet = fakePet(['大肥鱼：看到了，是一张小图。', '小肥鱼：我也看到啦。']);
  const ref = { id: 'att-test-2' };
  const mgr = createBroadcastManager({ store, logger: null, getChatWithPet: () => pet.chat, saveImageAttachment: async () => ref });
  const s = mgr.start({ text: '   ', image: { mediaType: 'image/png', data: DATA } });
  assert.equal(s.messages[0].text, '[图片]');
  assert.equal(s.messages[0].image.previewUrl, undefined);
  assert.equal(await until(() => !mgr.active()), true);
  assert.ok(pet.calls.every((c) => c.image === ref));
  assert.ok(pet.calls.every((c) => c.text.includes('主人发来了一张图片，请看着图片回应。')));
  assert.ok(pet.calls.every((c) => c.text.includes('主人：[图片]')));
  assert.equal(mgr.snapshot().status, 'done');
});

await check('无图旧用法保持：chat 第三个参数仍是 undefined，不调用附件保存', async () => {
  const store = newStore('text-only');
  const pet = fakePet(['大肥鱼：收到。', '小肥鱼：收到啦。']);
  let saves = 0;
  const mgr = createBroadcastManager({ store, logger: null, getChatWithPet: () => pet.chat, saveImageAttachment: async () => { saves += 1; return {}; } });
  mgr.start({ text: '只是文字' });
  assert.equal(await until(() => !mgr.active()), true);
  assert.equal(saves, 0);
  assert.ok(pet.calls.every((c) => c.image === undefined));
  assert.equal(mgr.snapshot().messages[0].text, '只是文字');
});

await check('失败路径：坏图在入队前 400；附件服务缺失或抛错时这场进入 error、不调桌宠、可再次发起', async () => {
  const store = newStore('failures');
  const pet = fakePet(['大肥鱼：好了。', '小肥鱼：好了。']);
  const mgr = createBroadcastManager({ store, logger: null, getChatWithPet: () => pet.chat });
  assert.throws(() => mgr.start({ text: '坏图', attachment: { mediaType: 'image/png', data: '坏' } }), (e) => e.status === 400);
  assert.equal(mgr.snapshot().status, 'idle');
  mgr.start({ text: '有图', attachment: attachment() });
  assert.equal(await until(() => !mgr.active()), true);
  assert.equal(mgr.snapshot().status, 'error');
  assert.match(mgr.snapshot().error, /图片发送服务未就绪/);
  assert.equal(pet.calls.length, 0);

  const denied = createBroadcastManager({ store, logger: null, getChatWithPet: () => pet.chat, saveImageAttachment: async () => { throw new Error('磁盘满'); } });
  denied.start({ attachment: attachment() });
  assert.equal(await until(() => !denied.active()), true);
  assert.equal(denied.snapshot().status, 'error');
  assert.match(denied.snapshot().error, /磁盘满/);
  assert.equal(pet.calls.length, 0);
});

await check('HTTP /broadcast：需要面板口令；接受图片 JSON，附件的 bytes/mediaType 交给宿主 sink；缺媒体时返回 400/503', async () => {
  const store = newStore('http');
  const pet = fakePet(['大肥鱼：图收到啦。', '小肥鱼：我也收到啦。']);
  const saved = [];
  let sink = { saveImages: async (items) => { saved.push(items); return [{ id: 'saved-ref' }]; } };
  const server = await startServer({
    store, host: '127.0.0.1', port: 0, token: '', captureDialogs: true, recallLimit: 3, logger: null,
    getChatWithPet: () => pet.chat, uiKey: 'ui-image-key', getAttachmentSink: () => sink,
  });
  const headers = { 'content-type': 'application/json', 'x-petmem-ui': 'ui-image-key' };
  try {
    let res = await fetch(server.url + '/broadcast', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ attachment: attachment() }) });
    assert.equal(res.status, 403);
    res = await fetch(server.url + '/broadcast', { method: 'POST', headers, body: JSON.stringify({ text: '看图', attachment: { mediaType: 'text/plain', data: DATA } }) });
    assert.equal(res.status, 400);
    res = await fetch(server.url + '/broadcast', { method: 'POST', headers, body: JSON.stringify({ text: '看图', attachment: attachment() }) });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).status, 'running');
    for (let i = 0; i < 200; i += 1) {
      const status = (await (await fetch(server.url + '/broadcast')).json()).status;
      if (status !== 'running' && status !== 'stopping') break;
      await sleep(10);
    }
    const done = await (await fetch(server.url + '/broadcast')).json();
    assert.equal(done.status, 'done');
    assert.equal(saved.length, 1);
    assert.equal(saved[0].length, 1);
    assert.equal(saved[0][0].mediaType, 'image/png');
    assert.deepEqual([...saved[0][0].data], [...PNG]);
    assert.ok(pet.calls.every((c) => c.image?.id === 'saved-ref'));
    sink = null;
    res = await fetch(server.url + '/broadcast', { method: 'POST', headers, body: JSON.stringify({ attachment: attachment() }) });
    assert.equal(res.status, 200);
    for (let i = 0; i < 200 && ['running', 'stopping'].includes((await (await fetch(server.url + '/broadcast')).json()).status); i += 1) await sleep(10);
    const failed = await (await fetch(server.url + '/broadcast')).json();
    assert.equal(failed.status, 'error');
    assert.match(failed.error, /没有可用的图片附件服务/);
  } finally {
    await server.close();
  }
});

rmSync(dir, { recursive: true, force: true });
process.stdout.write(out.join('\n') + '\n');
if (failures > 0) {
  console.error(`\nFAILED ${failures} 组`);
  process.exit(1);
}
console.log('\nok: 小喇叭图片全部通过');
