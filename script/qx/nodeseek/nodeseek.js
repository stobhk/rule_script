/*
 * NodeSeek 每日自动签到（Quantumult X 版）
 * 由 script/stash/js/nscheckin_stash.js 转换而来，接口地址 / 请求方法 / 请求头 / 返回判断沿用原脚本，
 * 仅替换运行环境接口：
 *   $persistentStore -> $prefs     $notification.post -> $notify     $httpClient -> $task.fetch
 * 原脚本的 BoxJs 参数（NS_COOKIE / ENABLE_CAPTURE / RANDOM_REWARD / requestNode）改为文件顶部的 CONFIG。
 *
 * 一个文件同时承担两件事：
 *   1. 抓 Cookie：被 [rewrite_local] 的 script-request-header 调用（存在 $request 时自动进入抓取模式）
 *   2. 定时签到：被 [task_local] 的 cron 调用（无 $request 时进入签到模式）
 *
 * 部署（把下面的路径换成你自己的脚本地址）：
 *   [rewrite_local]
 *   ^https:\/\/www\.nodeseek\.com\/api\/account\/getInfo\/ url script-request-header https://raw.githubusercontent.com/stobhk/rule_script/main/script/qx/nodeseek/nodeseek.js
 *   [task_local]
 *   3 9 * * * https://raw.githubusercontent.com/stobhk/rule_script/main/script/qx/nodeseek/nodeseek.js, tag=NodeSeek签到, enabled=true
 *   [mitm]
 *   hostname = www.nodeseek.com
 *
 * 与原脚本一致的关键点：
 *   - 持久化键名沿用原脚本：NS_LOON_COOKIE（Cookie）、NS_LOON_COOKIE_EXPIRY（过期时间戳）
 *   - 签到接口：POST https://www.nodeseek.com/api/attendance?random=<true|false>（body 为空）
 *   - 请求头：Chrome UA + Origin/Referer 指向 nodeseek.com + Accept json + Cookie
 *   - 失败重试：首次失败后额外重试 2 次，间隔 3 秒
 *   - 返回判断：已完成签到/已经签到/已签到/重复操作/请勿重复 => 今日已签到；2xx => 签到成功；
 *     403 => 风控拦截；500 => 服务器内部错误；其余按异常状态码处理
 *   - Cookie 过期估算：Cookie 中 smac=<秒级时间戳>-... 的登录时间 + 30 天
 *   - QX 说明：$task.fetch 不支持指定策略（requestNode），节点请用 [filter_local] 分流控制，
 *     因此 CONFIG.requestNode 仅作记录，不影响请求
 */
(() => {
  'use strict';

  /* ==================== 可修改参数 ==================== */
  const CONFIG = {
    name: 'NodeSeek',
    // 默认执行时间：3 9 * * *（每天 09:03）。
    // 注意：QX 的调度时间写在 qx.conf 的 [task_local] 行首，改这里不会改变调度，仅作为记录与文档。
    cron: '3 9 * * *',
    notify: true,          // 是否发通知（false 只写日志）
    enableCapture: true,   // 抓取开关（原脚本 ENABLE_CAPTURE）
    randomReward: false,   // 随机鸡腿（原脚本 RANDOM_REWARD）
    cookie: '',            // 手动填写的 Cookie，留空则只用抓取结果（原脚本 NS_COOKIE）
    requestNode: '',       // 仅记录：QX 下由分流规则决定节点（原脚本 requestNode）
    maxRetry: 2,           // 失败后额外重试次数（原脚本 RETRY_MAX）
    retryDelay: 3000,      // 重试间隔（毫秒，原脚本 RETRY_GAP_MS）
    timeout: 20            // 单次请求超时（秒，原脚本 20000 毫秒）
  };

  const PREF = {
    cookie: 'NS_LOON_COOKIE',        // 沿用原脚本键名
    expiry: 'NS_LOON_COOKIE_EXPIRY'  // 沿用原脚本键名
  };

  const API = 'https://www.nodeseek.com/api/attendance';
  const COOKIE_LIFE_MS = 2592000000;  // 30 天
  const HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
    Origin: 'https://www.nodeseek.com',
    Referer: 'https://www.nodeseek.com/board',
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    'Content-Type': 'application/json'
  };
  const REPEAT_RE = /已完成签到|已经签到|已签到|重复操作|请勿重复/;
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
    done(payload) {
      try {
        if (payload === undefined) $done();
        else $done(payload);
      } catch (e) { /* ignore */ }
    }
  };

  /* ---------------- 工具 ---------------- */
  const pad2 = (n) => (n < 10 ? `0${n}` : `${n}`);

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const toJson = (text) => {
    try { return JSON.parse(String(text)); } catch (e) { return null; }
  };

  // 凭据只打前 12 位，避免日志泄露完整 Cookie
  const mask = (v) => {
    const s = String(v === undefined || v === null ? '' : v);
    if (!s) return '（空）';
    if (s.length <= 16) return `（共 ${s.length} 字符）`;
    return `${s.slice(0, 12)}…（共 ${s.length} 字符）`;
  };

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

  const formatDate = (ts) => {
    const d = new Date(ts);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  };

  /* ---------------- 抓 Cookie（rewrite：script-request-header） ---------------- */
  function capture() {
    if (!CONFIG.enableCapture) {
      env.log('抓取开关已关闭（CONFIG.enableCapture），跳过抓取');
      return env.done({});
    }

    const cookie = headerOf($request.headers, 'Cookie');
    if (!cookie) {
      env.log('本次请求无 Cookie，跳过');
      env.notify(`${CONFIG.name} Cookie`, '⚠️ 获取失败', '请求头里没有 Cookie，请确认已登录并信任 MITM 证书');
      return env.done({});
    }

    // 与原脚本一致：从 smac=<秒级时间戳>- 估算 30 天后的过期时间
    let expiryText = '未知';
    const m = cookie.match(/smac\s*=\s*(\d+)-/);
    if (m && m[1]) {
      const expiry = parseInt(m[1], 10) * 1000 + COOKIE_LIFE_MS;
      env.write(PREF.expiry, String(expiry));
      expiryText = formatDate(expiry);
      env.log(`已计算 Session 过期时间：${expiryText}`);
    }

    const prev = env.read(PREF.cookie);
    env.write(PREF.cookie, cookie);

    if (prev === cookie) {
      env.log(`Cookie 与已保存的一致（${mask(cookie)}）`);
      return env.done({});
    }
    env.log(`已保存 Cookie（${mask(cookie)}），Session 预计过期：${expiryText}`);
    env.notify(`${CONFIG.name} Cookie`, '✅ 已获取 Cookie', `Session 预计过期：${expiryText}\n之后每天 ${CONFIG.cron} 自动签到`);
    return env.done({});
  }

  /* ---------------- 签到 ---------------- */
  const checkExpiry = () => {
    const cached = env.read(PREF.expiry);
    if (!cached) return;
    const expiry = parseInt(cached, 10);
    if (isNaN(expiry)) return;

    const remainMs = expiry - Date.now();
    const remainHours = remainMs / 3600000;
    const text = formatDate(expiry);

    if (remainMs <= 0) {
      env.log(`Cookie 已于 ${text} 过期，请重新登录抓取`);
    } else if (remainHours < 48) {
      env.log(`Cookie 将在约 ${Math.floor(remainHours)} 小时后过期（${text}），请尽快刷新`);
    } else {
      env.log(`Cookie 过期检测正常，剩余约 ${Math.floor(remainHours / 24)} 天（${text} 过期）`);
    }
  };

  async function submit(cookie) {
    const url = `${API}?random=${CONFIG.randomReward}`;
    const headers = {};
    Object.keys(HEADERS).forEach((k) => { headers[k] = HEADERS[k]; });
    headers.Cookie = cookie;
    const resp = await env.fetch({ url, method: 'POST', headers, body: '', timeout: CONFIG.timeout });
    return { status: resp.statusCode, body: String(resp.body === undefined || resp.body === null ? '' : resp.body) };
  }

  function judge(r) {
    const json = toJson(r.body);
    const msg = json && json.message ? String(json.message) : '';
    const content = msg || r.body.replace(/\s+/g, ' ').slice(0, 150) || '服务端未返回任何有效内容';

    if (REPEAT_RE.test(content)) {
      env.log(`今日已签到：${content}`);
      return { ok: true, repeat: true, msg: content };
    }
    if (r.status >= 200 && r.status < 300) {
      env.log(`签到成功：${content}`);
      return { ok: true, repeat: false, msg: content };
    }
    if (r.status === 403) {
      env.log(`403 风控拦截：${content}`);
      return { ok: false, repeat: false, msg: `遭受 Cloudflare 或系统风控，请换节点重试\n拦截详情：${content}` };
    }
    if (r.status === 500) {
      env.log(`500 服务器错误：${content}`);
      return { ok: false, repeat: false, msg: `服务器发生内部报错(500)\n内容：${content}` };
    }
    env.log(`未知异常 HTTP ${r.status}：${content}`);
    return { ok: false, repeat: false, msg: `请求返回了异常状态码: ${r.status}\n内容：${content}` };
  }

  async function checkin() {
    env.log(`===== ${CONFIG.name} 签到开始 =====`);
    env.log(`默认执行时间（cron）：${CONFIG.cron}`);

    // 统一收尾：先打结束分隔行，再发通知
    const finish = (subtitle, body) => {
      env.log(`===== ${CONFIG.name} 签到结束 =====`);
      env.notify(`${CONFIG.name} 签到`, subtitle, body);
      return env.done();
    };
    checkExpiry();

    const manual = String(CONFIG.cookie || '').trim();
    const cookie = manual || env.read(PREF.cookie);
    if (!cookie) {
      env.log('未找到 Cookie');
      return finish('❌ 无法签到', '未检测到 Cookie，请开启抓取并访问 NodeSeek 个人主页登录一次');
    }
    env.log(`Cookie 来源：${manual ? 'CONFIG 手动填写' : '抓取保存'}（${mask(cookie)}）`);

    const total = CONFIG.maxRetry + 1;
    let lastError = '';
    for (let attempt = 0; attempt < total; attempt += 1) {
      if (attempt > 0) {
        env.log(`${CONFIG.retryDelay / 1000} 秒后第 ${attempt} 次重试`);
        await sleep(CONFIG.retryDelay);
      }
      try {
        env.log(`提交签到（第 ${attempt + 1}/${total} 次）`);
        const r = await submit(cookie);
        env.log(`返回 HTTP ${r.status}`);
        const v = judge(r);
        if (v.repeat) {
          return finish('ℹ️ 今日已签到', v.msg);
        }
        if (v.ok) {
          return finish('✅ 签到成功', v.msg);
        }
        return finish('❌ 签到失败', v.msg);
      } catch (e) {
        lastError = String(e && e.message ? e.message : e);
        env.log(`第 ${attempt + 1}/${total} 次请求失败：${lastError}`);
      }
    }

    return finish('❌ 网络请求异常', `${lastError}\n已重试 ${CONFIG.maxRetry} 次`);
  }

  /* ---------------- 入口 ---------------- */
  const isRewrite = typeof $request !== 'undefined' && $request;
  if (isRewrite) {
    capture();
  } else {
    checkin();
  }
})();
