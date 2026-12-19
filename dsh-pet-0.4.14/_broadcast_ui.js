/**
 * 小喇叭的避让排版：优先放到桌宠右侧，其次左侧、上方、下方；
 * 不把输入框/消息压在宠物的命中框上（否则弹窗会截走本应点到宠物的鼠标）。
 * 只有四周都放不下时才退到重叠面积最小的位置，并始终夹在可见 bounds 内。
 */
function placeBroadcastDialog(bounds, petRect, width, height, anchor, gap = 8) {
  const maxX = bounds.x + bounds.w - width;
  const maxY = bounds.y + bounds.h - height;
  const clampX = (v) => Math.max(bounds.x, Math.min(v, maxX));
  const clampY = (v) => Math.max(bounds.y, Math.min(v, maxY));
  const valid = petRect && [petRect.left, petRect.right, petRect.top, petRect.bottom].every(Number.isFinite);
  if (!valid) {
    const a = anchor || { x: bounds.x, y: bounds.y };
    return { x: Math.round(clampX(a.x)), y: Math.round(clampY(a.y)) };
  }
  const centerX = petRect.left + ((petRect.right - petRect.left) - width) / 2;
  const candidates = [
    { x: petRect.right + gap, y: petRect.top },
    { x: petRect.left - gap - width, y: petRect.top },
    { x: centerX, y: petRect.top - gap - height },
    { x: centerX, y: petRect.bottom + gap },
  ];
  const fits = (c) =>
    c.x >= bounds.x - 0.5 && c.x <= maxX + 0.5 && c.y >= bounds.y - 0.5 && c.y <= maxY + 0.5;
  const firstFit = candidates.find(fits);
  if (firstFit) return { x: Math.round(clampX(firstFit.x)), y: Math.round(clampY(firstFit.y)) };
  const overlap = (x, y) => {
    const w = Math.max(0, Math.min(x + width, petRect.right) - Math.max(x, petRect.left));
    const h = Math.max(0, Math.min(y + height, petRect.bottom) - Math.max(y, petRect.top));
    return w * h;
  };
  let best = null;
  for (const c of candidates) {
    const x = clampX(c.x);
    const y = clampY(c.y);
    const area = overlap(x, y);
    const dist = anchor ? Math.hypot(x - anchor.x, y - anchor.y) : 0;
    if (!best || area < best.area - 0.5 || (Math.abs(area - best.area) <= 0.5 && dist < best.dist)) {
      best = { x, y, area, dist };
    }
  }
  return { x: Math.round(best.x), y: Math.round(best.y) };
}

/**
 * 「小喇叭」桌面弹窗：主人发一条，两只桌宠依次回应；日志常驻，可连续发下一条。
 * 后端接口在记忆插件里（经 preload -> Electron 主进程白名单代理，带 UI 口令）。
 */
function mountBroadcastDialog(opts = {}) {
  injectChatCss();
  const dom = createChatDom({});
  const { root, input, err } = dom;
  root.classList.add('dsh-pet-broadcast');
  root.style.setProperty('width', '240px', 'important');
  root.style.minWidth = '0';
  root.style.maxHeight = '260px';
  // 复用桌宠原生聊天框的选图/粘贴/压缩/缩略图，只露出「上传图片」按钮，别的按钮保持隐藏。
  const actions = root.querySelector('.dsh-pet-chat-actions');
  let pickBtn = null;
  if (actions) {
    actions.style.display = 'flex';
    actions.style.padding = '0 8px 7px';
    actions.style.gap = '4px';
    for (const button of actions.querySelectorAll('.dsh-pet-chat-btn')) button.style.display = 'none';
    pickBtn = actions.querySelector('.dsh-pet-chat-btn[title="上传图片"]');
    if (pickBtn) {
      pickBtn.style.display = 'inline-flex';
      pickBtn.title = '选一张图片发给小喇叭（也可以直接粘贴图片）';
    }
  }
  input.style.padding = '6px 10px 7px';
  input.style.fontSize = '13px';
  input.style.lineHeight = '1.4';
  input.style.maxHeight = '76px';
  const log = document.createElement('div');
  log.className = 'dsh-pet-broadcast-log';
  log.style.cssText = 'padding:6px 8px 1px;display:flex;flex-direction:column;gap:4px;max-height:126px;overflow-y:auto;flex-shrink:0;user-select:text;font-size:12px;line-height:1.4;';
  root.insertBefore(log, root.firstChild);
  input.placeholder = '用小喇叭说点什么…（可附图片）';
  input.title = '回车群发 · Shift + 回车换行';
  const bridge = window.petBridge;
  const x = opts.x ?? 4;
  const y = opts.y ?? 4;
  let bounds;
  let closed = false;
  let sending = false;
  let timer = 0;
  let state = null;
  const place = () => {
    const anchor = opts.getAnchor?.() ?? { x, y };
    const { width, height } = root.getBoundingClientRect();
    const petRect = typeof opts.getCharacterRect === 'function' ? opts.getCharacterRect() : null;
    const pos = placeBroadcastDialog(bounds, petRect, width, height, anchor);
    root.style.left = pos.x + 'px';
    root.style.top = pos.y + 'px';
    opts.onPlace?.();
  };
  const refreshLayout = () => {
    bounds = chatDialogBounds(typeof opts.clamp === 'function' ? opts.clamp() : opts.clamp, window.innerWidth, window.innerHeight);
    // 小尺寸浮窗：常规屏 240px 宽；可视区不足时再缩，不撑破屏幕。
    root.style.setProperty('width', Math.max(1, Math.min(240, Math.floor(bounds.w))) + 'px', 'important');
    if (root.style.maxHeight !== bounds.h + 'px') root.style.maxHeight = bounds.h + 'px';
    place();
  };
  const observer = new ResizeObserver(place);
  const showError = (message) => {
    err.textContent = message;
    err.style.display = 'block';
  };
  const request = async (method, path, body) => {
    if (!bridge || typeof bridge.memoryRequest !== 'function') throw new Error('桌面桥未就绪，请重载 dsh-pet');
    const raw = await bridge.memoryRequest(method, path, body);
    if (!raw || !raw.ok) {
      const msg = raw && raw.data && (raw.data.hint || raw.data.error);
      throw new Error(msg || ('接口返回 ' + (raw ? raw.status : '?')));
    }
    return raw.data;
  };
  const paint = () => {
    const st = state;
    const messages = st && Array.isArray(st.messages) ? st.messages : [];
    const nodes = [];
    if (!messages.length) {
      const empty = document.createElement('div');
      empty.style.cssText = 'color:#6b7280;font-size:12px;text-align:center;padding:5px 0;';
      empty.textContent = '两只桌宠都会看到，并依次回应。';
      nodes.push(empty);
    } else {
      for (const m of messages) {
        const isUser = m.role === 'user';
        const row = document.createElement('div');
        row.style.cssText = 'max-width:96%;align-self:' + (isUser ? 'flex-end' : 'flex-start') + ';background:' + (isUser ? '#dbeafe' : '#f1f2f4') + ';border-radius:8px;padding:4px 8px;white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px;line-height:1.4;color:#2b2b2b;';
        const picture = isUser && m.image && typeof m.image.previewUrl === 'string' && /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+=*$/.test(m.image.previewUrl) ? m.image.previewUrl : null;
        if (picture) {
          const img = document.createElement('img');
          img.src = picture;
          img.alt = '发送的图片';
          img.style.cssText = 'display:block;max-width:100%;max-height:120px;object-fit:contain;border-radius:6px;margin:1px 0 4px;background:rgba(0,0,0,.04);';
          row.appendChild(img);
        }
        const who = document.createElement('span');
        who.style.cssText = 'font-weight:600;color:#4b5563;';
        who.textContent = isUser ? '你：' : ((m.speakerName || '桌宠') + '：');
        const body = document.createElement('span');
        body.textContent = m.image && isUser ? String(m.text || '').replace(/^\[图片\]\s*/, m.text === '[图片]' ? '图片' : '') : (m.text || '');
        if (body.textContent) row.append(who, body); else row.append(who);
        nodes.push(row);
      }
      if (st && (st.status === 'running' || st.status === 'stopping')) {
        const tip = document.createElement('div');
        tip.style.cssText = 'color:#6b7280;font-size:11px;text-align:center;padding:1px 0;';
        tip.textContent = st.status === 'stopping' ? '正在停…' : '小喇叭正在传，等它们说完…';
        nodes.push(tip);
      } else if (st && st.status === 'error') {
        const bad = document.createElement('div');
        bad.style.cssText = 'color:#b91c1c;font-size:11px;text-align:center;padding:1px 2px;overflow-wrap:anywhere;';
        bad.textContent = '小喇叭出错：' + (st.error || '未知错误');
        nodes.push(bad);
      }
    }
    log.replaceChildren(...nodes);
    log.scrollTop = log.scrollHeight;
  };
  let paintedHeight = 0;
  const maybeRelayout = () => {
    const h = Math.round(root.getBoundingClientRect().height);
    if (h !== paintedHeight) { paintedHeight = h; refreshLayout(); }
  };
  const schedulePoll = () => {
    window.clearTimeout(timer);
    if (closed) return;
    timer = window.setTimeout(() => { void poll(); }, 450);
  };
  const poll = async () => {
    if (closed) return;
    try {
      const data = await request('GET', '/broadcast');
      if (closed) return;
      state = data;
      paint();
      maybeRelayout();
      if (state && (state.status === 'running' || state.status === 'stopping')) schedulePoll();
      else {
        sending = false;
        input.disabled = false;
        if (pickBtn) pickBtn.disabled = false;
        input.focus();
      }
    } catch (error) {
      if (closed) return;
      sending = false;
      input.disabled = false;
      if (pickBtn) pickBtn.disabled = false;
      showError('小喇叭断了：' + String(error && error.message ? error.message : error));
    }
  };
  const send = async () => {
    if (closed || sending) return;
    if (dom.isEncoding()) { showError('图片还在处理，等它压好再发。'); return; }
    const text = input.value.trim();
    const attachment = dom.getAttachment();
    if (!text && !attachment) return;
    if (text.length > 2000) { showError('超过 2000 字，删减或分段发。'); return; }
    err.style.display = 'none';
    sending = true;
    input.disabled = true;
    if (pickBtn) pickBtn.disabled = true;
    try {
      const payload = { text, petId: opts.petId };
      if (attachment) {
        const previewUrl = root.querySelector('.dsh-pet-chat-thumb')?.getAttribute('src') || '';
        payload.attachment = { ...attachment, ...(previewUrl ? { previewUrl } : {}) };
      }
      const data = await request('POST', '/broadcast', payload);
      if (closed) return;
      state = data;
      input.value = '';
      dom.clearAttach();
      dom.resizeInput();
      paint();
      maybeRelayout();
      schedulePoll();
    } catch (error) {
      if (closed) return;
      sending = false;
      input.disabled = false;
      if (pickBtn) pickBtn.disabled = false;
      showError('小喇叭没有发出去：' + String(error && error.message ? error.message : error));
      input.focus();
    }
  };
  const ime = createCompositionWatch();
  input.addEventListener('compositionstart', ime.start);
  input.addEventListener('compositionend', () => ime.end(performance.now()));
  input.addEventListener('keydown', (e) => {
    const action = decideEnter(e, ime, performance.now());
    if (action === 'ignore') return;
    e.preventDefault();
    if (action === 'send') void send();
  });
  const close = () => {
    if (closed) return;
    closed = true;
    window.clearTimeout(timer);
    window.clearInterval(trackTimer);
    observer.disconnect();
    window.removeEventListener('resize', refreshLayout);
    unbindDismiss();
    dom.dispose();
    dom.clearAttach();
    root.remove();
    if (opts.onClose) opts.onClose();
  };
  let unbindDismiss = bindDismiss(root, () => closed, close);
  refreshLayout();
  observer.observe(root);
  // 宠物走动/被拖走时让浮窗跟着避让，别从旁边飘到宠物身上。
  const trackTimer = window.setInterval(place, 350);
  window.addEventListener('resize', refreshLayout);
  void poll();
  input.focus();
  return { el: root, close, refreshLayout, startHear: dom.startHear, stopHear: dom.stopHear, isHearing: dom.isHearing, setEncoded: dom.setEncoded, setImageFile: dom.setImageFile, flash: dom.flash };
}
