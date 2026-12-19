/**
 * 验收：主人对某只桌宠说「你自己去和它说」这类指令后，
 * 该桌宠先把自己的回复说完，再主动向另一只桌宠发起一段会自然结束的对话。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  capturedReplyForVoice,
  collectRelayContext,
  createDialogueManager,
  createStore,
  createVoiceGate,
  detectRelayDirective,
  parseCapturedTurn,
  startServer,
} from '../index.js';

const dir = mkdtempSync(join(tmpdir(), 'pet-memory-directive-'));
const configFile = join(dir, 'main-config.jsonc');
writeFileSync(
  configFile,
  JSON.stringify({
    voiceEnabled: true,
    pets: [
      { id: 'main', name: '大肥鱼', display: 'desktop' },
      { id: 'pet-2', name: '小肥鱼', display: 'desktop' },
    ],
  }),
  'utf8',
);
process.env.DSH_PET_MAIN_CONFIG = configFile;
const profiles = [{ id: 'main', name: '大肥鱼' }, { id: 'pet-2', name: '小肥鱼' }];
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
  const store = createStore({ file: join(dir, `${tag}.json`), limit: 20, dialogLimit: 100, maxTextChars: 800 });
  store.load();
  return store;
};
const fake = (replies) => {
  const calls = [];
  const chat = async (petId, prompt, image, options) => {
    calls.push({ petId, prompt, options });
    const next = replies[Math.min(calls.length - 1, replies.length - 1)];
    return { ok: true, text: typeof next === 'function' ? next(calls.length - 1, petId) : next };
  };
  return { calls, chat };
};

await check('指令识别：常见祈使说法命中；询问句/无关句不误触；可带转达内容', () => {
  const opts = { profiles, currentPetId: 'main' };
  for (const text of [
    '你自己去和它说',
    '你自己去跟它说。',
    '你去和它说一声吧',
    '你可以自己去跟它聊聊',
    '你自己去和小肥鱼说',
    '你自己去告诉它',
    '你自己去跟它说说话吧',
    '你自己去和它说，好吗？',
  ]) {
    assert.ok(detectRelayDirective(text, opts), `应识别：${text}`);
  }
  assert.equal(detectRelayDirective('你能自己去和它说吗', opts), null);
  assert.equal(detectRelayDirective('你可以自己去和它说吗？', opts), null);
  assert.equal(detectRelayDirective('你自己去和它说什么？', opts), null);
  assert.equal(detectRelayDirective('我自己去和它说', opts), null);
  assert.equal(detectRelayDirective('主人说让你去和它玩', opts), null);
  assert.equal(detectRelayDirective('你去和它玩吧', opts), null);
  assert.equal(detectRelayDirective('它自己去和别的小朋友说', opts), null);
  const hit = detectRelayDirective('你自己去和它说，今晚一起吃火锅吧', opts);
  assert.equal(hit.topic, '今晚一起吃火锅吧');
  assert.equal(detectRelayDirective('你自己去和它说清楚', opts).topic, '');
  assert.equal(detectRelayDirective('你自己去和小肥鱼说一声', opts).topic, '');
});

await check('抓取文本解析与语音匹配文本：记忆备注行不参与等语音', () => {
  const turn = parseCapturedTurn('用户：你自己去和它说\r\n宠物：好呀，我这就去。\r\n记忆：主人让我去问小肥鱼。');
  assert.equal(turn.userText, '你自己去和它说');
  assert.equal(capturedReplyForVoice(turn.replyText), '好呀，我这就去。');
  assert.equal(parseCapturedTurn('没有分隔'), null);
});

await check('directive 对话：由被吩咐的桌宠先说、带指令/上下文、自然结束、双方短期各记一句，不写长期', async () => {
  const s = newStore('directive-manager');
  s.ensureScope({ title: 'dsh-pet:main' });
  s.addDialog({ text: '用户：今晚吃什么？\n宠物：我想吃火锅。', scopeId: s.findScopeByTitle('dsh-pet:main').scope_id, sourceId: 'before-1' });
  const mainScope = s.findScopeByTitle('dsh-pet:main').scope_id;
  const context = collectRelayContext(s, mainScope);
  assert.match(context, /我想吃火锅/);
  const a = fake([
    '大肥鱼：主人让我来问你，今晚要不要一起吃火锅。',
    '小肥鱼：好呀好呀，我要吃嫩牛肉和虾滑。',
    '[[END]]',
  ]);
  const mgr = createDialogueManager({
    store: s,
    logger: null,
    getChatWithPet: () => a.chat,
    isVoiceEnabled: () => false,
  });
  const run = mgr.start({ first: 'main', second: 'pet-2', mode: 'directive', directive: '你自己去和它说，今晚一起吃火锅', topic: '今晚一起吃火锅', context });
  assert.equal(run.status, 'running');
  assert.equal(run.mode, 'directive');
  assert.equal(run.askedBy, 'user-directive');
  assert.equal(await until(() => !mgr.active()), true);
  const done = mgr.snapshot();
  assert.equal(done.status, 'done');
  assert.equal(done.endReason, 'natural');
  assert.deepEqual(done.messages.map((m) => m.speakerId), ['main', 'pet-2']);
  assert.equal(a.calls.length, 3);
  assert.match(a.calls[0].prompt, /你自己去和它说，今晚一起吃火锅/, '第一只拿到原指令');
  assert.match(a.calls[0].prompt, /今晚一起吃火锅/, '第一只拿到重点/转达内容');
  assert.match(a.calls[0].prompt, /我想吃火锅/, '第一只带着指令前的上下文去说');
  assert.match(a.calls[0].prompt, /主动去对.*小肥鱼.*说/, '第一只主动对另一只说');
  assert.equal(a.calls[0].petId, 'main');
  assert.ok(a.calls.every((c) => c.options?.dialogue === true));
  assert.match(a.calls[2].prompt, /\[\[END\]\]/, '也有自然收尾暗号');
  const pet2Scope = s.findScopeByTitle('dsh-pet:pet-2').scope_id;
  assert.equal(s.counts(mainScope).dialogs, 3, '指令前记录 + 双方各一句，共 3 条在 main');
  assert.equal(s.counts(pet2Scope).dialogs, 2, '双方各一句在 pet-2');
  assert.equal(s.counts(mainScope).facts + s.counts(pet2Scope).facts, 0, '对话不抽长期事实');
  assert.equal(s.permanentCount(), 0, '对话不碰永久记忆');
});

await check('HTTP capture：普通回复语音播完前不抢话；voice-event end 后自动开 directive；duplicate 不重启；非指令不误触', async () => {
  const s = newStore('directive-http');
  const mainScope = s.ensureScope({ title: 'dsh-pet:main' });
  const pet2Scope = s.ensureScope({ title: 'dsh-pet:pet-2' });
  s.addDialog({ text: '用户：周末去哪玩？\n宠物：要不去爬山？', scopeId: mainScope.scope_id, sourceId: 'older' });
  const gate = createVoiceGate({ startGraceMs: 150 });
  const replyNormal = '好呀，我这就去问问小肥鱼。';
  const replies = [
    '大肥鱼：主人问周末要不要一起去爬山，你想去吗？',
    '小肥鱼：好呀，那就一起去爬山看日出！',
    '[[END]]',
  ];
  const a = fake(replies);
  const server = await startServer({
    store: s,
    host: '127.0.0.1',
    port: 0,
    token: '',
    captureDialogs: true,
    recallLimit: 3,
    logger: null,
    getChatWithPet: () => a.chat,
    uiKey: 'test-ui-key',
    voiceGate: gate,
  });
  const base = server.url;
  const post = async (path, body) =>
    fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    // 普通回复的语音先开始，但还没结束。
    await post('/voice-event', { petId: 'main', kind: 'start', text: replyNormal, seq: 1 });
    let res = await post('/v1/sources/content', {
      scope_id: mainScope.scope_id,
      source_id: 'turn-directive',
      content: `用户：你自己去和它说\n宠物：${replyNormal}\n记忆：主人要我亲自去问小肥鱼周末爬不爬山`,
    });
    assert.equal(res.status, 202);
    const captured = await res.json();
    assert.equal(captured.accepted, true);
    assert.equal(captured.remembered.length, 1, '长期记忆仍正常抽「记忆：」备注');
    assert.equal(captured.directive?.status, 'queued');
    assert.deepEqual(captured.directive.target, { id: 'pet-2', name: '小肥鱼' });
    await sleep(350);
    let snap = await (await fetch(base + '/dialogue')).json();
    assert.equal(snap.status, 'idle', '普通回复语音还在播，不急着开问');
    assert.equal(a.calls.length, 0, '没开始生成下一句');
    // 普通回复的语音播完，才轮到这只桌宠主动开场。
    await post('/voice-event', { petId: 'main', kind: 'end', text: replyNormal, seq: 1 });
    assert.equal(await until(() => a.calls.length >= 1, 1500), true);
    snap = await (await fetch(base + '/dialogue')).json();
    assert.equal(snap.mode, 'directive', 'running 时是 directive 模式');
    assert.equal(snap.first.id, 'main');
    assert.equal(snap.second.id, 'pet-2');
    // 自动对话的语音事件照常放行到自然结束。
    await post('/voice-event', { petId: 'main', kind: 'start', text: replies[0], seq: 2 });
    await post('/voice-event', { petId: 'main', kind: 'end', text: replies[0], seq: 2 });
    await post('/voice-event', { petId: 'pet-2', kind: 'start', text: replies[1], seq: 1 });
    await post('/voice-event', { petId: 'pet-2', kind: 'end', text: replies[1], seq: 1 });
    assert.equal(await until(() => a.calls.length >= 3, 2000), true);
    await post('/voice-event', { petId: 'main', kind: 'start', text: '[[END]]', seq: 3 });
    await post('/voice-event', { petId: 'main', kind: 'end', text: '[[END]]', seq: 3 });
    assert.equal(await until(() => snapReturned(), 1500), true);
    async function snapReturned() {
      const cur = await (await fetch(base + '/dialogue')).json();
      return cur.status === 'done';
    }
    snap = await (await fetch(base + '/dialogue')).json();
    assert.equal(snap.endReason, 'natural');
    assert.match(a.calls[0].prompt, /你自己去和它说/);
    assert.match(a.calls[0].prompt, /要不去爬山/, '上下文跟着指令进入第一只的开场提示');
    assert.deepEqual(snap.messages.map((m) => m.text), ['主人问周末要不要一起去爬山，你想去吗？', '好呀，那就一起去爬山看日出！']);
    // 同一 source_id 重放：duplicate，不再触发。
    res = await post('/v1/sources/content', {
      scope_id: mainScope.scope_id,
      source_id: 'turn-directive',
      content: `用户：你自己去和它说\n宠物：${replyNormal}`,
    });
    const dup = await res.json();
    assert.equal(dup.duplicate, true);
    assert.equal(dup.directive, undefined);
    // 普通聊天不触发。
    res = await post('/v1/sources/content', { scope_id: mainScope.scope_id, source_id: 'turn-normal', content: '用户：今天天气不错\n宠物：是呀。' });
    const normal = await res.json();
    assert.equal(normal.directive, undefined);
    // 已经念完的普通回复：第三条指令立即开问，不必白等。
    const callsBefore = a.calls.length;
    await post('/voice-event', { petId: 'main', kind: 'start', text: '马上就去。', seq: 4 });
    await post('/voice-event', { petId: 'main', kind: 'end', text: '马上就去。', seq: 4 });
    res = await post('/v1/sources/content', { scope_id: mainScope.scope_id, source_id: 'turn-directive-2', content: '用户：你自己去和它说\n宠物：马上就去。' });
    assert.equal((await res.json()).directive?.status, 'queued');
    assert.equal(await until(() => a.calls.length > callsBefore, 500), true, '语音已结束时不再等 6 秒仍未见 start');
    // 收尾：停掉第三场，避免影响测试进程退出。
    await post('/dialogue/stop', {});
    assert.ok(pet2Scope.scope_id);
  } finally {
    await server.close();
  }
});

rmSync(dir, { recursive: true, force: true });
process.stdout.write(out.join('\n') + '\n');
if (failures > 0) {
  console.error(`\nFAILED ${failures} 组`);
  process.exitCode = 1;
} else {
  console.log('\n全部通过（directive-relay）');
}
