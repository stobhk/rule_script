/*
 * V2EX 每日登录奖励签到（Quantumult X 版）
 * 由 script/surge/v2ex/v2ex-checkin.js 转换而来，逻辑保持一致，仅替换运行环境接口：
 *   $persistentStore -> $prefs     $notification.post -> $notify     $httpClient -> $task.fetch     $argument -> CONFIG
 *
 * 一个文件同时承担两件事：
 *   1. 抓 Cookie：被 [rewrite_local] 的 script-request-header 调用（存在 $request 时自动进入抓取模式）
 *   2. 定时签到：被 [task_local] 的 cron 调用（无 $request 时进入签到模式）
 *
 * 部署（把下面的路径换成你自己的脚本地址）：
 *   [rewrite_local]
 *   ^https?:\/\/[\w.-]*v2ex\.com\/ url script-request-header https://raw.githubusercontent.com/stobhk/rule_script/main/script/qx/v2ex/v2ex.js
 *   [task_local]
 *   22 9 * * * https://raw.githubusercontent.com/stobhk/rule_script/main/script/qx/v2ex/v2ex.js, tag=V2EX签到, enabled=true
 *   [mitm]
 *   hostname = v2ex.com, www.v2ex.com
 *
 * 业务流程（与源脚本一致）：
 *   1. GET  https://www.v2ex.com/mission/daily
 *        「你要查看的页面需要先登录」 → Cookie 失效
 *        「每日登录奖励已领取」       → 今日已签（附带「已连续登录 N 天」）
 *        正则 once=(\d+)              → 领取令牌
 *        已登录但无领取按钮           → 视为已领取
 *   2. GET  https://www.v2ex.com/mission/daily/redeem?once=<token>
 *        成功文案在 302 跳转后的页面上，脚本会显式跟随跳转
 *   3. GET  https://www.v2ex.com/balance（CONFIG.balance 开关，默认查）
 *        今日奖励 / 账户余额，作为到账佐证
 *
 * Cloudflare 处理（与源脚本一致）：识别 429/403 与挑战页后立刻停止，不再发任何请求，
 *   进入 3 小时冷却期（持久化键 v2ex_blocked_until）；请求头尽量对齐浏览器，UA 优先用抓取到的真实 UA
 *   （cf_clearance 与 UA 绑定，UA 不一致必然触发验证页）。
 *
 * 与源脚本的差异（只动运行环境，业务逻辑不动）：
 *   · QX 没有 Surge 的 $argument / $trigger，参数改为文件顶部 CONFIG（同名开关：cookie / pb3_session / a2 / balance / notify）
 *   · 去掉 panel 模式（QX 无面板回写机制），只保留 checkin / capture 两种行为
 *   · 持久化键名全部沿用源脚本：v2ex_cookie / v2ex_ua / v2ex_blocked_until / v2ex_capture_seen
 */
(() => {
  'use strict';

  /* ==================== 可修改参数 ==================== */
  const CONFIG = {
    name: 'V2EX',
    // 默认执行时间：22 9 * * *（每天 09:22）。
    // 注意：QX 的调度时间写在 qx.conf 的 [task_local] 行首，改这里不会改变调度，仅作为记录与文档。
    cron: '22 9 * * *',
    notify: true,        // 是否发通知（false 只写日志）
    balance: true,       // 是否在结束前查 /balance（今日奖励 + 账户余额），对应源脚本的 balance 开关
    maxRetry: 1,         // 领取未确认时「重新取 once 再试」的次数，对应源脚本 claimFlow(cookie, 1)
    blockHours: 3,       // 被 Cloudflare 拦截后的冷却小时数，对应源脚本 BLOCK_HOURS
    // 手动凭据：留空则完全使用抓包结果；填了则逐项覆盖同名 Cookie 项
    cookie: '',          // 整条 Cookie，如 'A2=xxx; PB3_SESSION=yyy'（对应源脚本参数 COOKIE）
    pb3_session: '',     // 对应源脚本参数 PB3_SESSION
    a2: ''               // 对应源脚本参数 A2
  };

  const BASE = 'https://www.v2ex.com';
  const PREF = {
    cookie: 'v2ex_cookie',       // 抓包保存的整条 Cookie
    seen: 'v2ex_capture_seen',   // 抓包诊断记录（JSON）
    ua: 'v2ex_ua',               // 抓包时的浏览器 UA
    block: 'v2ex_blocked_until'  // Cloudflare 冷却截止时间（毫秒时间戳）
  };
  const NEEDED = ['PB3_SESSION', 'A2', 'V2EX_LANG', 'V2EX_TAB'];
  const TZ_OFFSET = 8 * 3600 * 1000;
  const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36';
  /* =================================================== */

  /* ---------------- 环境适配（QX） ---------------- */
  const env = {
    log(...args) {
      try {
        const line = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
        console.log(`[${CONFIG.name}] ${line}`);
      } catch (e) { /* ignore */ }
    },
    read(key) {
      try {
        const v = $prefs.valueForKey(key);
        return v === null || v === undefined ? '' : String(v);
      } catch (e) {
        return '';
      }
    },
    write(key, value) {
      try {
        return $prefs.setValueForKey(String(value), key);
      } catch (e) {
        return false;
      }
    },
    notify(title, subtitle, body) {
      const text = [subtitle, body].filter(Boolean).join('\n');
      if (!CONFIG.notify) {
        env.log('通知已关闭', `${title} | ${text.replace(/\n/g, ' | ')}`);
        return;
      }
      env.log('通知', `${title} | ${text.replace(/\n/g, ' | ')}`);
      try {
        $notify(title, subtitle || '', body || '');
      } catch (e) { /* ignore */ }
    },
    fetch(options) {
      return $task.fetch(options);
    },
    // rewrite（script-request-header）里必须返回 $done({})，任务脚本用 $done()
    done(isRewrite) {
      try {
        if (isRewrite) $done({}); else $done();
      } catch (e) { /* ignore */ }
    }
  };

  /* ---------------- 工具 ---------------- */
  const pad2 = (n) => (n < 10 ? `0${n}` : `${n}`);

  const hhmm = () => {
    const d = new Date(Date.now() + TZ_OFFSET);
    return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
  };

  // 与 /balance 交易记录里的日期口径一致：北京时间 YYYYMMDD
  const todayCompact = () => {
    const d = new Date(Date.now() + TZ_OFFSET);
    return `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}`;
  };

  const toJson = (text) => {
    try { return JSON.parse(String(text)); } catch (e) { return null; }
  };

  // 模块参数留空时常被写成 none / -，统一当空值
  const nz = (v) => {
    const s = String(v === undefined || v === null ? '' : v).trim();
    return /^(none|null|nil|undefined|-|false)$/i.test(s) ? '' : s;
  };

  // 日志里不打明文凭据，只打长度
  const mask = (v) => {
    const s = String(v === undefined || v === null ? '' : v);
    return s ? `${s.length} 位` : '空';
  };

  const errText = (e) => String(e && e.message ? e.message : e);

  const headerOf = (headers, name) => {
    if (!headers) return '';
    if (Object.prototype.toString.call(headers) === '[object Array]') {
      const low = name.toLowerCase();
      for (let i = 0; i < headers.length; i += 1) {
        const h = headers[i] || {};
        if (String(h.field || h.name || '').toLowerCase() === low) return h.value || '';
      }
      return '';
    }
    for (const k in headers) {
      if (Object.prototype.hasOwnProperty.call(headers, k) && k.toLowerCase() === name.toLowerCase()) return headers[k];
    }
    return '';
  };

  const cookieEntries = (str) => {
    const list = [];
    String(str || '').split(';').forEach((kv) => {
      const i = kv.indexOf('=');
      if (i < 0) return;
      const name = kv.slice(0, i).trim();
      if (!name) return;
      list.push([name, kv.slice(i + 1).trim()]);
    });
    return list;
  };

  const cookieMap = (str) => {
    const map = {};
    cookieEntries(str).forEach((e) => { map[e[0]] = e[1]; });
    return map;
  };

  // 把 HTML 压成纯文本，用于日志与失败通知里的响应摘要
  const textSnippet = (html, n) => {
    const t = String(html || '')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return t.length > n ? `${t.slice(0, n)}…` : t;
  };

  /* ---------------- 日志 / 汇总 ---------------- */
  const lines = [];

  // toBody=false 时只进日志，不进通知正文（源脚本 note 的同名语义）
  const note = (text, toBody) => {
    env.log(String(text).replace(/\n/g, ' / '));
    if (toBody !== false) lines.push(text);
  };

  /* ---------------- Cookie 组装：手动项覆盖抓取项 ---------------- */
  function resolveCookie() {
    const captured = env.read(PREF.cookie).trim();
    const whole = nz(CONFIG.cookie);
    const base = captured || whole;

    const manual = {
      PB3_SESSION: nz(CONFIG.pb3_session),
      A2: nz(CONFIG.a2)
    };

    const seen = {};
    const overridden = [];
    const result = [];

    cookieEntries(base).forEach((e) => {
      const name = e[0];
      let value = e[1];
      if (manual[name]) {
        if (value !== manual[name]) overridden.push(name);
        value = manual[name];
      }
      result.push(`${name}=${value}`);
      seen[name] = true;
    });

    Object.keys(manual).forEach((name) => {
      if (!manual[name] || seen[name]) return;
      result.push(`${name}=${manual[name]}`);
      overridden.push(name);
      seen[name] = true;
    });

    const missing = ['A2'].filter((n) => !seen[n]);

    const source = [];
    if (captured) source.push('抓取保存');
    if (whole) source.push('CONFIG.cookie');
    if (overridden.length) source.push(`手动覆盖 ${overridden.join('/')}`);

    return {
      cookie: result.join('; '),
      missing,
      source: source.length ? source.join(' + ') : '无',
      hasSession: !!seen.PB3_SESSION
    };
  }

  /* ---------------- 抓 Cookie（rewrite：script-request-header） ---------------- */
  function capture() {
    const cookie = headerOf($request.headers, 'Cookie');
    const url = String(($request && $request.url) || '');
    env.log(`命中请求：${url}`);

    if (!cookie) {
      env.log('本次请求无 Cookie，跳过');
      env.write(PREF.seen, JSON.stringify({ t: Date.now(), ok: false, keys: [], url }));
      return env.done(true);
    }

    const map = cookieMap(cookie);
    // 记录浏览器 UA：签到请求沿用它（cf_clearance 与 UA 绑定）
    const ua = headerOf($request.headers, 'User-Agent');
    if (ua && /Mozilla/i.test(ua)) env.write(PREF.ua, ua);

    // 诊断记录：无论是否登录都留痕，签到脚本据此判断「有没有抓到请求」
    env.write(PREF.seen, JSON.stringify({
      t: Date.now(),
      ok: !!map.A2,
      keys: Object.keys(map),
      url
    }));

    if (!map.A2) {
      env.log(`未包含 A2（未登录或页面为游客态），忽略；字段：${Object.keys(map).join(',')}`);
      return env.done(true);
    }

    const prev = env.read(PREF.cookie);
    if (prev === cookie) {
      env.log('Cookie 与已保存的一致，无需更新');
      return env.done(true);
    }

    env.write(PREF.cookie, cookie);
    const keys = Object.keys(map).filter((k) => NEEDED.indexOf(k) >= 0);
    env.log(`已保存 Cookie，字段：${keys.join(',')}（A2 长度 ${mask(map.A2)}）`);

    if (!prev) {
      env.notify(`${CONFIG.name} Cookie`, '✅ 已获取登录 Cookie', `必要字段：${keys.join('、')}\n之后每天 ${CONFIG.cron} 自动签到`);
    } else {
      const oldMap = cookieMap(prev);
      if (oldMap.A2 && oldMap.A2 !== map.A2) {
        env.notify(`${CONFIG.name} Cookie`, '🔄 登录态已更新', 'A2 变化，已覆盖保存');
      } else {
        env.log('Cookie 已刷新（A2 未变）');
      }
    }
    return env.done(true);
  }

  // 未抓到 Cookie 时，根据诊断记录给出可执行的排查结论
  function captureDiagnosis() {
    const raw = env.read(PREF.seen);
    if (!raw) {
      return '从未捕获到任何 v2ex 请求：请确认 MitM 证书已安装并信任、浏览器关闭 HTTP/3（QUIC），'
        + '然后强制刷新 https://www.v2ex.com/ 再看 QX 日志中有无 [V2EX] 命中请求';
    }
    const seen = toJson(raw);
    if (!seen) return '抓取记录损坏，请重新浏览 v2ex 触发抓取';

    const keys = (seen.keys || []).join(',') || '无';
    if (seen.ok) {
      return '曾抓到含 A2 的请求，但保存的 Cookie 现在读取不到 A2，请重新访问 v2ex 触发一次抓取';
    }
    return `已捕获到请求（${seen.url || ''}）但 Cookie 里没有 A2，字段：${keys}`
      + '；说明浏览器当前处于未登录状态，请先登录 v2ex 再刷新页面';
  }

  /* ---------------- 请求 ---------------- */
  let currentCookie = '';

  function requestHeaders(cookie, referer) {
    // 尽量与浏览器一致：V2EX 在 Cloudflare 后面，缺 sec-fetch-* / sec-ch-ua 时
    // 动作类请求（/redeem）更容易被判成脚本
    return {
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      Cookie: cookie,
      Referer: referer || `${BASE}/`,
      // 优先用抓取到的真实 UA：cf_clearance 与 UA 绑定，UA 不一致必然被验证页拦下
      'User-Agent': env.read(PREF.ua) || UA,
      'sec-ch-ua': '"Not;A-Brand";v="8", "Chromium";v="150", "Google Chrome";v="150"',
      'sec-ch-ua-mobile': '?0',
      'sec-ch-ua-platform': '"macOS"',
      'Sec-Fetch-Dest': 'document',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Site': 'same-origin',
      'Sec-Fetch-User': '?1',
      'Upgrade-Insecure-Requests': '1',
      // 与源脚本一致：强制不复用连接（复用被节点切断的连接会报 Broken pipe）
      Connection: 'close'
    };
  }

  async function getPage(url, referer) {
    const resp = await env.fetch({
      url,
      headers: requestHeaders(currentCookie, referer),
      timeout: 20
    });
    return {
      status: resp.statusCode || 0,
      headers: resp.headers,
      body: String(resp.body === undefined || resp.body === null ? '' : resp.body)
    };
  }

  // Cloudflare 验证页 / 限流：HTTP 429/403，或返回 "Just a moment..." 挑战页。
  // 此时继续发请求只会加重风控，必须立刻停止。
  function isChallenge(resp, html) {
    const status = (resp && resp.status) || 0;
    if (status === 429 || status === 403) return true;
    if (headerOf(resp && resp.headers, 'cf-mitigated')) return true;
    return /Just a moment|Enable JavaScript and cookies|cf-browser-verification|Attention Required|cf-challenge/i
      .test(String(html || ''));
  }

  function setBlocked(detail) {
    const until = Date.now() + CONFIG.blockHours * 3600 * 1000;
    env.write(PREF.block, String(until));
    env.log(`进入 ${CONFIG.blockHours} 小时冷却期（原因：${detail}）`);
  }

  /* ---------------- 签到 ---------------- */
  // 返回 { state: blocked | noauth | done | ready | claimed | error, ... }
  async function stepMission(cookie) {
    currentCookie = cookie;
    env.log('GET /mission/daily');
    let resp;
    try {
      resp = await getPage(`${BASE}/mission/daily`, `${BASE}/`);
    } catch (e) {
      return { state: 'error', detail: `请求失败：${errText(e)}` };
    }

    const html = resp.body;
    if (isChallenge(resp, html)) {
      return { state: 'blocked', detail: `HTTP ${resp.status}，被 Cloudflare 拦截（返回验证页：Just a moment...）` };
    }
    if (html.indexOf('你要查看的页面需要先登录') >= 0) return { state: 'noauth' };
    if (html.indexOf('每日登录奖励已领取') >= 0) {
      const streak = /已连续登录 (\d+) 天/.exec(html);
      return { state: 'done', streak: streak ? streak[1] : '' };
    }
    const m = /once=(\d+)/.exec(html);
    if (m) return { state: 'ready', once: m[1] };

    // 已登录但页面上没有领取按钮：视为今日已领取（或按钮结构变更）
    if (/\/signout|登出|我的账号/.test(html)) {
      return { state: 'claimed', snippet: textSnippet(html, 120) };
    }
    return {
      state: 'error',
      detail: `无法获取 once 参数（HTTP ${resp.status}，页面结构可能已变更）`,
      snippet: textSnippet(html, 160)
    };
  }

  // V2EX 的提示条（错误/成功文案）通常在 class 含 problem / message 的元素里
  function extractMessage(html) {
    const m = /class="[^"]*(?:problem|message|error)[^"]*"[^>]*>([\s\S]{0,400}?)<\/(?:div|span)>/i.exec(html);
    return m ? textSnippet(m[1], 100) : '';
  }

  function isRewardText(html) {
    let m = /已成功领取每日登录奖励 (\d+) 铜币/.exec(html);
    if (m) return { ok: true, coins: m[1] };
    if (html.indexOf('每日登录奖励已领取') >= 0) return { ok: true, already: true };
    m = /(?:领取成功|已领取)[^0-9]{0,6}(\d+) 铜币/.exec(html);
    if (m) return { ok: true, coins: m[1] };
    return null;
  }

  const followUrl = (loc) => {
    if (/^https?:\/\//i.test(loc)) return loc;
    return loc.charAt(0) === '/' ? BASE + loc : `${BASE}/${loc}`;
  };

  // 领取每日奖励。成功文案在 302 跳转后的页面上，所以显式跟随一次跳转（depth < 2）
  async function redeemFollow(url, depth) {
    let resp;
    try {
      resp = await getPage(url, `${BASE}/mission/daily`);
    } catch (e) {
      return { ok: false, detail: `跳转后请求失败：${errText(e)}` };
    }

    if (isChallenge(resp, resp.body)) return { ok: false, blocked: true, detail: '跳转后被 Cloudflare 拦截' };

    const hit = isRewardText(resp.body);
    if (hit) return hit;

    const loc = headerOf(resp.headers, 'Location');
    if (resp.status >= 300 && resp.status < 400 && loc && depth < 2) {
      return redeemFollow(followUrl(loc), depth + 1);
    }
    const msg = extractMessage(resp.body);
    return {
      ok: false,
      detail: `跳转后仍无奖励文案（HTTP ${resp.status}${msg ? `，${msg}` : ''}）`,
      snippet: textSnippet(resp.body, 160)
    };
  }

  async function redeemOnce(once, depth) {
    const url = `${BASE}/mission/daily/redeem?once=${once}`;
    env.log(`GET ${url.replace(BASE, '')}`);
    let resp;
    try {
      resp = await getPage(url, `${BASE}/mission/daily`);
    } catch (e) {
      return { ok: false, detail: `请求失败：${errText(e)}` };
    }

    if (isChallenge(resp, resp.body)) {
      return { ok: false, blocked: true, detail: `领取请求被 Cloudflare 拦截（HTTP ${resp.status}）` };
    }

    const hit = isRewardText(resp.body);
    if (hit) return hit;

    const loc = headerOf(resp.headers, 'Location');
    if (resp.status >= 300 && resp.status < 400 && loc && depth < 2) {
      const next = followUrl(loc);
      env.log(`HTTP ${resp.status} 要求跳转 → ${next.replace(BASE, '')}`);
      return redeemFollow(next, depth + 1);
    }

    const msg = extractMessage(resp.body);
    return {
      ok: false,
      detail: `HTTP ${resp.status}${msg ? `，V2EX 提示：${msg}` : '，未匹配到奖励文案'}`,
      snippet: textSnippet(resp.body, 160)
    };
  }

  // 余额区按「图标文件名」锚定，避免依赖数字出现顺序
  // V2EX 结构形如：<div class="balance_area bigger"> 5 <img src="/static/img/gold@2x.png"> 20 <img ...silver...> 1234 <img ...bronze...> </div>
  // 某种币为 0 时该图标与数字会整体省略，所以缺失项按 0 处理
  function parseBalance(html) {
    const area = /class="balance_area[^"]*"[\s\S]{0,2000}?<\/div>/.exec(html);
    const scope = area ? area[0] : '';
    if (!scope) {
      env.log('未找到 balance_area 区块');
      return null;
    }

    const coins = { gold: '', silver: '', bronze: '' };
    let found = 0;

    const grab = (re, coinPos, numPos) => {
      let m = re.exec(scope);
      while (m) {
        const coin = m[coinPos];
        const num = m[numPos];
        if (!coins[coin]) { coins[coin] = num; found += 1; }
        m = re.exec(scope);
      }
    };

    // 数字在前、图标在后
    grab(/(\d+)\s*<img[^>]*\/(gold|silver|bronze)[^>]*>/g, 2, 1);
    // 图标在前、数字在后
    if (found === 0) grab(/<img[^>]*\/(gold|silver|bronze)[^>]*>\s*(?:&nbsp;)?\s*(\d+)/g, 1, 2);
    // 兜底：仍是 0 个则退回「按顺序取文本数字」
    if (found === 0) {
      const nums = scope.replace(/<[^>]+>/g, ' ').match(/\d+/g) || [];
      if (nums.length === 1) coins.bronze = nums[0];
      else if (nums.length === 2) { coins.silver = nums[0]; coins.bronze = nums[1]; }
      else if (nums.length >= 3) { coins.gold = nums[0]; coins.silver = nums[1]; coins.bronze = nums[2]; }
    }

    if (!coins.gold && !coins.silver && !coins.bronze) return null;
    env.log(`余额解析：gold=${coins.gold || 0} silver=${coins.silver || 0} bronze=${coins.bronze || 0}`);
    return coins;
  }

  function todayReward(html) {
    const today = todayCompact();
    const alt = today.replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3');
    const m = new RegExp(`(?:${today}|${alt}) 的每日登录奖励 (\\d+) 铜币`).exec(html);
    return m ? m[1] : '';
  }

  const balanceLine = (coins) => `账户余额：${coins.gold || 0} 金币 / ${coins.silver || 0} 银币 / ${coins.bronze || 0} 铜币`;

  // /balance：返回 {reward, coins}，失败返回 null
  async function fetchBalance() {
    env.log('GET /balance');
    let resp;
    try {
      resp = await getPage(`${BASE}/balance`, `${BASE}/`);
    } catch (e) {
      env.log(`余额页请求失败：${errText(e)}`);
      return null;
    }
    if (isChallenge(resp, resp.body)) {
      env.log('余额页被 Cloudflare 拦截');
      return null;
    }
    return { reward: todayReward(resp.body), coins: parseBalance(resp.body) };
  }

  // 领取响应不可判定时，用「mission 页状态」+「余额页今日奖励」交叉确认，
  // 不依赖任何一句文案：今日奖励已出现在 /balance 交易记录里 = 一定领取成功。
  async function verifyClaim(redeem) {
    env.log('领取结果不确定，开始二次确认');
    const r = await stepMission(currentCookie);
    if (r.state === 'blocked') return { ok: false, blocked: true, detail: r.detail };
    if (r.state === 'done') return { ok: true, via: 'mission 页已显示领取', streak: r.streak };
    if (r.state === 'claimed') return { ok: true, via: 'mission 页已无可领取按钮' };
    if (r.state === 'noauth') return { ok: false, detail: 'mission 页返回未登录，Cookie 可能已失效' };

    const info = await fetchBalance();
    if (!info) return { ok: false, detail: redeem.detail, snippet: redeem.snippet };
    if (info.reward) return { ok: true, via: '余额页已有今日奖励', coins: info.reward, coins2: info.coins };
    if (r.state === 'ready') return { ok: false, detail: '领取未生效（mission 页仍可领取）', snippet: redeem.snippet };
    return { ok: false, detail: redeem.detail, snippet: redeem.snippet };
  }

  /* ---------------- 结论与汇总通知 ---------------- */
  // 成功 / 已签到 / 失败三种结论分别用不同的 subtitle，正文是逐条明细
  async function finishOk(subtitle) {
    if (CONFIG.balance) {
      const info = await fetchBalance();
      if (info) {
        if (info.reward) note(`今日奖励：${info.reward} 铜币`);
        if (info.coins) note(balanceLine(info.coins));
        else env.log('余额区块解析失败，跳过余额展示（不影响签到结论）');
      }
    }
    return report(subtitle);
  }

  function report(subtitle) {
    env.log(`===== ${CONFIG.name} 签到结束（${subtitle.replace(/^\S+\s*/, '')} | ${hhmm()}） =====`);
    env.notify(`${CONFIG.name} 签到`, subtitle, lines.join('\n') || '无明细');
    return env.done(false);
  }

  function giveUp(detail, snippet) {
    note(`❌ 签到失败：${detail}`);
    if (snippet) note(`响应摘要：${snippet}`, false);
    return report('❌ 签到失败');
  }

  function blockedGiveUp(detail) {
    setBlocked(detail);
    note(`⚠️ ${detail}`);
    note(`已暂停 ${CONFIG.blockHours} 小时，避免持续触发风控`, false);
    note('期间可浏览器手动签到；若浏览器打开也提示验证，请更换代理节点后再试', false);
    return report('⏸ Cloudflare 冷却中');
  }

  // retryLeft：领取未确认时，重新取一次 once 再试的次数
  // once 是一次性令牌，若被网页点击/上一次脚本消费，会得到「领取未生效」，换新令牌通常直接成功
  async function claimFlow(cookie, retryLeft) {
    const r = await stepMission(cookie);
    if (r.state === 'blocked') return blockedGiveUp(r.detail);
    if (r.state === 'error') return giveUp(r.detail, r.snippet);

    if (r.state === 'noauth') {
      return giveUp('登录失败，Cookie 可能已经失效（请重新登录 v2ex 抓取）');
    }
    if (r.state === 'done') {
      note('ℹ️ 今日已签到，无需重复签到');
      if (r.streak) note(`累计登录：${r.streak} 天`);
      return finishOk('ℹ️ 今日已签到');
    }
    if (r.state === 'claimed') {
      note('✅ 签到成功（mission 页已无可领取按钮）');
      return finishOk('✅ 签到成功');
    }

    const res = await redeemOnce(r.once, 0);
    if (res.ok) {
      note(res.already ? '✅ 签到成功（今日已领取）' : `✅ 签到成功，获得 ${res.coins} 铜币`);
      return finishOk('✅ 签到成功');
    }
    if (res.blocked) return blockedGiveUp(res.detail);

    env.log(`领取未确认（${res.detail}）`);
    if (res.snippet) env.log(`领取响应摘要：${res.snippet}`);

    if (retryLeft > 0) {
      env.log(`重新获取 once 后重试领取（剩余 ${retryLeft} 次）`);
      return claimFlow(cookie, retryLeft - 1);
    }

    const v = await verifyClaim(res);
    if (v.blocked) return blockedGiveUp(v.detail);
    if (v.ok) {
      note(`✅ 签到成功（依据：${v.via}${v.coins ? `，${v.coins} 铜币` : ''}）`);
      if (v.streak) note(`累计登录：${v.streak} 天`);
      if (v.coins2) note(balanceLine(v.coins2), false);
      return finishOk('✅ 签到成功');
    }
    return giveUp(v.detail, v.snippet || res.snippet);
  }

  /* ---------------- 签到入口 ---------------- */
  async function checkin() {
    env.log(`===== ${CONFIG.name} 签到开始（${hhmm()}） =====`);
    env.log(`默认执行时间（cron）：${CONFIG.cron}；实际调度以 qx.conf 的 [task_local] 行首为准`);

    const until = parseInt(env.read(PREF.block), 10) || 0;
    if (until > Date.now()) {
      const mins = Math.ceil((until - Date.now()) / 60000);
      env.log(`Cloudflare 冷却中，剩余 ${mins} 分钟，本次跳过`);
      note(`⏸ Cloudflare 风控冷却中，约 ${mins} 分钟后重试`);
      return report('⏸ Cloudflare 冷却中');
    }

    const resolved = resolveCookie();
    if (!resolved.cookie || resolved.missing.length) {
      note(`❌ Cookie 不完整，缺少 ${resolved.missing.join(' / ')}，请先浏览一次 v2ex 抓取或填 CONFIG.a2`);
      note(captureDiagnosis(), false);
      return report('❌ Cookie 不完整');
    }
    note(`Cookie 来源：${resolved.source}`, false);
    if (!resolved.hasSession) env.log('提示：没有 PB3_SESSION，若签到失败请重新抓一次 Cookie');

    return claimFlow(resolved.cookie, CONFIG.maxRetry);
  }

  /* ---------------- 入口 ---------------- */
  const isRewrite = typeof $request !== 'undefined' && $request && $request.headers;
  if (isRewrite) {
    capture();
  } else {
    checkin().catch((e) => {
      note(`❌ 运行异常：${errText(e)}`);
      report('❌ 签到失败');
    });
  }
})();
