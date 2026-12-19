/**
 * 记忆面板：`GET /` 直接打开，也可以在桌宠的「查看记忆」里以独立窗口/浮层打开。
 *
 * 两个界面：短期记忆（对话池，桌宠每轮自动捕获）与长期记忆（事实池，明确要求记住的条目）。
 * 桌宠那侧没有「记忆列表」界面（只暴露 /memory/providers），能看的地方就是这里。
 * 零依赖、同源 fetch；页面用 hash 记当前界面（#dialogs / #facts），刷新不跳回。
 */
export const MEMORY_PAGE_HTML = String.raw`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>记忆</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  html, body { height: 100%; }
  body {
    margin: 0; padding: 0;
    font: 14px/1.6 "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
    background: #0f1115; color: #e6e8ee;
    display: flex; flex-direction: column;
  }
  header { padding: 14px 16px 0; flex: 0 0 auto; }
  .title { display: flex; align-items: baseline; gap: 8px; }
  h1 { font-size: 16px; margin: 0; font-weight: 600; letter-spacing: .3px; }
  .sub { color: #6c7484; font-size: 11px; margin: 3px 0 10px; word-break: break-all; }
  .tabs { display: flex; gap: 6px; padding: 0 16px; flex: 0 0 auto; }
  .tab {
    flex: 1 1 0; text-align: center; cursor: pointer; user-select: none;
    background: #151922; border: 1px solid #23262f; border-radius: 10px;
    padding: 8px 10px; color: #9aa3b4; font-size: 13px;
  }
  .tab:hover { background: #1a1f29; }
  .tab[aria-selected=true] { background: #1d2635; border-color: #3d6be0; color: #e6e8ee; }
  .tab b { display: block; font-size: 15px; font-weight: 600; color: #e6e8ee; margin-top: 1px; }
  main { flex: 1 1 auto; overflow-y: auto; padding: 12px 16px 18px; }
  .panel { display: none; }
  .panel.is-on { display: block; }
  .hint { color: #6c7484; font-size: 12px; margin: 0 0 10px; }
  .card { background: #14171d; border: 1px solid #23262f; border-radius: 12px; padding: 12px; margin-bottom: 12px; }
  textarea, input[type=text], input[type=number] {
    width: 100%; background: #0f1218; color: #e6e8ee; border: 1px solid #2a2f3a;
    border-radius: 9px; padding: 8px 10px; font: inherit; outline: none;
  }
  textarea:focus, input:focus { border-color: #3d6be0; }
  .row { display: flex; gap: 8px; align-items: center; margin-top: 8px; flex-wrap: wrap; }
  .row > input[type=text] { flex: 1 1 120px; }
  button {
    font: inherit; cursor: pointer; border-radius: 9px; padding: 7px 14px;
    border: 1px solid #2f3646; background: #1d2129; color: #dfe4ee;
  }
  button:hover { background: #242a34; }
  button.primary { background: #3d6be0; border-color: #3d6be0; color: #fff; }
  button.primary:hover { background: #4a77ea; }
  button.danger { background: transparent; border-color: #3a2b31; color: #b4646c; padding: 3px 9px; font-size: 11px; }
  button.danger:hover { background: #2a1b20; }
  ul { list-style: none; margin: 0; padding: 0; }
  li { display: flex; gap: 10px; align-items: flex-start; padding: 9px 0; border-top: 1px solid #1e222a; }
  li:first-child { border-top: 0; }
  .text { flex: 1; white-space: pre-wrap; word-break: break-word; font-size: 13px; }
  .meta { color: #6c7484; font-size: 11px; margin-top: 2px; }
  .empty { color: #6c7484; font-size: 12px; padding: 4px 0; }
  .who { color: #7f8ca4; }
  .toast { position: fixed; left: 50%; bottom: 18px; transform: translateX(-50%);
    background: #1f2733; border: 1px solid #33415a; color: #dbe4f5; border-radius: 10px;
    padding: 8px 14px; font-size: 12px; opacity: 0; transition: opacity .2s; pointer-events: none; max-width: 80%; }
  .toast.show { opacity: 1; }
  .limits { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; font-size: 12px; color: #9aa3b4; }
  .limits label { display: flex; align-items: center; gap: 6px; }
  .limits input { width: 76px; }
  .pets { display: flex; gap: 6px; flex-wrap: wrap; padding: 0 16px 8px; flex: 0 0 auto; }
  .pets[hidden] { display: none; }
  .pet { padding: 4px 12px; font-size: 12px; border-radius: 999px; border: 1px solid #2b3140; background: #151922; color: #9aa3b4; }
  .pet:hover { background: #1a1f29; }
  .pet[aria-pressed=true] { background: #24304a; border-color: #3d6be0; color: #e6e8ee; }
  :root { --gold: #c79a4a; }
  .tab[data-pool=permanent][aria-selected=true], .tab[data-pool=dialogue][aria-selected=true] { background: #20283a; border-color: #5b7fe0; color: #e6e8ee; }
  #tab-permanent b { color: #f0c97a; }
  .hint.gold { color: #b79a66; }
  select {
    background: #0f1218; color: #e6e8ee; border: 1px solid #2a2f3a;
    border-radius: 9px; padding: 7px 9px; font: inherit; outline: none;
  }
  .chip { display: inline-block; padding: 2px 12px; border-radius: 999px; border: 1px solid #5b4725; color: #f0c97a; font-size: 11px; margin-bottom: 8px; }
  .btn-ghost { background: #1d2129; }
  button:disabled { opacity: .45; cursor: not-allowed; }
  #panel-permanent .card { border-color: #3c3322; }
  #panel-permanent .card.form { border-color: #5a4720; background: #18160f; }
  #panel-permanent .danger { color: #c98961; border-color: #4a3525; }
  #permanent .text { color: #f1e7d3; }
  .dlg-controls label { color: #9aa3b4; font-size: 12px; display: flex; align-items: center; gap: 5px; }
  .dlg-controls .turnbox { width: 68px; }
  .dlg-controls .topic { flex: 1 1 220px; }
  .status { margin-top: 9px; color: #8e9ab0; font-size: 12px; min-height: 20px; }
  .status.err { color: #e28b8b; }
  .status.run::before { content: '● '; color: #6ea8fe; animation: pulse 1.2s infinite alternate; }
  @keyframes pulse { from { opacity: .35; } to { opacity: 1; } }
  .bubble-row { display: flex; gap: 9px; align-items: flex-end; padding: 7px 0; }
  .bubble-row.right { flex-direction: row-reverse; }
  .avatar { flex: 0 0 32px; height: 32px; border-radius: 50%; display: grid; place-items: center; background: #24304a; color: #cfe0ff; font-weight: 700; font-size: 14px; }
  .bubble-row.right .avatar { background: #3a2c4a; color: #f0d0ff; }
  .bubble-wrap { display: flex; flex-direction: column; max-width: 78%; }
  .bubble-row.right .bubble-wrap { align-items: flex-end; }
  .bubble-name { font-size: 11px; color: #76839a; margin: 0 4px 3px; }
  .bubble { background: #1b2230; border: 1px solid #2a3446; border-radius: 13px 13px 13px 4px; padding: 8px 11px; font-size: 13px; white-space: pre-wrap; word-break: break-word; color: #e8edf8; }
  .bubble-row.right .bubble { background: #2a2137; border-color: #443355; border-radius: 13px 13px 4px 13px; color: #f4eafa; }
  .bubble-time { font-size: 10px; color: #596377; margin: 3px 4px 0; }
</style>
</head>
<body>
<header>
  <div class="title"><h1 id="title">记忆</h1><span class="sub" id="stat" style="margin:0"></span></div>
  <div class="sub" id="file">加载中…</div>
</header>
<div class="pets" id="pets" role="group" aria-label="选择桌宠" hidden></div>
<div class="tabs" role="tablist">
  <div class="tab" id="tab-dialogs" role="tab" data-pool="dialogs">短期记忆<b id="countDialogs">–</b></div>
  <div class="tab" id="tab-facts" role="tab" data-pool="facts">长期记忆<b id="countFacts">–</b></div>
  <div class="tab" id="tab-permanent" role="tab" data-pool="permanent">永久记忆<b id="countPermanent">–</b></div>
  <div class="tab" id="tab-dialogue" role="tab" data-pool="dialogue">桌宠对话<b id="countDialogue">↔</b></div>
</div>
<main>
  <section class="panel" id="panel-dialogs">
    <p class="hint">桌宠每轮的对话、它自己的碎碎念，以及两只桌宠直接对话的气泡都会自动记到这里。留着是为了让它记起刚聊过什么；满了删最早的一条。</p>
    <div class="card"><ul id="dialogs"></ul></div>
  </section>
  <section class="panel" id="panel-facts">
    <p class="hint">明确要求「记住……」才会进这里，跨会话、重启都不丢。满了删最早的一条。</p>
    <div class="card">
      <textarea id="newText" rows="2" placeholder="例如：我养了一只叫呆毛的猫"></textarea>
      <div class="row">
        <input type="text" id="newKind" value="fact" placeholder="类型">
        <input type="text" id="newTags" placeholder="标签，逗号分隔（可空）">
        <button class="primary" id="add">记住</button>
      </div>
    </div>
    <div class="card"><ul id="facts"></ul></div>
  </section>
  <section class="panel" id="panel-permanent">
    <p class="hint gold">永久记忆只有你本人能在这里添加和删除。没有数量上限，永远不会被自动淘汰；桌宠只能读取和参考，不能写入、修改或删除。</p>
    <div class="card form">
      <span class="chip">手写 · 永久保留 · 当前桌宠专属</span>
      <textarea id="permText" rows="2" placeholder="写给桌宠的永久记忆，例如：无论发生什么，都要陪着我"></textarea>
      <div class="row">
        <input type="text" id="permTags" placeholder="标签，逗号分隔（可空）">
        <button class="primary" id="addPermanent" style="background:#a97c32;border-color:#a97c32">存入永久记忆</button>
      </div>
    </div>
    <div class="card"><ul id="permanent"></ul></div>
  </section>
  <section class="panel" id="panel-dialogue">
    <p class="hint">这里只保留对话日志。双宠闲聊的开关在桌宠右键菜单里；打开后它们会自己聊到自然结束（或到 30 句上限）。对话只进双方各自的短期记忆，不会写进长期或永久记忆。</p>
    <div class="card"><div class="status" id="dlgStatus">暂无对话</div></div>
    <div class="card" id="dlgCard"><div id="dlgMessages"></div></div>
  </section>
  <div class="card">
    <div class="limits">
      <label>短期上限 <input type="number" id="dialogLimit" min="1" max="20000"></label>
      <label>长期上限 <input type="number" id="factLimit" min="1" max="5000"></label>
      <button id="saveLimits">保存</button>
      <button id="refresh">刷新</button>
    </div>
  </div>
</main>
<div class="toast" id="toast"></div>

<script>
const $ = (id) => document.getElementById(id);
/** 服务端配了令牌时，这个占位符会被替换成真实令牌（没配就是空串）。 */
const TOKEN = __PETMEM_TOKEN__;
/** 面板操作口令：永久记忆增删、发起/停止双宠对话都要求它，模型工具拿不到。 */
const UI_KEY = __PETMEM_UI_KEY__;
/** 所有请求都走它：同一份代码在「无令牌」和「有令牌」两种部署下都能用。 */
function api(path, init) {
  const options = Object.assign({}, init);
  const headers = Object.assign({}, options.headers);
  if (TOKEN) headers.authorization = 'Bearer ' + TOKEN;
  headers['x-petmem-ui'] = UI_KEY;
  options.headers = headers;
  return fetch(path, options);
}
let toastTimer = 0;
const POOLS = ['dialogs', 'facts', 'permanent', 'dialogue'];
let current = POOLS.indexOf(String(location.hash).slice(1)) >= 0 ? String(location.hash).slice(1) : 'facts';
let pets = [];
let pet = null;
let petResolved = false;
let dialogueState = { status: 'idle', messages: [] };
function syncUrl(pool) {
  const params = new URLSearchParams(location.search);
  if (petResolved) {
    if (pet) params.set('pet', pet.id); else params.delete('pet');
  }
  const qs = params.toString();
  const next = (qs ? '?' + qs : '') + '#' + pool;
  if (location.pathname + location.search + location.hash !== location.pathname + next) history.replaceState(null, '', next);
}
function renderPets() {
  const box = $('pets');
  box.hidden = pets.length === 0;
  box.replaceChildren(...pets.map((p) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pet';
    btn.textContent = p.name;
    btn.title = p.name + '（' + p.id + '）· 短期 ' + p.dialogs + ' / 长期 ' + p.facts + ' / 永久 ' + (p.permanent || 0);
    btn.setAttribute('aria-pressed', String(Boolean(pet) && p.id === pet.id));
    btn.onclick = () => {
      if (pet && pet.id === p.id) return;
      pet = p;
      syncUrl(current);
      load();
    };
    return btn;
  }));
}

function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
}

function when(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

/** 对话条目是「用户：…/宠物：…/名字：…/碎碎念：…」行，分开渲染更好扫。 */
function line(item, pool) {
  const li = document.createElement('li');
  const body = document.createElement('div');
  body.className = 'text';
  if (pool === 'dialogs') {
    const parts = String(item.text).split('\n');
    for (const part of parts) {
      const div = document.createElement('div');
      const colon = part.indexOf('：');
      if (colon > 0 && colon <= 4) {
        const who = document.createElement('span');
        who.className = 'who';
        who.textContent = part.slice(0, colon + 1) + ' ';
        div.appendChild(who);
        div.appendChild(document.createTextNode(part.slice(colon + 1)));
      } else {
        div.textContent = part;
      }
      body.appendChild(div);
    }
  } else {
    body.textContent = item.text;
  }
  const meta = document.createElement('div');
  meta.className = 'meta';
  meta.textContent = '#' + item.id + ' · ' + when(item.createdAt) + (item.tags && item.tags.length ? ' · ' + item.tags.join(' ') : '') + (pool === 'permanent' ? ' · 用户手写 · 永久' : '');
  body.appendChild(meta);
  li.appendChild(body);
  const del = document.createElement('button');
  del.className = 'danger';
  del.textContent = '删';
  del.onclick = async () => {
    try {
      const res = await api('/memories/' + item.id, { method: 'DELETE' });
      toast(res.ok ? '已删除 #' + item.id : '删除失败（' + res.status + '）');
    } catch (error) {
      toast('删除失败：' + (error && error.message ? error.message : error));
    }
    load();
  };
  li.appendChild(del);
  return li;
}

function show(pool) {
  if (POOLS.indexOf(pool) < 0) pool = 'facts';
  current = pool;
  for (const p of POOLS) {
    $('tab-' + p).setAttribute('aria-selected', String(pool === p));
    $('panel-' + p).classList.toggle('is-on', pool === p);
  }
  syncUrl(pool);
  if (pool === 'dialogue') {
    renderDialogue();
    loadDialogue();
  }
}

/* ------------------------------ 双桌宠对话 ------------------------------ */

function renderDialogue() {
  const state = dialogueState || { status: 'idle', messages: [] };
  const running = state.status === 'running' || state.status === 'stopping';
  const n = state.messages ? state.messages.length : 0;
  let text = '暂无对话。右键桌宠打开「双宠闲聊」后，这里会出现它们的聊天记录。';
  if (state.status === 'running') text = (state.mode === 'auto' ? '双宠闲聊中… ' : '正在对话… ') + '共 ' + n + ' / ' + (state.turns || '?') + ' 句（' + (state.first ? state.first.name : '') + ' ↔ ' + (state.second ? state.second.name : '') + '）';
  else if (state.status === 'stopping') text = '正在停下（等这一句说完）… 已完成 ' + n + ' 句';
  else if (state.status === 'done') text = (state.mode === 'auto' ? '双宠闲聊已自动关掉' : '对话结束') + '，共 ' + n + ' 句' + (state.endReason === 'limit' ? '（到 30 句上限）' : state.endReason === 'repeat' ? '（连续重复，自动结束）' : state.endReason === 'empty' ? '（没话了，自动结束）' : state.endReason === 'natural' ? '（自然结束）' : '') + '。';
  else if (state.status === 'stopped') text = '已手动停止，共 ' + n + ' 句。';
  else if (state.status === 'error') text = '对话中断：' + (state.error || '未知原因');
  const st = $('dlgStatus');
  st.textContent = text;
  st.className = 'status' + (running ? ' run' : '') + (state.status === 'error' ? ' err' : '');
  const box = $('dlgMessages');
  if (!state.messages || state.messages.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = running ? '等第一句话…' : '还没有对话气泡。';
    box.replaceChildren(empty);
    return;
  }
  const firstId = state.first ? state.first.id : '';
  box.replaceChildren(...state.messages.map((m) => {
    const row = document.createElement('div');
    row.className = 'bubble-row' + (m.speakerId !== firstId ? ' right' : '');
    const avatar = document.createElement('div');
    avatar.className = 'avatar';
    avatar.textContent = String(m.speakerName || '？').slice(0, 1);
    avatar.title = m.speakerName || '';
    const wrap = document.createElement('div');
    wrap.className = 'bubble-wrap';
    const name = document.createElement('div');
    name.className = 'bubble-name';
    name.textContent = m.speakerName || '';
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    bubble.textContent = m.text || '';
    const time = document.createElement('div');
    time.className = 'bubble-time';
    time.textContent = when(m.at);
    wrap.appendChild(name);
    wrap.appendChild(bubble);
    wrap.appendChild(time);
    row.appendChild(avatar);
    row.appendChild(wrap);
    return row;
  }));
}

async function loadDialogue() {
  try {
    const res = await api('/dialogue');
    if (!res.ok) return;
    const data = await res.json();
    if (data && typeof data === 'object') {
      dialogueState = data;
      renderDialogue();
    }
  } catch (error) {
    /* 服务重启瞬间：下一轮轮询会补上 */
  }
}

async function load() {
  let meta;
  try {
    meta = await api('/memories?limit=1&pool=facts').then((r) => r.json());
  } catch (error) {
    toast('取不到记忆：' + (error && error.message ? error.message : error));
    return;
  }
  if (meta && Array.isArray(meta.pets)) {
    pets = meta.pets;
    if (!pet || !pets.some((p) => p.id === pet.id)) {
      const wanted = new URLSearchParams(location.search).get('pet');
      pet = pets.find((p) => p.id === wanted) || pets.find((p) => p.id === 'main') || pets[0] || null;
    } else {
      pet = pets.find((p) => p.id === pet.id) || pet;
    }
    petResolved = true;
    syncUrl(current);
  }
  renderPets();
  const scopeQuery = pet ? '&pet=' + encodeURIComponent(pet.id) : '';
  let facts, dialogs, permanent, health;
  try {
    [facts, dialogs, permanent, health] = await Promise.all([
      api('/memories?limit=200&pool=facts' + scopeQuery).then((r) => r.json()),
      api('/memories?limit=50&pool=dialogs' + scopeQuery).then((r) => r.json()),
      api('/memories?limit=500&pool=permanent' + scopeQuery).then((r) => r.json()),
      api('/health').then((r) => r.json()),
    ]);
  } catch (error) {
    toast('取不到记忆：' + (error && error.message ? error.message : error));
    return;
  }
  for (const [label, payload] of [['事实', facts], ['对话', dialogs], ['永久记忆', permanent], ['状态', health]]) {
    if (!payload || typeof payload !== 'object' || !payload.limits) {
      toast('取不到记忆：' + label + '接口返回不完整（可能没有权限或服务在重启）');
      return;
    }
  }
  if (!Array.isArray(facts.items) || !Array.isArray(dialogs.items) || !Array.isArray(permanent.items)) {
    toast('取不到记忆：接口返回不完整（可能没有权限或服务在重启）');
    return;
  }
  $('facts').replaceChildren(...(facts.items.length ? facts.items.map((i) => line(i, 'facts')) : [Object.assign(document.createElement('div'), { className: 'empty', textContent: '还没有记下任何事。在桌宠里说「记住，……」或者在上面填一条。' })]));
  $('countFacts').textContent = facts.counts.facts + ' / ' + facts.limits.facts;

  $('dialogs').replaceChildren(...(dialogs.items.length ? dialogs.items.map((i) => line(i, 'dialogs')) : [Object.assign(document.createElement('div'), { className: 'empty', textContent: '还没有捕获到对话或碎碎念。' })]));
  $('countDialogs').textContent = dialogs.counts.dialogs + ' / ' + dialogs.limits.dialogs;

  const permCount = typeof permanent.permanent === 'number' ? permanent.permanent : permanent.items.length;
  $('permanent').replaceChildren(...(permanent.items.length ? permanent.items.map((i) => line(i, 'permanent')) : [Object.assign(document.createElement('div'), { className: 'empty', textContent: '永久记忆还是空的。在上面写一条只属于你的永久记忆。' })]));
  $('countPermanent').textContent = permCount + ' 条';

  $('file').textContent = health.dataFile;
  $('stat').textContent = '短期 ' + dialogs.counts.dialogs + '/' + dialogs.limits.dialogs + ' · 长期 ' + facts.counts.facts + '/' + facts.limits.facts + ' · 永久 ' + permCount;
  const heading = pet ? '记忆 · ' + pet.name : '记忆';
  $('title').textContent = heading;
  document.title = heading;
  renderDialogue();

  if (document.activeElement !== $('factLimit')) $('factLimit').value = health.limits.facts;
  if (document.activeElement !== $('dialogLimit')) $('dialogLimit').value = health.limits.dialogs;
}

for (const p of POOLS) $('tab-' + p).onclick = () => show(p);

$('add').onclick = async () => {
  const text = $('newText').value.trim();
  if (!text) { toast('先写点内容'); return; }
  const tags = $('newTags').value.split(/[,，\s]+/).filter(Boolean);
  let res;
  try {
    res = await api('/memories', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(Object.assign({ text: text, kind: $('newKind').value.trim() || 'fact', tags: tags }, pet ? { pet: pet.id } : {})),
    });
  } catch (error) {
    toast('没记住：' + (error && error.message ? error.message : error));
    return;
  }
  const data = await res.json();
  if (res.ok) {
    $('newText').value = '';
    $('newTags').value = '';
    toast(data.evicted && data.evicted.length ? '记住了；满了，删掉最早的 ' + data.evicted.length + ' 条' : '记住了');
    load();
  } else {
    toast('没记住：' + (data.error || res.status));
  }
};

$('addPermanent').onclick = async () => {
  const text = $('permText').value.trim();
  if (!text) { toast('先写点内容'); return; }
  if (!pet) { toast('还没有选中桌宠'); return; }
  const tags = $('permTags').value.split(/[,，\s]+/).filter(Boolean);
  let res;
  try {
    res = await api('/memories/permanent', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: text, tags: tags, pet: pet.id }),
    });
  } catch (error) {
    toast('没存成：' + (error && error.message ? error.message : error));
    return;
  }
  const data = await res.json();
  if (res.ok) {
    $('permText').value = '';
    $('permTags').value = '';
    toast(data.duplicate ? '这条已经存在永久记忆里了' : '已存入永久记忆');
    load();
  } else {
    toast('没存成：' + (data.error || res.status));
  }
};

$('saveLimits').onclick = async () => {
  const body = { limit: Number($('factLimit').value), dialogLimit: Number($('dialogLimit').value), persist: false };
  try {
    const res = await api('/memories/config', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    toast(res.ok ? '上限已更新' : '保存失败（' + res.status + '）');
  } catch (error) {
    toast('保存失败：' + (error && error.message ? error.message : error));
  }
  load();
};

$('refresh').onclick = () => { load(); loadDialogue(); };
$('newText').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) $('add').click();
});
$('permText').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) $('addPermanent').click();
});

show(current);
window.addEventListener('hashchange', () => {
  const pool = String(location.hash).slice(1);
  if (POOLS.indexOf(pool) >= 0 && pool !== current) show(pool);
});
load();
loadDialogue();
setInterval(load, 8000);
setInterval(() => {
  if (current === 'dialogue' || dialogueState.status === 'running' || dialogueState.status === 'stopping') loadDialogue();
}, 1000);
</script>
</body>
</html>`;
