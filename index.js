/**
 * @local/pet-longterm-memory — 给 dsh-pet 桌宠外挂一层「有上限的长期记忆」。
 *
 * 三件事：
 *   1. 一份持久化记忆库（事实池 + 对话池），每条带 kind/text/tags/seq/时间。
 *   2. 数量上限 + FIFO：写满就删最早的（按 seq），事实池与对话池各自独立计数，
 *      这样桌宠每轮自动捕获的对话不会把用户在意的事实挤出去。
 *   3. 一个 PowerContext 兼容的本地 HTTP 服务（默认 127.0.0.1:7357）：
 *      桌宠设置里把「长期记忆」的实现选成 PowerContext、地址填这个服务，
 *      它 recall 时查这份库、capture 时把对话写回这份库（同样受上限约束）。
 *
 * 另外给 Agent 注册四个工具，让它能主动往长期记忆里记事情：
 *   pet_memory_add / pet_memory_list / pet_memory_forget / pet_memory_config
 *
 * 只依赖 Node 内置模块；数据落在 dataFile（默认 ~/.dsh/pet-longterm-memory/memories.json）。
 */

import { createServer } from 'node:http';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { MEMORY_PAGE_HTML } from './page.js';
import { ensureDshPetCompat } from './dsh-pet-compat.js';

export const name = 'pet-longterm-memory';
export const inject = ['tools'];

const DEFAULTS = {
  /** 事实池上限：超过就删最早的一条。 */
  limit: 50,
  /** 对话池上限：桌宠每轮自动捕获的原文，单独计数。 */
  dialogLimit: 200,
  /** HTTP 服务绑定地址：只给本机桌宠用，别改成 0.0.0.0。 */
  host: '127.0.0.1',
  /** HTTP 服务端口；桌宠设置里的「地址」要填 http://127.0.0.1:<port>。 */
  port: 7357,
  /** Bearer 令牌；空串 = 不校验（仅监听回环地址时安全）。 */
  token: '',
  /** 数据文件；空串 = ~/.dsh/pet-longterm-memory/memories.json。 */
  dataFile: '',
  /** 是否把桌宠每轮对话捕获进对话池。 */
  captureDialogs: true,
  /** 单条记忆正文的长度上限（字符）。 */
  maxTextChars: 2000,
  /** 检索返回条数上限。 */
  recallLimit: 5,
  /** 注入给模型的提示段落开关。 */
  promptSection: true,
};

const CJK_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/;

/* ----------------------------------------------------------------- 工具函数 */

function clampInt(value, lo, hi, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(hi, Math.max(lo, Math.trunc(n)));
}

function cleanText(value, maxChars) {
  const s = String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return s.length > maxChars ? `${s.slice(0, maxChars)}…` : s;
}

function defaultDataFile() {
  return join(homedir(), '.dsh', 'pet-longterm-memory', 'memories.json');
}

/** 检索词切分：拉丁词按词、中文按二元组（外加整段），中文检索不依赖分词库。 */
/** 检索词上限：再长也切不出更多有用的词，只会把 CPU 烧光。 */
const MAX_QUERY_CHARS = 500;

function tokenize(query) {
  const s = String(query ?? '').slice(0, MAX_QUERY_CHARS).toLowerCase();
  const tokens = new Set();
  for (const m of s.matchAll(/[a-z0-9][a-z0-9_.\-]{1,}/g)) tokens.add(m[0]);
  const runs = s.match(/[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]+/g) ?? [];
  for (const run of runs) {
    if (run.length === 1) tokens.add(run);
    for (let i = 0; i < run.length - 1; i += 1) tokens.add(run.slice(i, i + 2));
    if (run.length >= 3) tokens.add(run);
  }
  return [...tokens];
}

/** 一条记忆对检索词的得分：命中词按长度加权，整句命中再补一刀。 */
function scoreEntry(entry, tokens, query) {
  const text = String(entry.text ?? '').toLowerCase();
  if (text === '') return 0;
  let score = 0;
  for (const token of tokens) {
    if (token.length === 0) continue;
    if (text.includes(token)) score += Math.min(4, token.length);
  }
  const q = String(query ?? '').slice(0, MAX_QUERY_CHARS).toLowerCase().trim();
  if (q.length >= 2 && text.includes(q)) score += 6;
  const tags = Array.isArray(entry.tags) ? entry.tags.join(' ').toLowerCase() : '';
  for (const token of tokens) {
    if (token.length >= 2 && tags.includes(token)) score += 1;
  }
  return score;
}

/** 判重用的归一化：去掉空白与常见标点，全角半角都压平。 */
function dedupeKey(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\s，。、,.!！?？:：;；"'“”‘’`~()（）\[\]【】<>《》\-—_+*/\\|]/g, '');
}

/** 用户在对话里明确要求「记住」的动词。 */
const REMEMBER_VERB_RE = /(记住|记牢|记一下|记下来|记下|记着|帮我记|给我记|顺便记|要记|别忘了|别忘记|存进记忆|写进记忆|记进记忆|加进记忆|加到长期记忆|记到长期记忆|存起来)/;
/** 反问自己在不在记忆里的句子，不是写入请求。句尾带 吗/么/呢、带「有没有 / 记没记 / 了没」一律算提问。 */
const RECALL_QUESTION_RE = /(记不记得|还记得|是否记得|记得吗|记得不|有没有|是不是|记没记|了没有|了没|[吗么呢]\s*$)/;
const VAGUE_FACT_RE = /^(自己|我|你|他|她|它|这个|那个|这事|那事|这些|那些|一切|上面|下面)$/;
/** 「不用记住」「别记」这类否定，别当成写入请求。 */
const NEGATION_RE = /(不用|不要|不必|无需|甭)(再)?(记住|记下|记|记得)|别(再)?(记住|记下|记)/;
/** 句尾语气词，写进事实池只留干货。 */
const TAIL_PARTICLE_RE = /[啊呀吧呢哈哦嘛啦噢喔哟]+$/;
/** 句尾语气词与标点一起剥干净：事实池里不该出现「把钥匙放玄关，」这种尾巴。 */
const TRAIL_JUNK_RE = /[\s，,、。.！!？?；;：:]+$/;

function trimFact(text) {
  let out = String(text ?? '').trim();
  for (let guard = 0; guard < 8; guard += 1) {
    const next = out.replace(TRAIL_JUNK_RE, '').replace(TAIL_PARTICLE_RE, '').trim();
    if (next === out) break;
    out = next;
  }
  return out;
}
/** 指着「这句话」本身而不是内容的说法：抽出来只是复读指令，不是事实。 */
const META_FACT_RE = /^(这句话|那句话|这句|那句|上面那句|上面说的|刚才说的|前面说的|以下内容|这些内容)/;
/** 句首残留的语气词/助词：`记下了，明天…` 抽出来是「了，明天…」，这个 了 得剥掉。 */
const LEAD_PARTICLE_RE = /^([的了着过啊呀嘛呢吧噢喔]+[\s，,、]*|点[\s：:，,、]*|一下[\s：:，,、]*|住[\s：:，,、]*)/;
/** 纯语气/助词与标点不计入「有内容」，否则「了吗」这种残渣也会被当成事实。 */
const PARTICLE_CHARS_RE = /[的了着过吗么呢吧啊呀哈哦嘛啦噢喔哟诶欸]/g;
const PUNCT_RE = /[\s，,、。.!！?？:：;；"'“”'‘’「」『』()（）\-—_~～…]/g;

/** 去掉语气词与标点后还剩多少「实质字」。 */
function contentLength(text) {
  return text.replace(PARTICLE_CHARS_RE, '').replace(PUNCT_RE, '').length;
}

/**
 * 从一轮捕获的对话里抽出「用户明确要求记住」的事实。
 *
 * 桌宠那边的 PowerContext 契约只有 Recall 与 Capture，没有「主动写一条」的接口，
 * 所以「记住这件事」这件事只能在 Capture 落地：看用户原话，命中要求记住的句式就把那句抽出来单独立一条事实。
 * 这样下一轮召回就能把这条事实当「事实」给回去，桌宠才真的记得住。
 *
 * @param content - 桌宠发来的整轮内容，形如 `用户：…\n宠物：…`。
 * @returns 最多 3 条待写入的事实正文（已去掉动词与语气词）。
 */
export function extractRememberFacts(content) {
  const raw = String(content ?? '');
  const userOnly = raw.split(/\n宠物[：:]/)[0].replace(/^用户[：:]\s*/, '');
  const sentences = userOnly.split(/[。！？!?\n]+/);
  const facts = [];
  for (const sentence of sentences) {
    const line = sentence.trim();
    if (line.length < 3) continue;
    if (RECALL_QUESTION_RE.test(line) || NEGATION_RE.test(line)) continue;
    const verb = REMEMBER_VERB_RE.exec(line);
    if (!verb) continue;
    const after = line
      .slice(verb.index + verb[0].length)
      .replace(/^[\s，,、:：""''「」『』\-—]+/, '')
      .replace(/请你?|帮我|给我/g, '')
      .replace(LEAD_PARTICLE_RE, '')
      .trim();
    const before = line.slice(0, verb.index).replace(/^(你|请|麻烦你?)+/, '').trim();
    const candidate = trimFact((after.length >= 2 ? after : before));
    // 「你记下了吗」抽出来的「了吗」只剩语气词，按提问丢掉，别当成一条事实。
    if (candidate.length < 2 || contentLength(candidate) < 2) continue;
    // 「你自己记着点」这类指令句抽出来只剩「自己」：代词不是事实。
    if (VAGUE_FACT_RE.test(candidate)) continue;
    // 「这句话请你记住」抽出来是「这句话请你」：在指句子本身，不是内容。
    if (META_FACT_RE.test(candidate)) continue;
    facts.push(candidate.slice(0, 200));
    if (facts.length >= 3) break;
  }
  return facts;
}

/* ------------------------------------- 不用「记住」也能记：自述陈述句 */

/** 第一人称标记：句子里得出现「我 / 俺 / 咱」才可能是自述（中文没有词边界，不用 \\b 硬套）。 */
const SELF_PRONOUN_RE = /(我|俺|咱)/;
/** 疑问/征询收尾：一律不当事实。 */
const QUESTION_TAIL_RE = /(吗|呢|么|嘛|不)[\s？?！!。.…]*$/;
/** 句中出现疑问词也算提问：「我叫什么名字」在切句后没有问号，仍不是事实。 */
const INTERROGATIVE_RE = /(什么|啥|哪|怎么|为什么|为啥|多少|多久|谁|几时|几年|几天|要不要|是不是)/;
/** 自述句式种子：命中任一才可能入库，宁可漏也不要乱记。 */
const SELF_FACT_PATTERNS = [
  /我(?:的名字)?叫|我姓|我的名字/,
  /我住在|我家在|我在.{1,12}(?:住|生活|工作|上班|上学|读书)/,
  /我(?:养|收养|抱养)了|我有一只|我养着/,
  /我喜欢|我最喜欢|我讨厌|我不喜欢|我受不了|我习惯/,
  /我的?生日|我(?:出生|生于)/,
  /我的(?:手机|电话|微信号?|邮箱|地址|公司|学校|专业|工作|职业|年龄|身高)(?:是|：|:)/,
  /我(?:下|这|明)(?:周|个?月|季度|天|年)|我(?:要|得|会|准备|打算|计划)(?:去|回|飞|搬到|见)/,
  /以后(?:都|每个?|每天|每晚)|我们(?:约定|说定)|说定了|答应你|一言为定/,
];

/**
 * 从一轮捕获的对话里抽出「用户自己说的、值得长期留着」的陈述句。
 *
 * 与 {@link extractRememberFacts} 的区别：那个要求用户明确说「记住」，
 * 这个只看句子本身是不是自述事实——用户说「我下周三去成都出差」也该记住，
 * 不必每次都先下指令。判据刻意保守：要有第一人称、要命中句式种子、不能是疑问句。
 *
 * @param content - 形如 `用户：…\n宠物：…` 的整轮文本。
 * @returns 最多 2 条待写入事实（整句本身，保留原话）。
 */
export function extractSelfFacts(content) {
  const raw = String(content ?? '');
  const userOnly = raw.split(/\n宠物[：:]/)[0].replace(/^用户[：:]\s*/, '');
  const out = [];
  const seen = new Set();
  for (const piece of userOnly.split(/[。！？!?\n]+/)) {
    const line = piece.trim();
    if (line.length < 4 || line.length > 120) continue;
    if (RECALL_QUESTION_RE.test(line) || QUESTION_TAIL_RE.test(line)) continue;
    if (INTERROGATIVE_RE.test(line)) continue;
    if (NEGATION_RE.test(line)) continue;
    if (!SELF_PRONOUN_RE.test(line)) continue;
    if (!SELF_FACT_PATTERNS.some((re) => re.test(line))) continue;
    const text = trimFact(line);
    if (contentLength(text) < 3) continue;
    if (VAGUE_FACT_RE.test(text) || META_FACT_RE.test(text)) continue;
    const key = dedupeKey(text);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text.slice(0, 200));
    if (out.length >= 2) break;
  }
  return out;
}

/**
 * 桌宠自己写下的「记忆：…」行。
 *
 * 桌宠没有工具调用能力，只能靠文本标记表态；宿主把标记从气泡里剥掉后，
 * 以 `记忆：内容` 追加进 capture 正文。这里把它捞出来，当成桌宠主动要求记下的事实。
 */
const PET_NOTE_RE = /^记忆[：:]\s*(.+)$/;

export function extractPetNotes(content) {
  const out = [];
  for (const line of String(content ?? '').split(/\r?\n/)) {
    const m = PET_NOTE_RE.exec(line.trim());
    if (!m) continue;
    const text = m[1].trim().slice(0, 200);
    if (contentLength(text) < 2) continue;
    out.push(text);
    if (out.length >= 3) break;
  }
  return out;
}

function nowIso() {
  return new Date().toISOString();
}

/**
 * 条目 id：16 位十六进制。
 *
 * 早先是 8 位（32 位随机），上限调到 5000 条时生日碰撞概率约 0.6%——一旦撞上，
 * `forget(id)` 会删错条目。16 位把这个概率压到可以忽略。
 */
function newId() {
  return randomUUID().replace(/-/g, '').slice(0, 16);
}

/* --------------------------------------------------------------- 记忆库本体 */

/**
 * 建一个记忆库：内存态 + 落盘。
 * 所有写操作都同步落盘（先写临时文件再 rename），桌宠与本插件可能同时写。
 */
export function createStore({ file, limit, dialogLimit, maxTextChars }) {
  const empty = { version: 1, seq: 0, facts: [], dialogs: [], permanent: [], scopes: [] };
  let state = empty;
  let factsLimit = limit;
  let dialogsLimit = dialogLimit;

  function read() {
    let raw;
    try {
      raw = readFileSync(file, 'utf8');
    } catch {
      // 第一次跑 / 文件还没建：安静从空库开始，不留任何痕迹。
      state = { ...empty, facts: [], dialogs: [], permanent: [], scopes: [] };
      return;
    }
    try {
      const parsed = JSON.parse(raw);
      state = {
        version: 1,
        seq: Number(parsed.seq) || 0,
        facts: Array.isArray(parsed.facts) ? parsed.facts : [],
        dialogs: Array.isArray(parsed.dialogs) ? parsed.dialogs : [],
        permanent: Array.isArray(parsed.permanent) ? parsed.permanent : [],
        scopes: Array.isArray(parsed.scopes) ? parsed.scopes : [],
      };
    } catch {
      /**
       * 文件坏了（半截 JSON、被别的程序改成乱码、磁盘出错）。
       *
       * 这里最忌讳「当成空库继续跑」：下一次写入就会用空库覆盖掉原文件，
       * 用户攒了几十条记忆会一次性消失，而且毫无痕迹。所以先把坏文件改名留档，
       * 再从空库启动——坏文件还在，能手改回来。
       */
      state = { ...empty, facts: [], dialogs: [], permanent: [], scopes: [] };
      try {
        renameSync(file, `${file}.corrupt-${Date.now()}`);
      } catch {
        /* 改名失败（权限/占用）就算了，至少不要覆盖它 */
      }
    }
  }

  function persist() {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    renameSync(tmp, file);
  }

  /**
   * 池子超上限时按「每只桌宠各自计数」：谁超过了自己的上限，就删谁自己最老的条目。
   * 没有 scopeId 的遗留条目归到 '' 这一组，不会挤占任何桌宠的名额。
   * 返回被淘汰的条目（全局最老的在前）。
   */
  function cap(pool) {
    const list = state[pool];
    // 永久记忆：没有上限、永不自动淘汰，也不参与任何 FIFO。
    if (pool === 'permanent') return [];
    const max = pool === 'facts' ? factsLimit : dialogsLimit;
    const keyOf = (item) => (item.scopeId ? String(item.scopeId) : '');
    const seen = new Map();
    const keptNewestFirst = [];
    const removedNewestFirst = [];
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const item = list[i];
      const key = keyOf(item);
      const n = (seen.get(key) ?? 0) + 1;
      seen.set(key, n);
      if (n <= max) keptNewestFirst.push(item);
      else removedNewestFirst.push(item);
    }
    if (removedNewestFirst.length === 0) return [];
    keptNewestFirst.reverse();
    list.length = 0;
    list.push(...keptNewestFirst);
    return removedNewestFirst.reverse();
  }

  function push(pool, entry) {
    const snapshotSeq = state.seq;
    state.seq += 1;
    const record = { ...entry, seq: state.seq, createdAt: entry.createdAt ?? nowIso() };
    state[pool].push(record);
    const evicted = cap(pool);
    try {
      persist();
    } catch (error) {
      // 落盘失败就把内存也退回去：留着一条「写了但其实没写」的记录，重启就消失，
      // 用户会以为记住过，比直接报错还坏。被淘汰的条目一并放回原位。
      const index = state[pool].findIndex((item) => item.id === record.id);
      if (index >= 0) state[pool].splice(index, 1);
      if (evicted.length > 0) {
        state[pool].push(...evicted);
        state[pool].sort((a, b) => a.seq - b.seq);
      }
      state.seq = snapshotSeq;
      throw error;
    }
    return { record, evicted };
  }

  return {
    get file() {
      return file;
    },
    get limits() {
      return { facts: factsLimit, dialogs: dialogsLimit };
    },
    load: read,
    counts(scopeId) {
      if (scopeId === undefined || scopeId === null || scopeId === '') {
        return { facts: state.facts.length, dialogs: state.dialogs.length };
      }
      const key = String(scopeId);
      return {
        facts: state.facts.filter((item) => item.scopeId === key).length,
        dialogs: state.dialogs.filter((item) => item.scopeId === key).length,
      };
    },
    /** 永久记忆条数（单独计数，不改动 counts() 的历史返回形状）。 */
    permanentCount(scopeId) {
      if (scopeId === undefined || scopeId === null || scopeId === '') return state.permanent.length;
      const key = String(scopeId);
      return state.permanent.filter((item) => item.scopeId === key).length;
    },
    /** 用户手动写入的永久记忆：仅由面板 UI 调用；不使用上限、永不自动淘汰。 */
    addPermanent({ text, tags = [], scopeId, dedupe = true }) {
      const body = cleanText(text, maxTextChars);
      if (body === '') return undefined;
      const owner = scopeId ? String(scopeId) : '';
      if (dedupe) {
        const key = dedupeKey(body);
        const sameOwner = (item) => (item.scopeId ? String(item.scopeId) : '') === owner;
        const existing = state.permanent.find((item) => sameOwner(item) && dedupeKey(item.text) === key);
        if (existing) return { record: existing, evicted: [], duplicate: true };
      }
      return push('permanent', {
        id: newId(),
        kind: 'permanent',
        text: body,
        tags: Array.isArray(tags) ? tags.map((t) => cleanText(t, 24)).filter(Boolean).slice(0, 8) : [],
        scopeId: scopeId ? String(scopeId) : undefined,
        origin: 'user',
      });
    },
    /** 取出永久记忆（只读；用于面板删除前的权限检查）。 */
    getPermanent(id) {
      return state.permanent.find((item) => item.id === id);
    },
    /** 删除永久记忆：只由用户面板调用，工具层的 forget() 永远不碰永久池。 */
    deletePermanent(id) {
      const index = state.permanent.findIndex((item) => item.id === id);
      if (index < 0) return undefined;
      const [removed] = state.permanent.splice(index, 1);
      try {
        persist();
      } catch (error) {
        state.permanent.splice(index, 0, removed);
        throw error;
      }
      return removed;
    },
    /** 记一条事实。`dedupe` 为真时，与已有事实同义（忽略空白标点）就不重复写。 */
    addFact({ text, kind = 'fact', tags = [], scopeId, dedupe = false }) {
      const body = cleanText(text, maxTextChars);
      if (body === '') return undefined;
      const owner = scopeId ? String(scopeId) : '';
      if (dedupe) {
        const key = dedupeKey(body);
        const sameOwner = (item) => (item.scopeId ? String(item.scopeId) : '') === owner;
        if (state.facts.some((fact) => sameOwner(fact) && dedupeKey(fact.text) === key)) return undefined;
        if (state.dialogs.some((dialog) => sameOwner(dialog) && dedupeKey(dialog.text) === key)) return undefined;
      }
      return push('facts', {
        id: newId(),
        kind: cleanText(kind, 32) || 'fact',
        text: body,
        tags: Array.isArray(tags) ? tags.map((t) => cleanText(t, 24)).filter(Boolean).slice(0, 8) : [],
        scopeId: scopeId ? String(scopeId) : undefined,
      });
    },
    /** 记一条捕获到的对话；sourceId 相同视为同一条（桌宠重试不会写两遍）。 */
    addDialog({ text, scopeId, sourceId }) {
      const body = cleanText(text, maxTextChars);
      if (body === '') return undefined;
      const owner = scopeId ? String(scopeId) : '';
      if (sourceId && state.dialogs.some((d) => d.sourceId === sourceId && (d.scopeId ? String(d.scopeId) : '') === owner)) return undefined;
      return push('dialogs', {
        id: newId(),
        kind: 'dialog',
        text: body,
        scopeId: scopeId ? String(scopeId) : undefined,
        sourceId: sourceId ? String(sourceId) : undefined,
      });
    },
    /** 删一条：池子由 id 前缀推断，找不到就两个池都试。 */
    forget(id) {
      for (const pool of ['facts', 'dialogs']) {
        const index = state[pool].findIndex((item) => item.id === id);
        if (index >= 0) {
          const [removed] = state[pool].splice(index, 1);
          try {
            persist();
          } catch (error) {
            state[pool].splice(index, 0, removed);
            throw error;
          }
          return removed;
        }
      }
      return undefined;
    },
    /** 列出最新的若干条（可按池、按 scope 过滤；给了 scopeId 就只看这只桌宠自己的）。 */
    list({ limit: count = 20, pool = 'all', scopeId } = {}) {
      const pools = pool === 'facts' ? ['facts'] : pool === 'dialogs' ? ['dialogs'] : pool === 'permanent' ? ['permanent'] : ['facts', 'dialogs', 'permanent'];
      const owner = scopeId === undefined || scopeId === null || scopeId === '' ? null : String(scopeId);
      let items = pools.flatMap((p) => state[p]);
      if (owner !== null) items = items.filter((item) => (item.scopeId ? String(item.scopeId) : '') === owner);
      items.sort((a, b) => b.seq - a.seq);
      return items.slice(0, count);
    },
    /**
     * 检索：得分降序，同分新的在前。
     *
     * 事实池带固定加权：用户特意让它记住的一句短话，不该被一堆啰嗦的对话原文挤到召回名额外。
     */
    search({ query, limit: count = 5, scopeId, factBonus = 4 }) {
      const tokens = tokenize(query);
      const items = [...state.facts, ...state.dialogs, ...state.permanent]
        .filter((item) => {
          if (!scopeId) return true;
          // 永久记忆严格属于写入时选中的那只桌宠；旧的无 scope 事实/对话仍只对旧全局视图可见。
          if (item.kind === 'permanent') return item.scopeId === scopeId;
          return !item.scopeId || item.scopeId === scopeId;
        })
        .map((item) => {
          const base = scoreEntry(item, tokens, query);
          // 加权只加在本来就命中的条目上，否则空事实会被判成「命中一切」。
          return { item, score: base === 0 ? 0 : base + (item.kind === 'dialog' ? 0 : factBonus) };
        })
        .filter((hit) => hit.score > 0)
        .sort((a, b) => b.score - a.score || b.item.seq - a.item.seq);
      return items.slice(0, count);
    },
    setLimits({ limit: facts, dialogLimit: dialogs }) {
      if (Number.isFinite(facts)) factsLimit = clampInt(facts, 1, 5000, factsLimit);
      if (Number.isFinite(dialogs)) dialogsLimit = clampInt(dialogs, 1, 20000, dialogsLimit);
      const evicted = [...cap('facts'), ...cap('dialogs')];
      try {
        persist();
      } catch (error) {
        // 落盘失败：把淘汰掉的条目放回池头，别让「只改了内存」这种状态骗人。
        if (evicted.length > 0) {
          for (const item of evicted) {
            const pool = item.kind === 'dialog' ? 'dialogs' : 'facts';
            state[pool].push(item);
            state[pool].sort((a, b) => a.seq - b.seq);
          }
        }
        throw error;
      }
      return evicted;
    },
    /** scope 是桌宠侧的概念：一只宠物一个。先查后建，重复调用得到同一个。 */
    ensureScope({ title, summary = '' }) {
      const name = cleanText(title, 120) || 'dsh-pet';
      const found = state.scopes.find((scope) => scope.title === name);
      if (found) return found;
      const scope = {
        scope_id: `scope-${newId()}`,
        title: name,
        summary: cleanText(summary, 400),
        created_at: nowIso(),
      };
      state.scopes.push(scope);
      persist();
      return scope;
    },
    listScopes(query) {
      const q = String(query ?? '').trim();
      return q === '' ? state.scopes.slice() : state.scopes.filter((scope) => scope.title.includes(q));
    },
    /** 按标题精确找 scope（找不到返回 undefined）。 */
    findScopeByTitle(title) {
      return state.scopes.find((scope) => scope.title === title);
    },
    /** 每个 scope 的条目数（面板的桌宠切换器用）。 */
    scopeStats() {
      const tally = new Map();
      for (const scope of state.scopes) tally.set(scope.scope_id, { facts: 0, dialogs: 0, permanent: 0 });
      for (const fact of state.facts) {
        if (fact.scopeId && tally.has(fact.scopeId)) tally.get(fact.scopeId).facts += 1;
      }
      for (const dialog of state.dialogs) {
        if (dialog.scopeId && tally.has(dialog.scopeId)) tally.get(dialog.scopeId).dialogs += 1;
      }
      for (const item of state.permanent) {
        if (item.scopeId && tally.has(item.scopeId)) tally.get(item.scopeId).permanent += 1;
      }
      return state.scopes.map((scope) => ({
        scope_id: scope.scope_id,
        title: scope.title,
        summary: scope.summary,
        created_at: scope.created_at,
        facts: tally.get(scope.scope_id).facts,
        dialogs: tally.get(scope.scope_id).dialogs,
        permanent: tally.get(scope.scope_id).permanent,
      }));
    },
    snapshot() {
      return state;
    },
  };
}

/* --------------------------------------------------- 桌宠名单与 scope 归属 */

const PET_SCOPE_PREFIX = 'dsh-pet:';

/** 去掉 JSONC 里的注释与尾逗号（字符串里的 // 不动）。只在 JSON.parse 失败时走这里。 */
function stripJsonc(raw) {
  let out = '';
  let inString = false;
  let quote = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (inString) {
      out += ch;
      if (ch === '\\') {
        out += next ?? '';
        i += 1;
      } else if (ch === quote) {
        inString = false;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = true;
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < raw.length && raw[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

/** 读桌宠主配置；文件不在或坏了返回 null。 */
function readMainConfig() {
  try {
    const file = process.env.DSH_PET_MAIN_CONFIG || join(homedir(), '.dsh', 'dsh-pet', 'main-config.jsonc');
    const raw = readFileSync(file, 'utf8');
    try {
      return JSON.parse(raw);
    } catch {
      return JSON.parse(stripJsonc(raw));
    }
  } catch {
    return null;
  }
}

/** 读桌宠配置里的宠物名单（id → 名字）；文件不在或坏了就返回空数组。 */
function readPetProfiles() {
  const cfg = readMainConfig();
  const pets = Array.isArray(cfg?.pets) ? cfg.pets : [];
  return pets
    .filter((pet) => pet && typeof pet.id === 'string' && pet.id !== '')
    .map((pet) => ({ id: pet.id, name: typeof pet.name === 'string' && pet.name !== '' ? pet.name : pet.id }));
}

/**
 * 这只桌宠的回复是否真的会由桌面端念出来（与 dsh-pet 的判定同口径）：
 * 全局 voiceEnabled 打开且宠物 display 含 desktop。关闭/不显示时不等待语音，免得空等。
 */
function voiceEnabledForPet(petId) {
  const cfg = readMainConfig();
  if (!cfg) return false;
  const enabled = cfg?.main?.voiceEnabled ?? cfg?.voiceEnabled;
  if (enabled !== true) return false;
  const pets = Array.isArray(cfg?.pets) ? cfg.pets : [];
  const pet = pets.find((item) => item && String(item.id) === String(petId));
  if (!pet) return false;
  const display = typeof pet.display === 'string' ? pet.display : '';
  return display === 'desktop' || display === 'both';
}

function petScopeTitle(petId) {
  return PET_SCOPE_PREFIX + String(petId);
}

/** 取这只桌宠的 scope，没有就按桌宠侧同一套命名建一个（id 幂等）。 */
function ensurePetScope(store, petId) {
  const id = String(petId ?? '').trim() || 'main';
  const title = petScopeTitle(id);
  return store.findScopeByTitle(title) ?? store.ensureScope({ title, summary: `桌面宠物 ${id} 的对话记忆，由插件自动创建。` });
}

/** 面板/工具用的桌宠总览：配置里的宠物 + scope 里实际条目数；配置里没有、scope 里有的也列出来。 */
function petOverview(store) {
  const stats = store.scopeStats();
  const byScopeId = new Map(stats.map((stat) => [stat.scope_id, stat]));
  const list = [];
  const seen = new Set();
  for (const profile of readPetProfiles()) {
    const scope = store.findScopeByTitle(petScopeTitle(profile.id));
    const stat = scope ? byScopeId.get(scope.scope_id) : null;
    list.push({
      id: profile.id,
      name: profile.name,
      scope_id: scope ? scope.scope_id : null,
      facts: stat ? stat.facts : 0,
      dialogs: stat ? stat.dialogs : 0,
      permanent: stat ? stat.permanent : 0,
    });
    seen.add(profile.id);
  }
  for (const stat of stats) {
    if (!stat.title.startsWith(PET_SCOPE_PREFIX)) continue;
    const id = stat.title.slice(PET_SCOPE_PREFIX.length);
    if (id === '' || seen.has(id)) continue;
    list.push({ id, name: id, scope_id: stat.scope_id, facts: stat.facts, dialogs: stat.dialogs, permanent: stat.permanent });
    seen.add(id);
  }
  return list;
}

/** 把工具参数里的 pet（id 或名字）解析成 { id, name }；省略时取配置里的第一只。 */
function resolvePet(input) {
  const profiles = readPetProfiles();
  const wanted = String(input ?? '').trim();
  if (wanted === '') {
    const first = profiles[0];
    return first ? { id: first.id, name: first.name } : { id: 'main', name: '大肥鱼' };
  }
  const hit =
    profiles.find((pet) => pet.id === wanted) ??
    profiles.find((pet) => pet.name === wanted) ??
    profiles.find((pet) => pet.id.toLowerCase() === wanted.toLowerCase());
  return hit ?? { id: wanted, name: wanted };
}

/* ------------------------------------------------------- PowerContext HTTP 服务 */

/** 构建标记：`GET /health` 会带出来，用来确认「线上跑的是不是刚改的这一版」。 */
const BUILD_TAG = 'portable-2026-12-19.3';
/** dsh-pet 碎碎念生成成功后直接投递的同进程通道（宿主多实例/热重载时比 Cordis 扩展点更可靠）。 */
const WHISPER_CHANNEL = Symbol.for('dsh-pet.longterm-memory.whisper');

const EVIDENCE_HEADER =
  '以下是从长期记忆里检索到的相关信息，供你参考；与用户这次说的话冲突时，以用户为准：';

function sendJson(res, status, body) {
  const payload = JSON.stringify(body ?? null);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function sendHtml(res, status, html) {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': Buffer.byteLength(html),
    'cache-control': 'no-store',
  });
  res.end(html);
}

/** 带状态码的请求错误：坏 JSON 是 400、体积超限是 413，别一律当服务器崩了。 */
class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function readJsonBody(req, maxBytes = 262144) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new HttpError(413, '请求体过大');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (raw === '') return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, '请求体不是合法 JSON');
  }
  // 数组 / 字符串 / null 都是合法 JSON，但不是我们要的对象：当成空对象，
  // 让后面的校验按「字段缺失」处理（否则 body.text 会直接 TypeError → 500）。
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

/**
 * 把桌宠说出的碎碎念写进它自己的短期对话池（dialogs）。
 * 这是给「碎碎念」而不是「梦话」用的；调用方只传碎碎念事件。
 */
export function recordWhisper(store, event, options = {}) {
  const petId = String(event?.petId ?? '').trim();
  const text = cleanText(event?.text, options.maxTextChars ?? 2000);
  if (!petId || !text) return undefined;
  const scope = ensurePetScope(store, petId);
  const ts = Number.isFinite(Number(event?.ts)) ? Number(event.ts) : Date.now();
  return store.addDialog({
    text: `碎碎念：${text}`,
    scopeId: scope.scope_id,
    sourceId: `whisper:${petId}:${ts}`,
  });
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 去掉模型抢着写出的「名字：」前缀，气泡和短期记忆里只留说话内容。 */
export function stripSpeakerPrefix(text, name) {
  const raw = String(text ?? '').trim();
  const who = String(name ?? '').trim();
  if (!who) return raw;
  const n = escapeRegExp(who);
  return raw
    .replace(new RegExp(`^[\\s*]*${n}\\s*[：:]\\s*`), '')
    .replace(new RegExp(`^[【\\[]${n}[】\\]]\\s*`), '')
    .trim();
}

/**
 * 语音闸门：桌面端每句 TTS 真正播完（utterance end）才放行下一轮对话。
 * 等待按 petId + 原文认句；若 startGraceMs 内连开始事件都没收到（语音关了 / 窗口不在），
 * 不当死等；已经开始朗读后最多等到 endTimeoutMs（dsh-pet 自己播完兜底 60s）。
 */
export function createVoiceGate({ startGraceMs = 6000, endTimeoutMs = 90000, now = () => Date.now() } = {}) {
  const waiters = new Map();
  // 每只桌宠最近一句的真实播报状态。dsh-pet 在每次 say 写入后马上开始合成/播报，
  // 插件的 chatWithPet 返回时，start 甚至 end 可能已经先到了；不能用「从现在起等 start」。
  // 用同一 utterance 的 seq 合并 start/end，并给每次事件一个递增版本；
  // arm 时可带 mark(petId) 的版本号，只认这之后的新事件，避免把上一次同文语音的旧 end 当成这一句。
  const lastByPet = new Map();
  let eventVersion = 0;
  const stats = { armed: 0, startEvents: 0, endEvents: 0, ignored: 0, perPet: {} };
  const sameText = (a, b) => String(a ?? '').replace(/\r\n?/g, '\n').trim() === String(b ?? '').replace(/\r\n?/g, '\n').trim();
  function mark(petId) {
    const id = String(petId ?? '').trim();
    return lastByPet.get(id)?.version ?? 0;
  }
  function arm(petId, expected = {}) {
    const id = String(petId ?? '').trim();
    if (!id) throw new Error('voice gate needs petId');
    const at = now();
    // 语音事件的 text 是 say.text 原文；显示给用户的文本可能剥过 [记忆] 标记。
    // 两种口径都收下：内置生成已被宿主剥净（两者相同），第三方生成/回归桩可能仍是原文。
    const expectedTexts = expected.text === undefined
      ? null
      : (Array.isArray(expected.text) ? expected.text : [expected.text]).map((t) => String(t));
    const matchesExpected = (text) => expectedTexts === null || expectedTexts.some((t) => sameText(text, t));
    const includeRecent = expected.includeRecent === true;
    const since = Number.isFinite(expected.since) ? expected.since : null;
    const recent = lastByPet.get(id);
    // since 给定时只认基线之后到达的事件；旧句（哪怕文本相同）不能当作本句已经开播/播完。
    const fresh = Boolean(recent && (since === null || recent.version > since));
    const recentTextMatches = Boolean(fresh && matchesExpected(recent.text));
    // 给「普通回复刚结束，准备因此发起新对话」的调用方用：已经念完就不用再白等 6 秒。
    if (includeRecent && recentTextMatches && recent.ended) {
      stats.armed += 1;
      return {
        petId: id,
        cancel: () => {},
        wait: async () => ({ reason: 'already-ended', heardStart: true, waitedMs: 0 }),
      };
    }
    let resolveDone;
    const done = new Promise((resolve) => {
      resolveDone = resolve;
    });
    const waiter = {
      petId: id,
      matchesExpected,
      started: includeRecent && recentTextMatches && recent.started && !recent.ended,
      ended: false,
      finished: false,
      reason: null,
      at,
      resolve: resolveDone,
      finish: null,
    };
    stats.armed += 1;
    waiter.finish = (reason) => {
      if (waiter.finished) return;
      waiter.finished = true;
      waiter.reason = reason;
      if (waiters.get(id) === waiter) waiters.delete(id);
      resolveDone(reason);
    };
    // 同一只宠物同一时刻只留最新的一句等待者（上一句已被新语音顶掉时由它自己收尾）。
    const previous = waiters.get(id);
    if (previous) previous.finish('replaced');
    waiters.set(id, waiter);
    return {
      petId: id,
      cancel: () => waiter.finish('cancelled'),
      wait: async () => {
        if (!waiter.finished && !waiter.started) {
          let timer;
          await Promise.race([
            done,
            new Promise((resolve) => {
              timer = setTimeout(resolve, startGraceMs);
              timer.unref?.();
            }),
          ]);
          clearTimeout(timer);
          if (!waiter.started && !waiter.finished) waiter.finish('not-started');
        }
        if (!waiter.finished) {
          let timer;
          await Promise.race([
            done,
            new Promise((resolve) => {
              timer = setTimeout(() => waiter.finish('timeout'), endTimeoutMs);
              timer.unref?.();
            }),
          ]);
          clearTimeout(timer);
        }
        return { reason: waiter.reason ?? 'ended', heardStart: waiter.started, waitedMs: now() - at };
      },
    };
  }
  function notify(event) {
    const id = String(event?.petId ?? '').trim();
    const kind = String(event?.kind ?? '');
    const eventText = String(event?.text ?? '');
    if (id && (kind === 'start' || kind === 'end')) {
      const seq = Number.isFinite(Number(event?.seq)) ? Number(event.seq) : null;
      const prior = lastByPet.get(id);
      const sameUtterance = Boolean(prior && seq !== null && prior.seq === seq && sameText(prior.text, eventText));
      const record = sameUtterance
        ? { ...prior, started: prior.started || kind === 'start', ended: prior.ended || kind === 'end', kind: (prior.ended || kind === 'end') ? 'end' : 'start', text: eventText, at: now(), version: ++eventVersion }
        : { seq, started: kind === 'start', ended: kind === 'end', kind, text: eventText, at: now(), version: ++eventVersion };
      lastByPet.set(id, record);
    }
    const waiter = waiters.get(id);
    if (!waiter || waiter.finished) {
      stats.ignored += 1;
      return false;
    }
    if (!waiter.matchesExpected(eventText)) {
      stats.ignored += 1;
      return false;
    }
    if (kind === 'start') {
      waiter.started = true;
      stats.startEvents += 1;
      stats.perPet[id] = { kind, text: String(event.text ?? ''), at: now() };
      return true;
    }
    if (kind === 'end') {
      waiter.started = true;
      waiter.ended = true;
      stats.endEvents += 1;
      stats.perPet[id] = { kind, text: String(event.text ?? ''), at: now() };
      waiter.finish('ended');
      return true;
    }
    stats.ignored += 1;
    return false;
  }
  return { arm, notify, mark, pending: () => waiters.size, stats: () => ({ ...stats, perPet: { ...stats.perPet } }) };
}

/**
 * 模型偶尔把内部的记忆备注写成 [记忆] … / [记忆:…] 而不是宿主约定的单行标记，
 * 普通聊天由宿主剥离；闲聊/小喇叭的气泡、语音与短期记忆统一再过一遍，防止备注混进对话。
 */
export function stripMemoryMarkup(text) {
  let t = String(text ?? '');
  t = t.replace(/^[ \t]*\[记忆[:：]?[^\]\n]*\][^\n]*$/gm, '');
  t = t.replace(/[（(]?\s*\[记忆[:：]\s*[^\]\n]+?\s*\]\s*[）)]?/g, '');
  // 模型偶尔不写冒号，直接另起一行或接在正文后写「[记忆] 内容」；这种备注同样不能进气泡/语音/短期池。
  t = t.replace(/[ \t]*\[记忆\]\s*[:：]?\s*[^\n]*/g, '');
  return t.replace(/\n{3,}/g, '\n\n').trim();
}

/** 把桌宠 capture 过来的「用户：…\n宠物：…」拆成两边；格式不符返回 null。 */
export function parseCapturedTurn(content) {
  const text = String(content ?? '').replace(/\r\n?/g, '\n').trim();
  const marker = '\n宠物：';
  if (!text.startsWith('用户：')) return null;
  const splitAt = text.indexOf(marker, '用户：'.length);
  if (splitAt < 0) return null;
  const userText = text.slice('用户：'.length, splitAt).trim();
  const replyText = text.slice(splitAt + marker.length).trim();
  if (!userText) return null;
  return { userText, replyText };
}

const RELAY_TOPIC_FILLER =
  /^(?:(?:一下|一声|一下下|两句|句话|个话|声|清楚|明白|说清楚|问清楚|讲清楚|这事|那事|这件事|那件事|这个事|那个事)(?:吧|啊|呀|哦)?[\s，,、。.!！~～]*)+$/;

/**
 * 识别主人对桌宠下的「你自己去和它说」类指令。
 * 只认明确的祈使说法（你去/你自己去/你亲自去 + 和/跟/同/与/找 + 对方 + 说/聊/问…），
 * 不把「你能自己去和它说吗」这种询问当成执行命令。
 * 返回匹配到的指令片段与可选的转达内容（指令后面紧跟的话）。
 */
export function detectRelayDirective(userText, { profiles = [], currentPetId = '' } = {}) {
  const raw = String(userText ?? '').replace(/\r\n?/g, '\n').trim();
  if (!raw || raw.length > 600) return null;
  if (/(?:能不能|可不可以|会不会|要不要|怎么不|为什么不|什么时候|你是否|能否)/.test(raw)) return null;
  const politeTag = /(?:好吗|行吗|可以吗|成吗|好不好|行不行|好嘛)[\s?？!！。~～]*$/.test(raw);
  if (/(?:吗|嘛|呢)\s*[?？。.!！~～]*$/.test(raw) && !politeTag) return null;
  const names = profiles
    .filter((pet) => pet && String(pet.id) !== String(currentPetId) && typeof pet.name === 'string' && pet.name.trim() !== '')
    .map((pet) => pet.name.trim());
  const targets = ['它', '牠', '他', '她', 'ta', '对方', '另一个桌宠', '另一只桌宠', ...names];
  const target = `(?:${targets.map((word) => escapeRegExp(word)).join('|')})`;
  const address = '(?:你|您)(?:现在)?(?:可以|能|得|该|就)?(?:自己)?(?:亲自)?';
  const motion = '(?:现在)?(?:就)?(?:赶紧|赶快|快点|快|马上|立刻)?(?:过去|去)?';
  const verb =
    '(?:说说话|说一声|说一下|说两句|说说看|说说|说一说|说话|说|聊聊天|聊聊|聊一聊|聊一下|聊|讲讲话|讲一讲|讲讲|讲|谈一谈|谈谈|谈|问一问|问问|问|告诉|通知|转告|带个话|带句话|传个话|打个招呼|打声招呼|打招呼)';
  const sayPattern = new RegExp(`(${address}${motion}(?:和|跟|同|与|找)${target}(?:去)?${verb})`, 'i');
  const tellPattern = new RegExp(`(${address}${motion}(?:告诉|通知|转告|问问|问)${target})`, 'i');
  const match = raw.match(sayPattern) ?? raw.match(tellPattern);
  if (!match) return null;
  const directive = match[1] ?? match[0];
  const at = match.index ?? raw.indexOf(directive);
  let topic = raw.slice(at + directive.length);
  topic = topic
    .replace(/^[\s，,。.!！:：;；、~～-]+/, '')
    .replace(/[。.!！~～\s]+$/g, '')
    .trim();
  topic = topic.replace(/^(?:啊|呀|哦|吧|哈|嘛)[\s，,、]*/, '').trim();
  if (RELAY_TOPIC_FILLER.test(topic)) topic = '';
  if (/[?？]\s*$/.test(raw) && /^(?:什么|啥|谁|哪|怎么|为什么|几|多少|吗|呢)/.test(topic)) return null;
  if (topic.length > 120) topic = topic.slice(0, 120);
  return { directive, topic };
}

/**
 * 指令前的对话上下文：从这只桌宠自己的短期池里取最近的普通往来（去掉碎碎念），
 * 按时间正序拼好；只用于构造发起对话时第一句的提示词，不额外写入记忆。
 */
export function collectRelayContext(store, scopeId, limitChars = 1100) {
  const picked = [];
  let total = 0;
  for (const item of store.list({ limit: 24, pool: 'dialogs', scopeId })) {
    const text = String(item?.text ?? '').trim();
    if (!text || text.startsWith('碎碎念：')) continue;
    if (total + text.length > limitChars) break;
    picked.push(text);
    total += text.length + 1;
  }
  return picked.reverse().join('\n');
}

/** capture 的 replyText 末尾带了宿主追加的「记忆：…」备注行；语音只念正文，等语音时按正文认句。 */
export function capturedReplyForVoice(replyText) {
  return String(replyText ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/(?:^|\n)记忆：[^\n]*/g, '')
    .trim();
}

export const AUTO_DIALOGUE_MAX_TURNS = 30;

/** 模型用这个独占一行的暗号表示「聊到这儿，没话了」。 */
export function isDialogueEndSignal(text) {
  const raw = String(text ?? '').trim();
  return /^(?:\[\[\s*END\s*\]\]|<\s*END\s*>|【\s*END\s*】|〔\s*END\s*〕|\[\[\s*结束\s*\]\])$/i.test(raw);
}

function dialogueKey(text) {
  return String(text ?? '').replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase();
}

/**
 * 双桌宠对话：manual 是旧面板的手动固定回合；auto 是右键菜单「双宠闲聊」的开关模式。
 * auto 默认关、开一次跑一场；directive 是主人让某只桌宠「自己去找另一只说」触发的场次。
 * 两者都自然收尾：模型说 [[END]] / 空回复 / 同一只连续重复同一句 都提前自然结束，
 * 另设 AUTO_DIALOGUE_MAX_TURNS 句硬上限；每句仍经语音闸门，播完才轮到下一句。
 * 生成时不写 native memory.json、不抽长期/永久事实；每句只进双方各自的短期对话池。
 */
export function createDialogueManager({ store, logger, getChatWithPet, voiceGate = null, isVoiceEnabled = voiceEnabledForPet, isBusy = null, maxAutoTurns = AUTO_DIALOGUE_MAX_TURNS }) {
  let current = null;
  let runToken = 0;
  let stopRequested = false;
  let activeVoice = null;

  const snapshot = () => (current ? JSON.parse(JSON.stringify(current)) : { status: 'idle', messages: [], mode: null, endReason: null });
  const active = () => Boolean(current && (current.status === 'running' || current.status === 'stopping'));

  function start(input = {}) {
    if (active()) throw new HttpError(409, '已有一场对话在进行中，先停止或等它结束');
    if (typeof isBusy === 'function' && isBusy()) throw new HttpError(409, '另一场桌宠对话正在进行中，等它结束再开');
    const chat = getChatWithPet?.();
    if (typeof chat !== 'function') throw new HttpError(503, '桌宠对话服务还没就绪：请在设置里重载一次 dsh-pet');
    const profiles = readPetProfiles();
    const pick = (value, fallback) => {
      const wanted = typeof value === 'string' ? value.trim() : '';
      if (!wanted) return fallback;
      const hit =
        profiles.find((pet) => pet.id === wanted) ??
        profiles.find((pet) => pet.name === wanted) ??
        profiles.find((pet) => pet.id.toLowerCase() === wanted.toLowerCase());
      if (!hit) throw new HttpError(400, `找不到桌宠：${wanted}`);
      return { id: hit.id, name: hit.name };
    };
    const fallbackA = profiles[0] ? { id: profiles[0].id, name: profiles[0].name } : undefined;
    const fallbackB = profiles[1] ? { id: profiles[1].id, name: profiles[1].name } : undefined;
    const first = pick(input.first, fallbackA);
    const second = pick(input.second, fallbackB);
    if (!first || !second) throw new HttpError(400, '需要至少两只桌宠才能开始对话');
    if (first.id === second.id) throw new HttpError(400, '要选两只不同的桌宠来对话');
    const mode = input.mode === 'auto' ? 'auto' : input.mode === 'directive' ? 'directive' : 'manual';
    const natural = mode !== 'manual';
    const turns = natural ? clampInt(input.turns ?? maxAutoTurns, 1, 60, maxAutoTurns) : clampInt(input.turns ?? undefined, 2, 20, 6);
    const topic = cleanText(input.topic ?? '', 120);
    const directiveText = mode === 'directive' ? cleanText(input.directive ?? '', 600) : '';
    const context = mode === 'directive' ? cleanText(input.context ?? '', 1600) : '';
    const sessionId = `dlg-${randomUUID().slice(0, 8)}`;
    runToken += 1;
    const token = runToken;
    stopRequested = false;
    current = {
      id: sessionId,
      status: 'running',
      mode,
      first,
      second,
      topic,
      turns,
      messages: [],
      error: null,
      endReason: null,
      ...(mode === 'directive' ? { askedBy: 'user-directive', directive: directiveText } : {}),
      startedAt: new Date().toISOString(),
      finishedAt: null,
    };
    const session = current;

    const run = async () => {
      let previous = null;
      const lastBySpeaker = new Map();
      const finish = (reason) => {
        session.endReason = reason;
        session.status = 'done';
      };
      try {
        const capTurns = natural ? Math.min(turns, maxAutoTurns) : turns;
        for (let turn = 0; turn < capTurns; turn += 1) {
          if (stopRequested || token !== runToken) break;
          const speaker = turn % 2 === 0 ? first : second;
          const other = turn % 2 === 0 ? second : first;
          const intro = topic ? `这次可以聊「${topic}」。` : '';
          let ask;
          if (previous) {
            ask = `${previous.name}刚刚对你说：「${previous.text}」\n请以${speaker.name}的身份直接回应${previous.name}，只说这一句。`;
          } else if (mode === 'directive') {
            const contextPart = context ? `\n你们刚才聊到的上下文是：\n${context}\n` : '';
            const topicPart = topic ? `\n主人要你转达/接着说的内容是：「${topic}」。` : '';
            ask =
              `主人刚才对你说：「${directiveText}」。${contextPart}${topicPart}\n` +
              `现在请以${speaker.name}的身份主动去对${other.name}说：把主人交代你转达的事直接说给${other.name}听，不要只复述「主人叫我来和你说」这句指令。`;
          } else {
            ask = `现在请以${speaker.name}的身份主动对${other.name}说一句自然简短的话。${intro}`;
          }
          const autoRule =
            natural
              ? `\n这是一场没有主人插话的${mode === 'directive' ? '传话/对话' : '闲聊'}：把该说的话说完、聊到自然没话说就结束，不要硬找话题，也不要重复自己说过的话。如果轮到你时确实没有新话可讲，只回复 [[END]]，不要带其他内容。`
              : '';
          const prompt =
            `你们正在聊天窗口里直接对话。你是${speaker.name}，对方是${other.name}。` +
            `${ask}\n只输出${speaker.name}要说的话，不要加名字前缀，不要写动作或旁白，不要替${other.name}回答。${autoRule}`;
          // 真实播报由宿主写 say 叶子触发，可能比 chatWithPet 的返回值更早到达 /voice-event。
          // 生成前记下该宠物的语音事件基线，返回后按原始回复文本（TTS 念的原文）认领这一句。
          const voiceBaseline = voiceGate ? voiceGate.mark(speaker.id) : 0;
          const result = await chat(speaker.id, prompt, undefined, { dialogue: true });
          if (stopRequested || token !== runToken) break;
          if (!result || result.ok === false) {
            throw new Error(String(result?.message ?? result?.reason ?? '桌宠这次没有生成回复'));
          }
          const rawSpoken = String(result.text ?? '');
          const spokenText = stripMemoryMarkup(rawSpoken);
          const raw = spokenText.trim();
          if (natural) {
            const stripped = stripSpeakerPrefix(raw, speaker.name);
            if (isDialogueEndSignal(stripped)) { finish('natural'); break; }
            if (!stripped) { finish('empty'); break; }
            const key = dialogueKey(stripped);
            if (key && lastBySpeaker.get(speaker.id) === key) { finish('repeat'); break; }
            lastBySpeaker.set(speaker.id, key);
          }
          const text = stripSpeakerPrefix(raw, speaker.name);
          if (!text) throw new Error(`${speaker.name}这次说了空话`);
          // 语音由 chatWithPet 里的 say 叶子触发，念的是未剥前缀的 spokenText；按原句等它播完。
          const voice = voiceGate && isVoiceEnabled(speaker.id)
            ? voiceGate.arm(speaker.id, { text: [rawSpoken, spokenText], includeRecent: true, since: voiceBaseline })
            : null;
          activeVoice = voice;
          const at = new Date().toISOString();
          for (const participant of [first, second]) {
            try {
              const scope = ensurePetScope(store, participant.id);
              store.addDialog({
                text: `${speaker.name}：${text}`,
                scopeId: scope.scope_id,
                sourceId: `dialogue:${sessionId}:${turn}`,
              });
            } catch (error) {
              logger?.warn?.(`[pet-longterm-memory] 记录桌宠对话到 ${participant.name} 的短期记忆失败: ${error?.message ?? error}`);
            }
          }
          session.messages.push({ speakerId: speaker.id, speakerName: speaker.name, text, at });
          previous = { id: speaker.id, name: speaker.name, text };
          if (voice) {
            const outcome = await voice.wait();
            activeVoice = null;
            if (stopRequested || token !== runToken) break;
            if (outcome.reason === 'timeout') {
              logger?.warn?.(`[pet-longterm-memory] 等 ${speaker.name} 语音播完超时，继续下一轮对话`);
            }
          }
        }
        if (session.status === 'running' || session.status === 'stopping') {
          if (stopRequested) session.status = 'stopped';
          else { session.status = 'done'; session.endReason = natural ? 'limit' : 'completed'; }
        }
      } catch (error) {
        session.status = 'error';
        session.error = String(error?.message ?? error);
        logger?.warn?.(`[pet-longterm-memory] 双桌宠对话中断: ${session.error}`);
      } finally {
        activeVoice = null;
        session.finishedAt = new Date().toISOString();
      }
    };
    void run();
    return snapshot();
  }

  function stop() {
    if (active()) {
      stopRequested = true;
      current.status = 'stopping';
      try { activeVoice?.cancel(); } catch { /* 取消失败不影响停止状态 */ }
    }
    return snapshot();
  }

  /**
   * 右键「双宠闲聊」开关。enabled=true 开跑一场，false 停止正在跑的 auto；不传则翻转。
   * 只有 auto 场次归它管，手动场次仍在跑时给出 409，避免误停别的对话。
   */
  function toggleAuto(enabled) {
    const want = typeof enabled === 'boolean' ? enabled : !(active() && current.mode === 'auto');
    if (!want) {
      if (active() && current.mode === 'auto') return stop();
      if (active()) throw new HttpError(409, '当前这场对话不是双宠闲聊，先等它结束');
      return snapshot();
    }
    if (active()) {
      if (current.mode === 'auto') return snapshot();
      throw new HttpError(409, '当前有另一场对话在进行，等它结束再开双宠闲聊');
    }
    return start({ mode: 'auto' });
  }

  return { snapshot, start, stop, toggleAuto, active };
}

const BROADCAST_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
/** 与桌宠宿主自己的图片入参上限一致：解码后约 5 MiB / 7,000,000 base64 字符。 */
const BROADCAST_MAX_BASE64_CHARS = 7000000;
const BROADCAST_MAX_PREVIEW_CHARS = 200000;

/** 校验小喇叭图片附件；base64 必须是标准编码且不是空图。返回仍是普通对象，不落盘。 */
export function parseBroadcastImage(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new HttpError(400, '图片参数不对');
  const { mediaType, data, previewUrl } = raw;
  if (!BROADCAST_IMAGE_TYPES.has(mediaType)) throw new HttpError(400, '图片只支持 PNG / JPEG / WebP / GIF');
  if (typeof data !== 'string' || data === '') throw new HttpError(400, '图片内容为空，请重新选一张');
  if (data.length > BROADCAST_MAX_BASE64_CHARS) throw new HttpError(400, '图片太大，请换一张小一点的');
  let bytes;
  try { bytes = Buffer.from(data, 'base64'); } catch { bytes = Buffer.alloc(0); }
  if (bytes.length === 0 || bytes.toString('base64') !== data) throw new HttpError(400, '图片数据不完整，请重新选一张');
  const preview = typeof previewUrl === 'string'
    && previewUrl.length <= BROADCAST_MAX_PREVIEW_CHARS
    && /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+=*$/.test(previewUrl)
    ? previewUrl : null;
  return { mediaType, data, bytes, previewUrl: preview };
}

/**
 * 小喇叭（群发）：主人发一条，当前桌宠先说、另一只接着说；
 * 每一句都等 TTS 真正播完再轮到下一只/下一条；双方各自的短期对话池都存入同一份完整记录。
 * 只进短期记忆，不抽长期/永久事实。
 */
export function createBroadcastManager({ store, logger, getChatWithPet, voiceGate = null, isVoiceEnabled = voiceEnabledForPet, isBusy = null, saveImageAttachment = null }) {
  let current = null;
  let runToken = 0;
  let activeVoice = null;
  let stopRequested = false;

  const snapshot = () => (current ? JSON.parse(JSON.stringify(current)) : { status: 'idle', messages: [], participants: [] });
  const active = () => Boolean(current && (current.status === 'running' || current.status === 'stopping'));

  function start(input = {}) {
    if (active()) throw new HttpError(409, '上一条小喇叭还在说，等它们说完再发下一条');
    if (typeof isBusy === 'function' && isBusy()) throw new HttpError(409, '桌宠们正在聊天，等这场结束再用小喇叭');
    const chat = getChatWithPet?.();
    if (typeof chat !== 'function') throw new HttpError(503, '桌宠对话服务还没就绪：请在设置里重载一次 dsh-pet');
    const typedText = cleanText(input.text ?? '', 2000);
    const image = parseBroadcastImage(input.attachment ?? input.image);
    if (!typedText && !image) throw new HttpError(400, '要说点什么或者选一张图片，才能用小喇叭');
    const text = image ? (typedText ? `[图片] ${typedText}` : '[图片]') : typedText;
    const promptText = typedText || '主人发来了一张图片，请看着图片回应。';
    const profiles = readPetProfiles();
    if (profiles.length < 2) throw new HttpError(400, '需要至少两只桌宠才能用小喇叭');
    const wanted = String(input.petId ?? input.pet ?? '').trim();
    const from = profiles.find((p) => p.id === wanted) ?? profiles.find((p) => p.name === wanted) ?? profiles[0];
    const participants = [ { id: from.id, name: from.name }, ...profiles.filter((p) => p.id !== from.id).map((p) => ({ id: p.id, name: p.name })) ];
    const sessionId = `cast-${randomUUID().slice(0, 8)}`;
    runToken += 1;
    const token = runToken;
    stopRequested = false;
    const at = new Date().toISOString();
    current = {
      id: sessionId,
      status: 'running',
      from: { id: from.id, name: from.name },
      participants,
      messages: [{ role: 'user', speakerId: 'user', speakerName: '你', text, at, ...(image ? { image: { mediaType: image.mediaType, ...(image.previewUrl ? { previewUrl: image.previewUrl } : {}) } } : {}) }],
      error: null,
      startedAt: at,
      finishedAt: null,
    };
    const session = current;
    // 主人这条先写进每只桌宠自己的短期记忆，再开始生成回复。
    for (const participant of participants) {
      try {
        const scope = ensurePetScope(store, participant.id);
        store.addDialog({ text: `用户：${text}`, scopeId: scope.scope_id, sourceId: `broadcast:${sessionId}:user` });
      } catch (error) {
        logger?.warn?.(`[pet-longterm-memory] 记录群发消息到 ${participant.name} 的短期记忆失败: ${error?.message ?? error}`);
      }
    }

    const run = async () => {
      try {
        let imageRef;
        if (image) {
          if (typeof saveImageAttachment !== 'function') throw new Error('图片发送服务未就绪：请重载长期记忆插件和桌宠');
          imageRef = await saveImageAttachment({ mediaType: image.mediaType, bytes: new Uint8Array(image.bytes) });
          if (imageRef === undefined || imageRef === null) throw new Error('附件服务没有返回图片引用');
        }
        for (let index = 0; index < participants.length; index += 1) {
          if (stopRequested || token !== runToken) break;
          const speaker = participants[index];
          const others = participants.filter((p) => p.id !== speaker.id).map((p) => p.name);
          const record = session.messages
            .map((m) => `${m.role === 'user' ? '主人' : m.speakerName}：${m.text}`)
            .join('\n');
          const visualHint = image && !typedText ? `\n${promptText}` : '';
          const prompt =
            `这是一条群发给桌宠们的「小喇叭」消息，${others.join('、')}也能看到完整记录。你是${speaker.name}。\n` +
            `目前记录：\n${record}${visualHint}\n` +
            `请以${speaker.name}的身份直接回应用户，只说你要说的这一句；不要加名字前缀，不要写动作或旁白，不要替${others.join('、')}回答。`;
          const voiceBaseline = voiceGate ? voiceGate.mark(speaker.id) : 0;
          const result = await chat(speaker.id, prompt, imageRef, { dialogue: true });
          if (stopRequested || token !== runToken) break;
          if (!result || result.ok === false) {
            throw new Error(String(result?.message ?? result?.reason ?? `${speaker.name}这次没有生成回复`));
          }
          const rawSpoken = String(result.text ?? '');
          const spokenText = stripMemoryMarkup(rawSpoken);
          const reply = stripSpeakerPrefix(spokenText.trim(), speaker.name);
          if (!reply) throw new Error(`${speaker.name}这次说了空话`);
          const voice = voiceGate && isVoiceEnabled(speaker.id)
            ? voiceGate.arm(speaker.id, { text: [rawSpoken, spokenText], includeRecent: true, since: voiceBaseline })
            : null;
          activeVoice = voice;
          const replyAt = new Date().toISOString();
          for (const participant of participants) {
            try {
              const scope = ensurePetScope(store, participant.id);
              store.addDialog({ text: `${speaker.name}：${reply}`, scopeId: scope.scope_id, sourceId: `broadcast:${sessionId}:${index}` });
            } catch (error) {
              logger?.warn?.(`[pet-longterm-memory] 记录小喇叭回复到 ${participant.name} 的短期记忆失败: ${error?.message ?? error}`);
            }
          }
          // 语音由 chatWithPet 的 say 叶子触发，先让气泡/消息落下来，再等它念完。
          session.messages.push({ role: 'pet', speakerId: speaker.id, speakerName: speaker.name, text: reply, at: replyAt });
          if (voice) {
            const outcome = await voice.wait();
            activeVoice = null;
            if (stopRequested || token !== runToken) break;
            if (outcome.reason === 'timeout') logger?.warn?.(`[pet-longterm-memory] 等 ${speaker.name} 语音播完超时，继续小喇叭下一位`);
          }
        }
        if (session.status === 'running' || session.status === 'stopping') session.status = stopRequested ? 'stopped' : 'done';
      } catch (error) {
        session.status = 'error';
        session.error = String(error?.message ?? error);
        logger?.warn?.(`[pet-longterm-memory] 小喇叭中断: ${session.error}`);
      } finally {
        activeVoice = null;
        session.finishedAt = new Date().toISOString();
      }
    };
    void run();
    return snapshot();
  }

  function stop() {
    if (active()) {
      stopRequested = true;
      current.status = 'stopping';
      try { activeVoice?.cancel(); } catch { /* 取消失败不影响停止状态 */ }
    }
    return snapshot();
  }

  return { snapshot, start, stop, active };
}

/**
 * 起 HTTP 服务：实现桌宠 PowerContext 客户端用到的那几个端点，
 * 外加本插件自己的 /memories 管理端点。
 * @returns {{ url: string, close: () => Promise<void> }}
 */
export function startServer({
  store,
  host,
  port,
  token,
  captureDialogs,
  recallLimit,
  logger,
  getChatWithPet,
  getAttachmentSink = null,
  uiKey: providedUiKey,
  voiceGate: providedVoiceGate,
}) {
  const uiKey = providedUiKey ?? randomUUID();
  const uiAllowed = (req) => String(req.headers['x-petmem-ui'] ?? '') === uiKey;
  const voiceGate = providedVoiceGate ?? createVoiceGate({ logger });
  let broadcast = null;
  const dialogue = createDialogueManager({ store, logger, getChatWithPet, voiceGate, isBusy: () => Boolean(broadcast && broadcast.active()) });
  // 图片走宿主同一套附件服务落盘：拿到宿主引用后，同一份图片引用同时交给两只桌宠的视觉输入。
  const saveImageAttachment = async ({ mediaType, bytes }) => {
    const sink = typeof getAttachmentSink === 'function' ? getAttachmentSink() : undefined;
    if (typeof sink?.saveImages !== 'function') throw new HttpError(503, '当前会话没有可用的图片附件服务，图片发不出去');
    const maxBytes = sink.imageLimits?.maxImageBytes;
    if (Number.isFinite(maxBytes) && maxBytes > 0 && bytes.length > maxBytes) throw new HttpError(400, `图片太大（上限 ${maxBytes} 字节），请压缩或换一张`);
    const [ref] = await sink.saveImages([{ data: bytes, mediaType }]);
    if (ref === undefined || ref === null) throw new Error('附件服务没有返回图片引用');
    return ref;
  };
  broadcast = createBroadcastManager({ store, logger, getChatWithPet, voiceGate, isBusy: () => dialogue.active(), saveImageAttachment });
  let relayPending = false;

  /**
   * 主人对某只桌宠说「你自己去和它说」后，capture 里会出现这一轮的用户原文。
   * 不另开 HTTP 入口：由桌宠本轮真实回复的 capture 驱动，先等它把这句回应念完，再由它发起
   * 一场 directive 对话（对方是配置里的另一只桌宠）。返回触发摘要给 /v1/sources/content 响应，
   * 正常桌宠侧忽略额外字段；重复 capture（duplicate）不会重复开。
   */
  function relayFromDirective({ scopeId, content, allow, context: providedContext }) {
    if (!allow || !scopeId) return null;
    const profiles = readPetProfiles();
    const speaker = profiles.find((pet) => store.findScopeByTitle(petScopeTitle(pet.id))?.scope_id === scopeId);
    if (!speaker) return null;
    const turn = parseCapturedTurn(content);
    if (!turn) return null;
    const found = detectRelayDirective(turn.userText, { profiles, currentPetId: speaker.id });
    if (!found) return null;
    const other = profiles.find((pet) => pet.id !== speaker.id);
    if (!other) return { status: 'no-other-pet', speaker: { id: speaker.id, name: speaker.name } };
    if (relayPending || dialogue.active() || broadcast.active()) {
      return { status: 'busy', speaker: { id: speaker.id, name: speaker.name }, target: { id: other.id, name: other.name } };
    }
    const chat = typeof getChatWithPet === 'function' ? getChatWithPet() : undefined;
    if (typeof chat !== 'function') {
      logger?.warn?.('[pet-longterm-memory] 收到「自己去和它说」指令，但桌宠对话服务还没就绪');
      return { status: 'unavailable', speaker: { id: speaker.id, name: speaker.name }, target: { id: other.id, name: other.name } };
    }
    const context = typeof providedContext === 'string' ? providedContext : collectRelayContext(store, scopeId);
    relayPending = true;
    // 等这只桌宠把刚才对主人的回复念完；已经开播/已经念完都能由 includeRecent 认出来。
    const expected = capturedReplyForVoice(turn.replyText);
    const voice =
      voiceEnabledForPet(speaker.id) && expected !== ''
        ? voiceGate.arm(speaker.id, { text: expected, includeRecent: true })
        : null;
    const start = async () => {
      try {
        if (voice) {
          const outcome = await voice.wait();
          if (outcome.reason === 'timeout') {
            logger?.warn?.(`[pet-longterm-memory] 等 ${speaker.name} 回复语音播完超时，仍继续发起传话对话`);
          }
        }
        if (dialogue.active() || broadcast.active()) {
          logger?.warn?.('[pet-longterm-memory] 传话尚未开始，已有别的桌宠对话在进行，跳过本次指令');
          return;
        }
        dialogue.start({
          first: speaker.id,
          second: other.id,
          mode: 'directive',
          topic: found.topic,
          directive: turn.userText,
          context,
        });
      } catch (error) {
        logger?.warn?.(`[pet-longterm-memory] 根据指令发起双宠对话失败: ${error?.message ?? error}`);
      } finally {
        relayPending = false;
      }
    };
    void start();
    return {
      status: 'queued',
      speaker: { id: speaker.id, name: speaker.name },
      target: { id: other.id, name: other.name },
      topic: found.topic,
    };
  }
  /**
   * 鉴权：配了 token 就认 `Authorization: Bearer <token>`，另外也认 `?token=`——
   * 桌宠的「查看记忆」窗口只会拿到裸地址，没这条兜底通道，配了 token 面板就打不开。
   */
  const authorized = (req, url) => {
    if (!token) return true;
    if (String(req.headers.authorization ?? '') === `Bearer ${token}`) return true;
    return url.searchParams.get('token') === token;
  };
  /** 面板页面本身不含数据，允许直接取；把令牌塞进页面，让它自己的请求带得上。 */
  const jsLiteral = (value) =>
    JSON.stringify(value)
      .replace(/</g, '\\u003c')
      .replace(/\u2028/g, '\\u2028')
      .replace(/\u2029/g, '\\u2029');
  const pageHtml = () =>
    MEMORY_PAGE_HTML.split('__PETMEM_TOKEN__').join(jsLiteral(token)).split('__PETMEM_UI_KEY__').join(jsLiteral(uiKey));

  const server = createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? '/', `http://${host}:${port}`);
        const path = url.pathname.replace(/\/+$/, '') || '/';

        // --- 网页面板：桌宠那边没有记忆列表，要看得见只能这边给
        // 页面是纯静态、不含任何记忆内容，所以不吃鉴权；它自己的接口调用带令牌（见 pageHtml）。
        if (req.method === 'GET' && path === '/') {
          sendHtml(res, 200, pageHtml());
          return;
        }

        // --- 桌面端语音播报回执（start / end）：renderer 用 no-cors text/plain 发来，不携带令牌。
        // 只用于放行双桌宠对话的下一轮，不写任何记忆；即使被本地进程伪造，最多只是让等待提前结束。
        if (req.method === 'POST' && path === '/voice-event') {
          const body = await readJsonBody(req);
          const handled = voiceGate.notify({
            petId: body.petId,
            kind: body.kind,
            text: body.text,
            seq: body.seq,
          });
          sendJson(res, 200, { ok: true, handled });
          return;
        }

        if (!authorized(req, url)) {
          sendJson(res, 401, { error: 'unauthorized' });
          return;
        }

        // --- 健康检查
        if (req.method === 'GET' && path === '/health') {
          const counts = store.counts();
          sendJson(res, 200, {
            ok: true,
            build: BUILD_TAG,
            facts: counts.facts,
            dialogs: counts.dialogs,
            permanent: store.permanentCount(),
            limits: store.limits,
            dataFile: store.file,
            evidenceHeader: EVIDENCE_HEADER,
            features: ['permanent', 'dialogue', 'whisper-short-term', 'directive-relay'],
            voice: voiceGate.stats(),
          });
          return;
        }

        // --- 桌宠 scope：先查后建
        if (req.method === 'GET' && path === '/v1/scopes') {
          const query = url.searchParams.get('query') ?? '';
          const limit = clampInt(url.searchParams.get('limit') ?? undefined, 1, 200, 50);
          const items = store
            .listScopes(query)
            .slice(0, limit)
            .map((scope) => ({
              scope_id: scope.scope_id,
              title: scope.title,
              summary: scope.summary,
              created_at: scope.created_at,
            }));
          sendJson(res, 200, { items });
          return;
        }
        if (req.method === 'POST' && path === '/v1/scopes') {
          const body = await readJsonBody(req);
          const scope = store.ensureScope({ title: body.title, summary: body.summary });
          sendJson(res, 200, { scope_id: scope.scope_id, title: scope.title, created_at: scope.created_at });
          return;
        }

        // --- 原子记忆检索：桌宠每轮召回的主体
        if (req.method === 'POST' && path === '/v1/atomic-memory/search') {
          const body = await readJsonBody(req);
          const query = String(body.query ?? '');
          const limit = clampInt(body.limit ?? undefined, 1, 50, recallLimit);
          const hits = store.search({ query, limit, scopeId: body.scope_id }).map((hit) => ({
            score: hit.score,
            memory: {
              id: hit.item.id,
              kind: hit.item.kind,
              text: hit.item.text,
              created_at: hit.item.createdAt,
            },
          }));
          sendJson(res, 200, { hits });
          return;
        }

        // --- 主题记忆：本插件不做多轮摘要，返回空数组（桌宠按「查到了但没命中」处理）
        if (req.method === 'POST' && path === '/v1/topic-memory/search') {
          await readJsonBody(req);
          sendJson(res, 200, { hits: [] });
          return;
        }

        // --- 桌宠把一轮对话写进来：进对话池，同样受上限约束
        if (req.method === 'POST' && path === '/v1/sources/content') {
          const body = await readJsonBody(req);
          const content = String(body.content ?? '');
          // 「你自己去和它说」类指令：取加上本轮之前的上下文，稍后触发时不会把指令本身混进去。
          const relayContext = body.scope_id ? collectRelayContext(store, body.scope_id) : '';
          // 「用户让我记住某件事」只能在 Capture 这一步落地：PowerContext 契约没有主动写入接口。
          // 桌宠自己的「记忆：…」标记同批写入——它没有工具调用，只能靠文本表态。
          // 先抽事实再写对话，抽到的每条都走判重，同一句话不会重复记。
          const petNotes = extractPetNotes(content);
          const rememberFacts = extractRememberFacts(content);
          // 没有明确「记住」指令时，退一步看用户是不是在陈述自己的事；有指令就以指令为准，免同一句写两遍。
          const selfFacts = rememberFacts.length > 0 ? [] : extractSelfFacts(content);
          const remembered = rememberFacts
            .map((text) => store.addFact({ text, kind: 'fact', tags: ['auto', 'from-chat'], scopeId: body.scope_id, dedupe: true }))
            .concat(
              selfFacts.map((text) =>
                store.addFact({ text, kind: 'fact', tags: ['auto', 'self-fact'], scopeId: body.scope_id, dedupe: true }),
              ),
            )
            .concat(
              petNotes.map((text) =>
                store.addFact({ text, kind: 'fact', tags: ['auto', 'from-pet'], scopeId: body.scope_id, dedupe: true }),
              ),
            )
            .filter(Boolean)
            .map((written) => written.record.id);
          if (!captureDialogs) {
            const directive = relayFromDirective({ scopeId: body.scope_id, content, allow: true, context: relayContext });
            sendJson(res, 202, { accepted: false, reason: 'captureDialogs=false', remembered, ...(directive ? { directive } : {}) });
            return;
          }
          const written = store.addDialog({
            text: content,
            scopeId: body.scope_id,
            sourceId: body.source_id,
          });
          const directive = written
            ? relayFromDirective({ scopeId: body.scope_id, content, allow: true, context: relayContext })
            : null;
          sendJson(res, 202, {
            accepted: Boolean(written),
            duplicate: written === undefined,
            id: written?.record.id,
            evicted: written?.evicted.length ?? 0,
            remembered,
            ...(directive ? { directive } : {}),
          });
          return;
        }

        // --- 本插件自己的管理端点
        if (req.method === 'GET' && path === '/memories') {
          const limit = clampInt(url.searchParams.get('limit') ?? undefined, 1, 500, 20);
          const pool = url.searchParams.get('pool') ?? 'all';
          const query = url.searchParams.get('query');
          // scope 过滤：面板按桌宠看时带 ?pet=<id>（或 ?scope_id=<scope_id>）；两个都不带就是旧的全库视图。
          const petParam = String(url.searchParams.get('pet') ?? '').trim();
          const scopeParam = String(url.searchParams.get('scope_id') ?? '').trim();
          const scoped = petParam !== '' || scopeParam !== '';
          let scopeId = '';
          if (scopeParam !== '') scopeId = scopeParam;
          else if (petParam !== '') {
            // 允许 ?pet=大肥鱼 这种按名字查；不认识的按 id 处理，查不到就是空视图。
            const found = store.findScopeByTitle(petScopeTitle(resolvePet(petParam).id));
            scopeId = found ? found.scope_id : '';
          }
          const emptyScope = scoped && scopeId === '';
          const items = emptyScope
            ? []
            : query
              ? store.search({ query, limit, scopeId: scopeId || undefined }).map((hit) => ({ ...hit.item, score: hit.score }))
              : store.list({ limit, pool, scopeId: scopeId || undefined });
          sendJson(res, 200, {
            items,
            limits: store.limits,
            counts: emptyScope ? { facts: 0, dialogs: 0 } : store.counts(scopeId || undefined),
            permanent: emptyScope ? 0 : store.permanentCount(scopeId || undefined),
            scope: scopeId || null,
            pets: petOverview(store),
          });
          return;
        }
        if (req.method === 'POST' && path === '/memories/permanent') {
          if (!uiAllowed(req)) {
            sendJson(res, 403, { error: 'forbidden', hint: '永久记忆只能在面板里由用户手动添加' });
            return;
          }
          const body = await readJsonBody(req);
          if (typeof body.text !== 'string') throw new HttpError(400, 'text 必须是字符串');
          let scopeId = typeof body.scope_id === 'string' && body.scope_id.trim() !== '' ? body.scope_id.trim() : undefined;
          if (scopeId === undefined) {
            scopeId = ensurePetScope(store, resolvePet(typeof body.pet === 'string' ? body.pet.trim() : undefined).id).scope_id;
          }
          const written = store.addPermanent({ text: body.text, tags: body.tags, scopeId, dedupe: true });
          if (!written) {
            sendJson(res, 400, { error: 'text 不能为空' });
            return;
          }
          sendJson(res, 201, {
            id: written.record.id,
            duplicate: written.duplicate === true,
            permanent: store.permanentCount(scopeId),
            scope: scopeId,
          });
          return;
        }
        if (req.method === 'POST' && path === '/memories') {
          const body = await readJsonBody(req);
          if (typeof body.text !== 'string') throw new HttpError(400, 'text 必须是字符串');
          let scopeId = typeof body.scope_id === 'string' && body.scope_id.trim() !== '' ? body.scope_id.trim() : undefined;
          if (scopeId === undefined && typeof body.pet === 'string' && body.pet.trim() !== '') {
            scopeId = ensurePetScope(store, resolvePet(body.pet.trim()).id).scope_id;
          }
          const written = store.addFact({
            text: body.text,
            kind: body.kind,
            tags: body.tags,
            scopeId,
          });
          if (!written) {
            sendJson(res, 400, { error: 'text 不能为空' });
            return;
          }
          sendJson(res, 201, {
            id: written.record.id,
            evicted: written.evicted.map((item) => item.id),
            counts: store.counts(scopeId),
            scope: scopeId ?? null,
            limits: store.limits,
          });
          return;
        }
        if (req.method === 'DELETE' && path.startsWith('/memories/')) {
          let id;
          try {
            id = decodeURIComponent(path.slice('/memories/'.length));
          } catch {
            throw new HttpError(400, 'id 的百分号转义不合法');
          }
          if (store.getPermanent(id)) {
            if (!uiAllowed(req)) {
              sendJson(res, 403, { error: 'forbidden', hint: '永久记忆只能在面板里由用户手动删除' });
              return;
            }
            const removed = store.deletePermanent(id);
            sendJson(res, removed ? 200 : 404, removed ? { deleted: removed.id, permanent: store.permanentCount(removed.scopeId) } : { error: 'not-found' });
            return;
          }
          const removed = store.forget(id);
          sendJson(res, removed ? 200 : 404, removed ? { deleted: removed.id, counts: store.counts() } : { error: 'not-found' });
          return;
        }
        if (req.method === 'GET' && path === '/dialogue') {
          sendJson(res, 200, dialogue.snapshot());
          return;
        }
        if (req.method === 'POST' && path === '/dialogue/toggle') {
          if (!uiAllowed(req)) {
            sendJson(res, 403, { error: 'forbidden', hint: '双宠闲聊只能由用户从桌宠右键菜单开关' });
            return;
          }
          const body = await readJsonBody(req);
          sendJson(res, 200, dialogue.toggleAuto(typeof body.enabled === 'boolean' ? body.enabled : undefined));
          return;
        }
        if (req.method === 'GET' && path === '/broadcast') {
          sendJson(res, 200, broadcast.snapshot());
          return;
        }
        if (req.method === 'POST' && path === '/broadcast') {
          if (!uiAllowed(req)) {
            sendJson(res, 403, { error: 'forbidden', hint: '小喇叭只能由用户从桌宠菜单发起' });
            return;
          }
          const body = await readJsonBody(req, 8 * 1024 * 1024);
          sendJson(res, 200, broadcast.start(body));
          return;
        }
        if (req.method === 'POST' && path === '/broadcast/stop') {
          if (!uiAllowed(req)) {
            sendJson(res, 403, { error: 'forbidden', hint: '小喇叭只能由用户从桌宠菜单停止' });
            return;
          }
          await readJsonBody(req);
          sendJson(res, 200, broadcast.stop());
          return;
        }
        if (req.method === 'POST' && path === '/dialogue/start') {
          if (!uiAllowed(req)) {
            sendJson(res, 403, { error: 'forbidden', hint: '双桌宠对话只能由用户在面板里手动发起' });
            return;
          }
          const body = await readJsonBody(req);
          sendJson(res, 200, dialogue.start(body));
          return;
        }
        if (req.method === 'POST' && path === '/dialogue/stop') {
          if (!uiAllowed(req)) {
            sendJson(res, 403, { error: 'forbidden', hint: '双桌宠对话只能由用户在面板里手动停止' });
            return;
          }
          await readJsonBody(req);
          sendJson(res, 200, dialogue.stop());
          return;
        }
        if (path === '/memories/config') {
          if (req.method === 'GET') {
            sendJson(res, 200, { limits: store.limits, counts: store.counts() });
            return;
          }
          if (req.method === 'POST') {
            const body = await readJsonBody(req);
            const evicted = store.setLimits({ limit: Number(body.limit), dialogLimit: Number(body.dialogLimit) });
            sendJson(res, 200, {
              limits: store.limits,
              counts: store.counts(),
              evicted: evicted.map((item) => item.id),
            });
            return;
          }
        }

        sendJson(res, 404, { error: 'not-found', path });
      } catch (error) {
        const status = error instanceof HttpError ? error.status : 500;
        if (status === 500) {
          logger?.warn?.(`[pet-longterm-memory] 请求处理失败 ${req.method} ${req.url}: ${error?.message ?? error}`);
        }
        // 只有我们自己抛的 HttpError 才把 message 回给调用方；其它一律 internal，
        // 免得把文件路径、内部状态这类东西顺着错误响应漏出去。
        try {
          sendJson(res, status, { error: status === 500 ? 'internal' : String(error?.message ?? error) });
        } catch {
          /* 连接已断，忽略 */
        }
      }
    })();
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      server.unref?.();
      const address = server.address();
      const boundPort = typeof address === 'object' && address ? address.port : port;
      resolve({
        url: `http://${host}:${boundPort}`,
        port: boundPort,
        close: () =>
          new Promise((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

/* ------------------------------------------------------------------ 插件入口 */

export async function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...(config ?? {}) };
  const logger = ctx.logger ?? console;
  // 随包自带 dsh-pet 兼容补丁：安装后自动补齐原生菜单/小窗/附件入口，幂等并保留备份。
  // 只适配 0.4.14；升级到其它版本时不写入，仅报告不支持。首次补丁后重启 DSH 生效。
  if (cfg.autoPatchDshPet !== false) {
    try {
      ensureDshPetCompat({ petDir: cfg.petDir ?? '', logger });
    } catch (error) {
      logger.warn?.(`[pet-longterm-memory] dsh-pet 兼容检查失败: ${error?.message ?? error}`);
    }
  }
  const dataFile = cfg.dataFile && String(cfg.dataFile).trim() !== '' ? String(cfg.dataFile) : defaultDataFile();

  const store = createStore({
    file: dataFile,
    limit: clampInt(cfg.limit, 1, 5000, DEFAULTS.limit),
    dialogLimit: clampInt(cfg.dialogLimit, 1, 20000, DEFAULTS.dialogLimit),
    maxTextChars: clampInt(cfg.maxTextChars, 50, 20000, DEFAULTS.maxTextChars),
  });
  store.load();

  const disposers = [];
  let endpoint = `http://${cfg.host}:${cfg.port}`;
  let serverState = 'starting';
  let petRuntime = null;
  let hookedPetApi = null;
  let petExtensionDisposer = null;
  let petHookTimer = null;
  let disposed = false;
  const ingestWhisper = (event) => {
    try {
      return recordWhisper(store, event);
    } catch (error) {
      logger.warn?.(`[pet-longterm-memory] 碎碎念写入短期记忆失败: ${error?.message ?? error}`);
      return undefined;
    }
  };
  globalThis[WHISPER_CHANNEL] = ingestWhisper;
  disposers.push(() => { if (globalThis[WHISPER_CHANNEL] === ingestWhisper) delete globalThis[WHISPER_CHANNEL]; });

  // 接入 dsh-pet 的扩展点：桌面端目前运行的是 lib/ 的非 web 构建，HTTP 宿主路由又带鉴权，
  // 所以通过 petApi7340 暴露的进程内扩展点拿「碎碎念事件」和「直接对话」。
  // 宿主 reload 会替换 petApi7340 对象：必须持续比对身份并重新注册，不能只接一次。
  const hookPet = () => {
    if (disposed) return true;
    const petApi = ctx.get?.('petApi7340');
    const extensions = petApi?.extensions;
    if (typeof extensions?.register !== 'function') return false;
    try {
      // dsh-pet 重载时 Cordis 的 service 代理对象身份可能保持不变，不能靠对象身份判断内部实例已更换。
      // 每拍都先摘掉上一拍的钩子、再重新注册，保证钩子落在当前正在运行的 dsh-pet 实例里。
      try { petExtensionDisposer?.(); } catch { /* 旧实例已卸载 */ }
      petExtensionDisposer = null;
      const off = extensions.register({
        onReady(runtime) {
          petRuntime = runtime;
        },
        onWhisper(event) {
          ingestWhisper(event);
        },
      });
      petExtensionDisposer = typeof off === 'function' ? off : null;
      hookedPetApi = petApi;
    } catch (error) {
      logger.warn?.(`[pet-longterm-memory] 接入 dsh-pet 扩展点失败: ${error?.message ?? error}`);
      return false;
    }
    return true;
  };
  hookPet();
  petHookTimer = setInterval(() => { hookPet(); }, 500);
  petHookTimer.unref?.();
  disposers.push(() => {
    if (petHookTimer) clearInterval(petHookTimer);
    petHookTimer = null;
  });
  disposers.push(() => {
    try {
      petExtensionDisposer?.();
    } catch {
      /* 卸载时忽略 */
    }
    petExtensionDisposer = null;
    hookedPetApi = null;
  });

  // HTTP 服务：桌宠靠它拿记忆。端口被占时只降级提示，工具照常可用。
  try {
    const server = await startServer({
      store,
      host: String(cfg.host ?? '127.0.0.1'),
      port: clampInt(cfg.port, 1, 65535, DEFAULTS.port),
      token: String(cfg.token ?? ''),
      captureDialogs: cfg.captureDialogs !== false,
      recallLimit: clampInt(cfg.recallLimit, 1, 50, DEFAULTS.recallLimit),
      logger,
      getChatWithPet: () => petRuntime?.chatWithPet,
      getAttachmentSink: () => {
        try {
          const get = ctx.get;
          if (typeof get === 'function') return get.call(ctx, 'attachments', false);
          return ctx.attachments;
        } catch { return undefined; }
      },
    });
    endpoint = server.url;
    serverState = 'listening';
    disposers.push(server.close);
    logger.info?.(`[pet-longterm-memory] 已监听 ${endpoint}（事实上限 ${store.limits.facts}，对话上限 ${store.limits.dialogs}）`);
  } catch (error) {
    serverState = `failed: ${error?.message ?? error}`;
    logger.warn?.(
      `[pet-longterm-memory] 监听 ${cfg.host}:${cfg.port} 失败（${error?.message ?? error}）；工具仍可用，桌宠暂时接不上。`,
    );
  }

  /* ---- 工具 ---- */

  const describe = (item) => `#${item.id} [${item.kind}] ${item.text}`;

  const definitions = [
    {
      name: 'pet_memory_add',
      description:
        '把一件事写进某只桌宠的长期记忆（持久化，重启和换会话都不丢）。用户说「记住 / 别忘了 / 以后都要 / 我的偏好是」时用它。每只桌宠的记忆互相独立、各自计数上限，超出时只删这只桌宠自己最早的一条。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          pet: { type: 'string', description: '桌宠的 id 或名字（例如 main / 大肥鱼）。省略时记到第一只桌宠（默认 main）名下。' },
          text: { type: 'string', description: '要记住的内容，一句话说清；越具体越好（人物、时间、偏好、约定）。' },
          kind: { type: 'string', description: '条目类型，例如 fact / preference / promise / profile，默认 fact。' },
          tags: { type: 'array', items: { type: 'string' }, description: '可选标签，便于以后检索，最多 8 个。' },
        },
        required: ['text'],
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
      },
      isConcurrencySafe: () => false,
      async execute(args = {}) {
        const chosen = resolvePet(args.pet);
        let written;
        try {
          written = store.addFact({ text: args.text, kind: args.kind, tags: args.tags, scopeId: ensurePetScope(store, chosen.id).scope_id });
        } catch (error) {
          // 磁盘满 / 文件被占用 / 目录没权限：把原因说出来，别让工具调用直接炸掉整个回合。
          return { text: `没写进去：落盘失败（${error?.message ?? error}）。这条没有留在内存里，磁盘恢复后可以重试。`, ok: false };
        }
        if (!written) return { text: '没写进去：text 为空。', ok: false };
        const counts = store.counts(written.record.scopeId);
        const evicted = written.evicted;
        const lines = [
          `已记住（${chosen.name}）#${written.record.id}（${written.record.kind}）：${written.record.text}`,
          `「${chosen.name}」当前长期记忆 ${counts.facts}/${store.limits.facts} 条。`,
        ];
        if (evicted.length > 0) {
          lines.push(`已超出上限，按 FIFO 删除最早 ${evicted.length} 条：${evicted.map((item) => '#' + item.id).join('、')}`);
        }
        return { text: lines.join('\n'), ok: true, id: written.record.id, pet: chosen.id, evicted: evicted.length };
      },
    },
    {
      name: 'pet_memory_list',
      description: '查看某只桌宠长期记忆里的条目（新的在前），可带关键词检索。每只桌宠各自独立；看还剩多少空位时也用它。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          pet: { type: 'string', description: '桌宠的 id 或名字（例如 main / 大肥鱼）。省略时看第一只桌宠（默认 main）。' },
          query: { type: 'string', description: '可选关键词；给了就按相关度检索，不给就按新旧列。' },
          limit: { type: 'integer', minimum: 1, maximum: 200, description: '返回条数，默认 20。' },
          pool: {
            type: 'string',
            enum: ['all', 'facts', 'dialogs', 'permanent'],
            description: '池子：facts = 长期事实；dialogs = 短期对话（含碎碎念与双宠对话）；permanent = 用户手写的永久记忆（只读）；默认 all。',
          },
        },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
      },
      isConcurrencySafe: () => true,
      async execute(args = {}) {
        const limit = clampInt(args.limit ?? undefined, 1, 200, 20);
        const query = String(args.query ?? '').trim();
        const pool = ['all', 'facts', 'dialogs', 'permanent'].includes(args.pool) ? args.pool : 'all';
        const chosen = resolvePet(args.pet);
        const scopeId = ensurePetScope(store, chosen.id).scope_id;
        const counts = store.counts(scopeId);
        const permanent = store.permanentCount(scopeId);
        const head = `「${chosen.name}」事实 ${counts.facts}/${store.limits.facts} 条，对话 ${counts.dialogs}/${store.limits.dialogs} 条，永久记忆 ${permanent} 条。`;
        const items = query
          ? store.search({ query, limit, scopeId }).map((hit) => hit.item)
          : store.list({ limit, pool, scopeId });
        if (items.length === 0) {
          return { text: `${head}\n${query ? '没有匹配的记忆。' : '长期记忆还是空的。'}`, items: [] };
        }
        return {
          text: [head, ...items.map((item) => `- ${describe(item)}`)].join('\n'),
          items: items.map((item) => ({ id: item.id, kind: item.kind, text: item.text })),
          pet: chosen.id,
        };
      },
    },
    {
      name: 'pet_memory_forget',
      description: '删掉一条长期记忆（id 从 pet_memory_add / pet_memory_list 的结果里拿；不分桌宠，按 id 直接删）。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: { id: { type: 'string', description: '记忆 id，例如 a1b2c3d4。' } },
        required: ['id'],
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
      },
      isConcurrencySafe: () => false,
      async execute(args = {}) {
        const id = String(args.id ?? '').replace(/^#/, '').trim();
        if (!id) return { text: '没删：id 为空。', ok: false };
        if (store.getPermanent(id)) {
          return { text: '没删：永久记忆只能由你在记忆面板里手动删除。', ok: false };
        }
        let removed;
        try {
          removed = store.forget(id);
        } catch (error) {
          return { text: `没删成：落盘失败（${error?.message ?? error}）。`, ok: false };
        }
        if (!removed) return { text: `没有 id 为 #${id} 的记忆。`, ok: false };
        const counts = store.counts();
        return {
          text: `已删除 #${removed.id}：${removed.text}\n当前事实 ${counts.facts}/${store.limits.facts} 条，对话 ${counts.dialogs}/${store.limits.dialogs} 条。`,
          ok: true,
        };
      },
    },
    {
      name: 'pet_memory_config',
      description:
        '查看或修改长期记忆上限与连接信息。改上限会立即生效；调小时按 FIFO 删掉超出的最早条目。桌宠要接上这份记忆，需要在它设置里把「长期记忆」实现选 PowerContext、地址填这里返回的 endpoint。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: 5000, description: '事实池上限，默认 50。' },
          dialogLimit: { type: 'integer', minimum: 1, maximum: 20000, description: '对话池上限，默认 200。' },
          persist: { type: 'boolean', description: '是否把新上限写进插件配置（会重载插件），默认 true。' },
        },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
      },
      isConcurrencySafe: () => false,
      async execute(args = {}) {
        const wantsLimit = Number.isFinite(Number(args.limit));
        const wantsDialog = Number.isFinite(Number(args.dialogLimit));
        const lines = [];
        if (wantsLimit || wantsDialog) {
          let evicted = [];
          try {
            evicted = store.setLimits({
              limit: wantsLimit ? Number(args.limit) : undefined,
              dialogLimit: wantsDialog ? Number(args.dialogLimit) : undefined,
            });
          } catch (error) {
            return { text: `上限没改成：落盘失败（${error?.message ?? error}）。`, ok: false };
          }
          lines.push(
            `上限已更新：事实 ${store.limits.facts} 条，对话 ${store.limits.dialogs} 条。` +
              (evicted.length ? `超出部分按 FIFO 删除 ${evicted.length} 条：${evicted.map((i) => '#' + i.id).join('、')}` : ''),
          );
          if (args.persist !== false) {
            try {
              const entry = ctx.fiber?.entry;
              const editor = ctx.get?.('configEditor');
              if (entry && editor) {
                await editor.edit(entry, (current) => ({
                  ...current,
                  ...(wantsLimit ? { limit: store.limits.facts } : {}),
                  ...(wantsDialog ? { dialogLimit: store.limits.dialogs } : {}),
                }));
                lines.push('已写进插件配置（插件会重载一次，记忆不丢）。');
              } else {
                lines.push('当前环境不能保存插件配置，上限只在本次运行有效。');
              }
            } catch (error) {
              lines.push(`保存配置失败：${error?.message ?? error}（本次运行内仍生效）。`);
            }
          }
        }
        const counts = store.counts();
        lines.push(
          `事实 ${counts.facts}/${store.limits.facts} 条，对话 ${counts.dialogs}/${store.limits.dialogs} 条。`,
          `永久记忆 ${store.permanentCount()} 条（只读；仅用户可在面板增删）。`,
          `各桌宠（各自计数、互不挤占）：${petOverview(store)
            .map((pet) => `${pet.name} 事实 ${pet.facts}/${store.limits.facts} · 对话 ${pet.dialogs}/${store.limits.dialogs} · 永久 ${pet.permanent}`)
            .join('；') || '（没有读到桌宠配置）'}`,
          `HTTP 服务：${serverState === 'listening' ? endpoint : `${serverState}（${endpoint}）`}`,
          `数据文件：${store.file}`,
          `桌宠接入：设置 → 长期记忆 → 实现选 PowerContext，地址填 ${endpoint}`,
        );
        return {
          text: lines.join('\n'),
          limits: store.limits,
          counts,
          endpoint,
          server: serverState,
          dataFile: store.file,
        };
      },
    },
  ];

  for (const definition of definitions) {
    try {
      const dispose = ctx.tools.register(definition);
      if (typeof dispose === 'function') disposers.push(dispose);
    } catch (error) {
      logger.warn?.(`[pet-longterm-memory] 注册工具 ${definition.name} 失败: ${error?.message ?? error}`);
    }
  }

  if (cfg.promptSection !== false) {
    try {
      const dispose = ctx.systemPrompt.section({
        name: 'pet-longterm-memory',
        order: 78,
        text: [
          '## 桌宠长期记忆（pet-longterm-memory）',
          '每只桌宠各有一份持久化的长期记忆，互相独立：各自的事实池有条数上限（写满只删这只桌宠自己最早的一条），对话池另算。',
          '短期对话池（dialogs）还会自动收录桌宠的碎碎念，以及双桌宠手动对话的全部气泡；它们只进各自桌宠的短期记忆，不挤占长期事实池。',
          '永久记忆（permanent）是用户亲手在记忆面板里维护的条目：无上限、永不淘汰、只有用户能增删；桌宠与 Agent 只能读取和参考，不能写入或删除。',
          '- `pet_memory_add(pet?, text, kind?, tags?)`：用户说「记住 / 别忘了 / 以后都这样」时立刻记下，一句话写清人物、偏好或约定。`pet` 填桌宠 id 或名字（main=大肥鱼，pet-2=小肥鱼），省略就记到第一只桌宠。',
          '- `pet_memory_list(pet?, query?, pool?)`：查某只桌宠已经记了什么，避免重复记；`pool=permanent` 可看用户手写的永久记忆。',
          '- `pet_memory_forget(id)`：删一条记错或过期的普通长期记忆；永久记忆只能由用户在面板删。',
          '- `pet_memory_config(limit?)`：看/改上限与连接地址。',
          '记完就用一句话回应用户，不要复述整份记忆列表。',
        ].join('\n'),
      });
      if (typeof dispose === 'function') disposers.push(dispose);
    } catch (error) {
      logger.warn?.(`[pet-longterm-memory] 注入提示词段落失败：${error?.message ?? error}`);
    }
  }

  // 卸载清理：HTTP 端口必须真的关掉，否则插件一重载就 EADDRINUSE、面板从此打不开。
  // ctx.effect 是 Cordis 的正常入口；再挂一个 dispose 监听兜底（不同宿主版本只认其中一个）。
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    disposed = true;
    for (const dispose of disposers.splice(0)) {
      try {
        dispose();
      } catch {
        /* 卸载时逐个吞掉，别挡住其它清理 */
      }
    }
  };
  if (typeof ctx.on === 'function') {
    try {
      const off = ctx.on('dispose', cleanup);
      if (typeof off === 'function') disposers.push(off);
    } catch (error) {
      logger.warn?.(`[pet-longterm-memory] 注册 dispose 监听失败：${error?.message ?? error}`);
    }
  }
  if (typeof ctx.effect === 'function') {
    try {
      const dispose = ctx.effect(() => cleanup);
      if (typeof dispose === 'function') disposers.push(dispose);
    } catch (error) {
      logger.warn?.(`[pet-longterm-memory] 注册 effect 失败：${error?.message ?? error}`);
    }
  }

  // 不要 return 任何值：插件 apply 的返回值会被当成 disposable 处理，返回普通对象会报 Invalid effect。
}
