/*
 * 中国联通手机营业厅 · 签到 / 抽奖（Quantumult X 版）
 * 由本仓库 script/surge/unicom/unicom.js 转换而来（上游 xbwlgzs1/unicom-daily-tasks core/legacy.py）。
 * 接口地址/请求方法/headers/参数/base64+MD5 签名算法/返回判断全部保持不变，仅替换运行环境接口：
 *   $persistentStore -> $prefs     $notification.post -> $notify     $httpClient -> $task.fetch     $argument -> CONFIG
 *
 * 一个文件同时承担两件事：
 *   1. 抓登录态：被 [rewrite_local] 的 script-request-header 调用（存在 $request 时进入抓取模式）
 *   2. 定时签到：被 [task_local] 的 cron 调用（无 $request 时进入签到模式）
 *
 * 部署（把下面的路径换成你自己的脚本地址）：
 *   [rewrite_local]
 *   ^https://m.client.10010.com/ url script-request-header https://raw.githubusercontent.com/stobhk/rule_script/main/script/qx/unicom/unicom.js
 *   [task_local]
 *   5 9 * * * https://raw.githubusercontent.com/stobhk/rule_script/main/script/qx/unicom/unicom.js, tag=联通签到, enabled=true
 *   [mitm]
 *   hostname = m.client.10010.com
 *
 * 主流程（登录态校验 → 签到 → 抽奖）：
 *   1) 登录态续期   POST m.client.10010.com/mobileService/onLine.htm
 *                   用抓到的 token_online + appId 换 ecs_token、desmobile（手机号）
 *   2) 签到区       GET  activity.10010.com/sixPalaceGridTurntableLottery/signin/getContinuous
 *                   POST .../signin/daySign                       每日签到
 *                   GET  .../floor/getMonthSign + .../task/getTaskReward   月签有礼领取
 *                   POST act.10010.com/SigninApp/convert/getTelephone      话费红包总额
 *   3) 联通祝福抽奖  GET  m.client.10010.com/mobileService/openPlatform/openPlatLineNew.htm 取 ticket
 *                   GET  wocare.unisk.cn/mbh/getToken              取 sid
 *                   POST wocare.unisk.cn/api/v1/loginmbh           取 wocare token
 *                   POST .../completeTask  领任务 / 完成任务
 *                   POST .../loadInit      查剩余抽奖次数
 *                   POST .../luckDraw      抽奖（星座配对 / 大转盘 / 盲盒）
 *   wocare 接口的 body 是 base64(JSON) + MD5 签名：
 *     sign = md5( 按 key 排序的 "k=v" 拼接 + "&sign=f4cd4ffeb5554586acf65ba7110534f5" )
 *
 * 相对原脚本的精简（只精简冗余，不改任何接口）：
 *   · 回调链（cb 嵌套 + setTimeout 串行）统一改成 async/await，等待间隔保持原值（800/1000/1500ms）；
 *   · 去掉 $argument（draw 开关改到 CONFIG.draw，默认开），去掉 parseArgs；
 *   · probeWocare 由「所有账号前探一次」简化为签到前探一次（行为一致，仍只探一次）；
 *   · 抓包分支的日志收敛为「Cookie 名 + 鉴权头名 + 长度」，不再逐个打印 Cookie 值；
 *   · 原脚本其余 11 个业务模块（话费充值等）本来就没纳入，这里同样不含。
 *   持久化 key 不变：unicom_accounts（数组），字段 mobile/token_online/ecs_token/appId/ua/cookieRaw/
 *   uuid/unicomTokenId/tokenIdCookie/updatedAt 全部保留，已抓到的登录态可直接复用。
 */
(() => {
  'use strict';

  /* ==================== 可修改参数 ==================== */
  const CONFIG = {
    name: '中国联通',
    // 默认执行时间：5 9 * * *（每天 09:05）。
    // 注意：QX 的调度时间写在 qx.conf 的 [task_local] 行首，改这里不会改变调度，仅作为记录与文档。
    cron: '5 9 * * *',
    notify: true,          // 是否发通知（false 只写日志）
    draw: true,            // 原脚本 $argument 的抽奖开关：false = 只签到不抽奖
    timeout: 20,           // 单次请求超时（秒）
    ua: 'Dalvik/2.1.0 (Linux; U; Android 12; Mi 10 Pro MIUI/21.11.3);unicom{version:android@11.0802}',
    appVersion: 'android@11.0802',
    maxDraw: 5             // 单个活动一次最多抽几次，防止次数统计异常时死循环
  };

  const PREF = {
    accounts: 'unicom_accounts'   // 与 Surge 版同一个 key
  };

  const WOCARE_CHANNEL = 'wocareMBHServiceLife1';
  const WOCARE_APIKEY = 'beea1c7edf7c4989b2d3621c4255132f';
  const WOCARE_ENCKEY = 'f4cd4ffeb5554586acf65ba7110534f5';
  const WOCARE_ACTIVITIES = [
    { name: '星座配对', id: 2 },
    { name: '大转盘', id: 3 },
    { name: '盲盒抽奖', id: 4 }
  ];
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
    done(result) {
      try {
        if (typeof result === 'undefined') $done();
        else $done(result);
      } catch (e) { /* ignore */ }
    }
  };

  const log = (...args) => env.log(...args);
  const notify = (subtitle, body) => env.notify(CONFIG.name, subtitle, body);

  /* ---------------- 基础工具 ---------------- */
  const toJson = (text) => {
    try { return JSON.parse(String(text)); } catch (e) { return null; }
  };

  // 原脚本用 setTimeout 串行等待；QX 老版本不保证有 setTimeout，没有就退化成不等待（不影响结果）
  const sleep = (ms) => new Promise((resolve) => {
    if (typeof setTimeout !== 'function') {
      resolve();
      return;
    }
    setTimeout(resolve, ms);
  });

  // 把一长串底层报错压成一句，避免通知里塞满 inner error
  const brief = (e) => {
    let s = String(e === undefined || e === null ? '' : (e.message || e)).replace(/\s+/g, ' ');
    let i = s.indexOf('open connection to');
    if (i >= 0) {
      const rest = s.substring(i + 18).trim();
      return `无法连接 ${rest.split(' ')[0]}`;
    }
    i = s.indexOf('using outbound');
    if (i > 0) s = s.substring(0, i);
    return s.length > 70 ? `${s.substring(0, 70)}…` : s;
  };

  // DNS / 连接层失败：说明该域名本身没了或线路不通，继续重试没有意义
  const isConnectError = (e) => /lookup|NXDOMAIN|DNS|resolve|nodename|no such host|open connection|connection refused|timed?\s?out|Remote error|proxy server error/i
    .test(String(e === undefined || e === null ? '' : (e.message || e)));

  const headerOf = (headers, name) => {
    if (!headers) return '';
    const low = name.toLowerCase();
    for (const k in headers) {
      if (Object.prototype.hasOwnProperty.call(headers, k) && k.toLowerCase() === low) return headers[k];
    }
    return '';
  };

  const rand = (n, chars) => {
    const pool = chars || 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    let s = '';
    for (let i = 0; i < n; i += 1) s += pool.charAt(Math.floor(Math.random() * pool.length));
    return s;
  };

  const uuid32 = () => rand(32, '0123456789abcdef');

  const ts14 = () => {
    const d = new Date();
    const p = (x, n) => {
      let s = String(x);
      while (s.length < (n || 2)) s = `0${s}`;
      return s;
    };
    return String(d.getFullYear()) + p(d.getMonth() + 1) + p(d.getDate())
      + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  };

  const qs = (obj) => {
    const out = [];
    for (const k in obj) {
      if (!Object.prototype.hasOwnProperty.call(obj, k)) continue;
      if (obj[k] === undefined || obj[k] === null) continue;
      out.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(obj[k]))}`);
    }
    return out.join('&');
  };

  const maskMobile = (m) => {
    const s = String(m || '');
    return s.length === 11 ? `${s.substring(0, 3)}****${s.substring(7)}` : s;
  };

  // 凭据只打长度或前 12 位，避免明文落进日志
  const short = (v) => {
    const s = String(v === undefined || v === null ? '' : v);
    return s.length <= 12 ? `长度 ${s.length}` : `${s.substring(0, 12)}…(${s.length}位)`;
  };

  /* ---------- base64（自带实现，避免宿主差异） ---------- */
  const B64CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

  const utf8Bytes = (str) => {
    const out = [];
    for (let i = 0; i < str.length; i += 1) {
      const c = str.charCodeAt(i);
      if (c < 0x80) out.push(c);
      else if (c < 0x800) { out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f)); } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
        i += 1;
        const c2 = str.charCodeAt(i);
        const cp = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00);
        out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
      } else { out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f)); }
    }
    return out;
  };

  const b64encode = (str) => {
    const bytes = utf8Bytes(String(str));
    let out = '';
    for (let i = 0; i < bytes.length; i += 3) {
      const b1 = bytes[i];
      const b2 = bytes[i + 1];
      const b3 = bytes[i + 2];
      out += B64CHARS.charAt(b1 >> 2);
      out += B64CHARS.charAt(((b1 & 3) << 4) | ((b2 === undefined ? 0 : b2) >> 4));
      out += (b2 === undefined) ? '=' : B64CHARS.charAt(((b2 & 15) << 2) | ((b3 === undefined ? 0 : b3) >> 6));
      out += (b3 === undefined) ? '=' : B64CHARS.charAt(b3 & 63);
    }
    return out;
  };

  const b64decode = (str) => {
    let s = String(str || '').replace(/\s/g, '').replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    const bytes = [];
    for (let i = 0; i < s.length; i += 4) {
      const c1 = B64CHARS.indexOf(s.charAt(i));
      const c2 = B64CHARS.indexOf(s.charAt(i + 1));
      const c3 = B64CHARS.indexOf(s.charAt(i + 2));
      const c4 = B64CHARS.indexOf(s.charAt(i + 3));
      if (c1 < 0 || c2 < 0) break;
      bytes.push((c1 << 2) | (c2 >> 4));
      if (c3 >= 0) bytes.push(((c2 & 15) << 4) | (c3 >> 2));
      if (c4 >= 0) bytes.push(((c3 & 3) << 6) | c4);
    }
    let out = '';
    for (let j = 0; j < bytes.length; j += 1) out += String.fromCharCode(bytes[j]);
    try { return decodeURIComponent(escape(out)); } catch (e) { return out; }
  };

  /* ---------- MD5（wocare 签名需要；JSC 无 crypto） ---------- */
  function md5(str) {
    const add32 = (a, b) => (a + b) & 0xffffffff;
    const rol = (n, c) => (n << c) | (n >>> (32 - c));
    const cmn = (q, a, b, x, s, t) => add32(rol(add32(add32(a, q), add32(x, t)), s), b);
    const ff = (a, b, c, d, x, s, t) => cmn((b & c) | (~b & d), a, b, x, s, t);
    const gg = (a, b, c, d, x, s, t) => cmn((b & d) | (c & ~d), a, b, x, s, t);
    const hh = (a, b, c, d, x, s, t) => cmn(b ^ c ^ d, a, b, x, s, t);
    const ii = (a, b, c, d, x, s, t) => cmn(c ^ (b | ~d), a, b, x, s, t);

    const bytes = utf8Bytes(String(str));
    const len = bytes.length;
    const words = [];
    for (let i = 0; i < len; i += 1) words[i >> 2] |= bytes[i] << ((i % 4) * 8);
    words[len >> 2] |= 0x80 << ((len % 4) * 8);
    const bitLen = len * 8;
    const n = ((len + 8) >> 6) + 1;
    for (let w = words.length; w < n * 16; w += 1) words[w] = 0;
    words[n * 16 - 2] = bitLen & 0xffffffff;
    words[n * 16 - 1] = Math.floor(bitLen / 4294967296);

    let a = 1732584193; let b = -271733879; let c = -1732584194; let d = 271733878;
    for (let k = 0; k < words.length; k += 16) {
      const oa = a; const ob = b; const oc = c; const od = d;
      a = ff(a, b, c, d, words[k], 7, -680876936);
      d = ff(d, a, b, c, words[k + 1], 12, -389564586);
      c = ff(c, d, a, b, words[k + 2], 17, 606105819);
      b = ff(b, c, d, a, words[k + 3], 22, -1044525330);
      a = ff(a, b, c, d, words[k + 4], 7, -176418897);
      d = ff(d, a, b, c, words[k + 5], 12, 1200080426);
      c = ff(c, d, a, b, words[k + 6], 17, -1473231341);
      b = ff(b, c, d, a, words[k + 7], 22, -45705983);
      a = ff(a, b, c, d, words[k + 8], 7, 1770035416);
      d = ff(d, a, b, c, words[k + 9], 12, -1958414417);
      c = ff(c, d, a, b, words[k + 10], 17, -42063);
      b = ff(b, c, d, a, words[k + 11], 22, -1990404162);
      a = ff(a, b, c, d, words[k + 12], 7, 1804603682);
      d = ff(d, a, b, c, words[k + 13], 12, -40341101);
      c = ff(c, d, a, b, words[k + 14], 17, -1502002290);
      b = ff(b, c, d, a, words[k + 15], 22, 1236535329);
      a = gg(a, b, c, d, words[k + 1], 5, -165796510);
      d = gg(d, a, b, c, words[k + 6], 9, -1069501632);
      c = gg(c, d, a, b, words[k + 11], 14, 643717713);
      b = gg(b, c, d, a, words[k], 20, -373897302);
      a = gg(a, b, c, d, words[k + 5], 5, -701558691);
      d = gg(d, a, b, c, words[k + 10], 9, 38016083);
      c = gg(c, d, a, b, words[k + 15], 14, -660478335);
      b = gg(b, c, d, a, words[k + 4], 20, -405537848);
      a = gg(a, b, c, d, words[k + 9], 5, 568446438);
      d = gg(d, a, b, c, words[k + 14], 9, -1019803690);
      c = gg(c, d, a, b, words[k + 3], 14, -187363961);
      b = gg(b, c, d, a, words[k + 8], 20, 1163531501);
      a = gg(a, b, c, d, words[k + 13], 5, -1444681467);
      d = gg(d, a, b, c, words[k + 2], 9, -51403784);
      c = gg(c, d, a, b, words[k + 7], 14, 1735328473);
      b = gg(b, c, d, a, words[k + 12], 20, -1926607734);
      a = hh(a, b, c, d, words[k + 5], 4, -378558);
      d = hh(d, a, b, c, words[k + 8], 11, -2022574463);
      c = hh(c, d, a, b, words[k + 11], 16, 1839030562);
      b = hh(b, c, d, a, words[k + 14], 23, -35309556);
      a = hh(a, b, c, d, words[k + 1], 4, -1530992060);
      d = hh(d, a, b, c, words[k + 4], 11, 1272893353);
      c = hh(c, d, a, b, words[k + 7], 16, -155497632);
      b = hh(b, c, d, a, words[k + 10], 23, -1094730640);
      a = hh(a, b, c, d, words[k + 13], 4, 681279174);
      d = hh(d, a, b, c, words[k], 11, -358537222);
      c = hh(c, d, a, b, words[k + 3], 16, -722521979);
      b = hh(b, c, d, a, words[k + 6], 23, 76029189);
      a = hh(a, b, c, d, words[k + 9], 4, -640364487);
      d = hh(d, a, b, c, words[k + 12], 11, -421815835);
      c = hh(c, d, a, b, words[k + 15], 16, 530742520);
      b = hh(b, c, d, a, words[k + 2], 23, -995338651);
      a = ii(a, b, c, d, words[k], 6, -198630844);
      d = ii(d, a, b, c, words[k + 7], 10, 1126891415);
      c = ii(c, d, a, b, words[k + 14], 15, -1416354905);
      b = ii(b, c, d, a, words[k + 5], 21, -57434055);
      a = ii(a, b, c, d, words[k + 12], 6, 1700485571);
      d = ii(d, a, b, c, words[k + 3], 10, -1894986606);
      c = ii(c, d, a, b, words[k + 10], 15, -1051523);
      b = ii(b, c, d, a, words[k + 1], 21, -2054922799);
      a = ii(a, b, c, d, words[k + 8], 6, 1873313359);
      d = ii(d, a, b, c, words[k + 15], 10, -30611744);
      c = ii(c, d, a, b, words[k + 6], 15, -1560198380);
      b = ii(b, c, d, a, words[k + 13], 21, 1309151649);
      a = ii(a, b, c, d, words[k + 4], 6, -145523070);
      d = ii(d, a, b, c, words[k + 11], 10, -1120210379);
      c = ii(c, d, a, b, words[k + 2], 15, 718787259);
      b = ii(b, c, d, a, words[k + 9], 21, -343485551);
      a = add32(a, oa); b = add32(b, ob); c = add32(c, oc); d = add32(d, od);
    }
    const hex = (v) => {
      let s = '';
      for (let i = 0; i < 4; i += 1) {
        const bytev = (v >> (i * 8)) & 0xff;
        s += `0${bytev.toString(16)}`.slice(-2);
      }
      return s;
    };
    return hex(a) + hex(b) + hex(c) + hex(d);
  }

  /* ---------------- HTTP（$task.fetch 包装） ---------------- */
  async function http(options) {
    const opts = {
      url: options.url,
      method: options.method || 'GET',
      headers: options.headers || {},
      timeout: options.timeout || CONFIG.timeout
    };
    if (options.body !== undefined && options.body !== null) opts.body = options.body;
    // 取 302 的 Location 需要关闭自动跳转（与源脚本对 QX 传 opts.redirection=false 的做法一致）
    if (options.noRedirect) opts.opts = { redirection: false };
    try {
      const resp = await env.fetch(opts);
      return {
        status: resp && resp.statusCode ? resp.statusCode : 0,
        headers: (resp && resp.headers) || {},
        body: resp ? resp.body : ''
      };
    } catch (e) {
      throw new Error(brief(e));
    }
  }

  /* ---------------- 账号态 ---------------- */
  const readStore = () => {
    const raw = env.read(PREF.accounts);
    if (!raw) return [];
    const arr = toJson(raw);
    return Object.prototype.toString.call(arr) === '[object Array]' ? arr : [];
  };

  const writeStore = (list) => {
    try {
      env.write(PREF.accounts, JSON.stringify(list || []));
      return true;
    } catch (e) {
      log(`写存储失败：${brief(e)}`);
      return false;
    }
  };

  // 同一手机号（或同一 token）只保留一条，避免重复抓包产生多份账号
  function normalizeStore(list) {
    const out = [];
    const idx = {};
    (list || []).forEach((acc) => {
      if (!acc) return;
      const key = acc.mobile || acc.token_online || acc.ecs_token;
      if (!key) return;
      if (idx[key] === undefined) {
        idx[key] = out.length;
        out.push(acc);
        return;
      }
      const keep = out[idx[key]];
      const fresher = (acc.updatedAt || 0) > (keep.updatedAt || 0) ? acc : keep;
      const older = fresher === acc ? keep : acc;
      for (const k in older) if (!fresher[k]) fresher[k] = older[k];
      out[idx[key]] = fresher;
    });
    return out;
  }

  // 把 key/value 合并进一段原始 Cookie 串（同名覆盖），用于「原样回放 App 的 Cookie」
  function mergeCookie(raw, obj) {
    const pairs = [];
    const seen = {};
    String(raw || '').split(';').forEach((item) => {
      const i = item.indexOf('=');
      if (i <= 0) return;
      const k = item.slice(0, i).trim();
      pairs.push([k, item.slice(i + 1).trim()]);
      seen[k] = true;
    });
    for (const k in obj) {
      const v = obj[k];
      if (v === undefined || v === null || v === '') continue;
      if (seen[k]) {
        for (let j = 0; j < pairs.length; j += 1) if (pairs[j][0] === k) pairs[j][1] = v;
      } else pairs.push([k, v]);
    }
    return pairs.map((p) => `${p[0]}=${p[1]}`).join('; ');
  }

  function cookieOf(acc) {
    const auto = {
      TOKENID_COOKIE: `chinaunicom-${acc.tokenIdCookie || ''}`,
      UNICOM_TOKENID: acc.unicomTokenId || '',
      sdkuuid: acc.unicomTokenId || '',
      token_online: acc.token_online || '',
      appId: acc.appId || '',
      ecs_token: acc.ecs_token || ''
    };
    // 抓到过 App 原始 Cookie 就原样回放（缺失的字段再补），比凭空拼更容易被服务端接受
    if (acc.cookieRaw) return mergeCookie(acc.cookieRaw, auto);
    return mergeCookie('', auto);
  }

  function baseHeaders(acc, extra) {
    const h = {
      'User-Agent': acc.ua || CONFIG.ua,
      Accept: 'application/json, text/plain, */*',
      Cookie: cookieOf(acc)
    };
    if (extra) for (const k in extra) h[k] = extra[k];
    return h;
  }

  /* ---------------- 1) 登录态续期 ---------------- */
  async function refreshSession(acc) {
    if (!acc.token_online) {
      if (acc.ecs_token) {
        log('本地没有 token_online，直接使用抓到的 ecs_token（iOS App 的登录态通常只带这个）');
        return acc;
      }
      throw new Error('本地既没有 token_online 也没有 ecs_token，请重新抓包');
    }
    const body = qs({
      isFirstInstall: '1',
      netWay: 'Wifi',
      version: CONFIG.appVersion,
      token_online: acc.token_online,
      provinceChanel: 'general',
      deviceModel: 'ALN-AL10',
      step: 'dingshi',
      androidId: '291a7deb1d716b5a',
      reqtime: String(Date.now()),
      appId: acc.appId || ''
    });
    const resp = await http({
      url: 'https://m.client.10010.com/mobileService/onLine.htm',
      method: 'POST',
      headers: baseHeaders(acc, { 'Content-Type': 'application/x-www-form-urlencoded' }),
      body
    });
    const j = toJson(resp.body);
    if (!j) throw new Error(`onLine 返回非 JSON：${String(resp.body || '').slice(0, 120)}`);
    if (String(j.code) !== '0') throw new Error(`login failed: ${j.msg || j.code}`);
    acc.ecs_token = j.ecs_token || acc.ecs_token || '';
    acc.t3_token = j.t3_token || acc.t3_token || '';
    const mob = j.desmobile || '';
    if (/^\d{11}$/.test(mob)) acc.mobile = mob;
    acc.city = Object.prototype.toString.call(j.list) === '[object Array]' ? j.list : (acc.city || []);
    log(`登录态有效，ecs_token ${acc.ecs_token ? '已获取' : '缺失'}${acc.mobile ? `，手机号 ${maskMobile(acc.mobile)}` : ''}`);
    return acc;
  }

  /* ---------------- 2) 签到区 ---------------- */
  async function signGetContinuous(acc) {
    const url = `https://activity.10010.com/sixPalaceGridTurntableLottery/signin/getContinuous?${qs({ taskId: '', channel: 'wode', imei: acc.uuid })}`;
    const resp = await http({ url, headers: baseHeaders(acc, { Referer: 'https://img.client.10010.com/' }) });
    const j = toJson(resp.body) || {};
    if (String(j.code) !== '0000') throw new Error(`code=${j.code} ${j.desc || ''}`);
    const signed = (j.data || {}).todayIsSignIn === 'y';
    log(`签到状态：${signed ? '今日已签到' : '今日未签到'}`);
    return signed;
  }

  async function signDaySign(acc) {
    const url = 'https://activity.10010.com/sixPalaceGridTurntableLottery/signin/daySign';
    const resp = await http({
      url,
      method: 'POST',
      headers: baseHeaders(acc, { 'Content-Type': 'application/x-www-form-urlencoded', Referer: 'https://img.client.10010.com/' }),
      body: ''
    });
    const j = toJson(resp.body) || {};
    const code = String(j.code);
    if (code === '0000') {
      const d = j.data || {};
      const msg = `签到成功${d.statusDesc ? `：${d.statusDesc}` : ''}${d.redSignMessage ? ` ${d.redSignMessage}` : ''}`;
      log(msg);
      return { status: 'ok', msg };
    }
    if (code === '0002' && String(j.desc || '').indexOf('已经签到') >= 0) {
      log('签到：今日已完成');
      return { status: 'dup', msg: '今日已完成签到' };
    }
    log(`签到失败 code=${code} desc=${j.desc || ''}`);
    throw new Error(`签到失败：${j.desc || code}`);
  }

  async function getTelephone(acc) {
    const url = 'https://act.10010.com/SigninApp/convert/getTelephone';
    const resp = await http({
      url,
      method: 'POST',
      headers: baseHeaders(acc, { 'Content-Type': 'application/x-www-form-urlencoded' }),
      body: ''
    });
    const j = toJson(resp.body) || {};
    if (String(j.status) !== '0000') return null;
    const d = j.data || {};
    log(`话费红包总额：${d.telephone} 元${Number(d.needexpNumber) > 0 ? `（其中 ${d.needexpNumber} 元月底到期）` : ''}`);
    return d.telephone;
  }

  async function monthSign(acc) {
    const url = 'https://activity.10010.com/sixPalaceGridTurntableLottery/floor/getMonthSign';
    const resp = await http({ url, headers: baseHeaders(acc, { Referer: 'https://img.client.10010.com/' }) });
    const j = toJson(resp.body) || {};
    if (String(j.code) !== '0000') return 0;
    const list = (j.data || {}).taskList || [];
    const todo = list.filter((t) => String(t.taskStatus) === '1' && t.taskId && t.id);
    if (!todo.length) {
      log('月签有礼：无可领取奖励');
      return 0;
    }
    let got = 0;
    for (let i = 0; i < todo.length; i += 1) {
      const t = todo[i];
      const u = `https://activity.10010.com/sixPalaceGridTurntableLottery/task/getTaskReward?${qs({ taskId: t.taskId })}`;
      try {
        const r2 = await http({ url: u, headers: baseHeaders(acc, { Referer: 'https://img.client.10010.com/' }) });
        const jj = toJson(r2.body) || {};
        if (String(jj.code) === '0000') {
          got += 1;
          log(`月签有礼：${t.taskName || '奖励'} 领取成功`);
        } else {
          log(`月签有礼：${t.taskName || '奖励'} 领取失败 ${jj.desc || jj.code}`);
        }
      } catch (e) {
        log(`月签有礼：${t.taskName || '奖励'} 领取异常 ${brief(e)}`);
      }
      await sleep(800);
    }
    log(`月签有礼：领取完成，共 ${got} 个`);
    return got;
  }

  /* ---------------- 3) 联通祝福抽奖 ---------------- */
  function wocareBody(apiCode, requestData) {
    const timestamp = ts14() + String(new Date().getMilliseconds()).padStart(3, '0');
    const body = {
      version: '1',
      apiCode,
      channelId: WOCARE_APIKEY,
      transactionId: timestamp + rand(6, '0123456789'),
      timeStamp: timestamp,
      messageContent: b64encode(JSON.stringify(requestData || {}))
    };
    const keys = Object.keys(body).sort();
    const arr = keys.map((k) => `${k}=${body[k]}`);
    arr.push(`sign=${WOCARE_ENCKEY}`);
    body.sign = md5(arr.join('&'));
    return body;
  }

  async function wocareApi(acc, apiCode, requestData) {
    const url = `https://wocare.unisk.cn/api/v1/${apiCode}`;
    const resp = await http({
      url,
      method: 'POST',
      headers: baseHeaders(acc, { 'Content-Type': 'application/x-www-form-urlencoded', Referer: 'https://wocare.unisk.cn/' }),
      body: qs(wocareBody(apiCode, requestData))
    });
    const j = toJson(resp.body);
    if (!j) throw new Error(`非 JSON：${String(resp.body || '').slice(0, 100)}`);
    if (j.messageContent) {
      const dec = toJson(b64decode(j.messageContent));
      if (dec && typeof dec === 'object') {
        if (dec.data !== undefined) j.data = dec.data;
        if (dec.resultMsg !== undefined) j.resultMsg = dec.resultMsg;
        if (dec.resultCode !== undefined) j.resultCode = dec.resultCode;
      }
    }
    return j;
  }

  async function openPlatLine(acc, toUrl) {
    const url = `https://m.client.10010.com/mobileService/openPlatform/openPlatLineNew.htm?${qs({ to_url: toUrl })}`;
    const resp = await http({ url, headers: baseHeaders(acc), noRedirect: true });
    const loc = String(headerOf(resp.headers, 'location') || '');
    if (!loc) throw new Error('未拿到 302 Location（宿主可能自动跟随了跳转）');
    const m = /[?&]ticket=([^&]+)/.exec(loc);
    if (!m) throw new Error('Location 中无 ticket');
    return decodeURIComponent(m[1]);
  }

  async function wocareLogin(acc) {
    const toUrl = `https://wocare.unisk.cn/mbh/getToken?${qs({ channelType: WOCARE_CHANNEL, homePage: 'home', duanlianjieabc: 'qAz2m' })}`;
    const ticket = await openPlatLine(acc, toUrl);
    log('联通祝福：ticket 已获取');

    const mob = acc.mobile || '';
    const url = `https://wocare.unisk.cn/mbh/getToken?${qs({
      channelType: WOCARE_CHANNEL,
      type: '02',
      ticket,
      version: CONFIG.appVersion,
      timestamp: ts14() + String(new Date().getMilliseconds()).padStart(3, '0'),
      desmobile: mob,
      num: '0',
      postage: rand(32),
      homePage: 'home',
      duanlianjieabc: 'qAz2m',
      userNumber: mob
    })}`;
    const resp = await http({ url, headers: baseHeaders(acc), noRedirect: true });
    const loc = String(headerOf(resp.headers, 'location') || '');
    let sid = '';
    const m1 = /[?&]sid=([^&]+)/.exec(loc);
    const m2 = /[?&]uuid=([^&]+)/.exec(loc);
    if (m1) sid = decodeURIComponent(m1[1]);
    else if (m2) sid = decodeURIComponent(m2[1]);
    if (!sid) throw new Error('Location 中无 sid');
    log('联通祝福：sid 已获取');

    const j = await wocareApi(acc, 'loginmbh', { sid, channelType: WOCARE_CHANNEL, apiCode: 'loginmbh' });
    if (String(j.resultCode) !== '0000') throw new Error(`wocare 登录失败：${j.resultMsg || j.resultCode}`);
    const token = (j.data || {}).token;
    if (!token) throw new Error('wocare 登录未返回 token');
    log('联通祝福：登录成功');
    return token;
  }

  async function wocareTask(acc, token, act) {
    const j = await wocareApi(acc, 'getDrawTask', { token, channelType: WOCARE_CHANNEL, type: act.id, apiCode: 'getDrawTask' });
    if (String(j.resultCode) !== '0000') return 0;
    const list = (j.data || {}).taskList || [];
    const todo = list.filter((t) => String(t.taskStatus) === '0' || !t.taskStatus);
    let done = 0;
    for (let i = 0; i < todo.length; i += 1) {
      const t = todo[i];
      try {
        const j2 = await wocareApi(acc, 'completeTask', {
          token, channelType: WOCARE_CHANNEL, task: t.id, taskStep: '1', type: act.id, apiCode: 'completeTask'
        });
        if (String(j2.resultCode) !== '0000') {
          log(`联通祝福[${act.name}]：任务 ${t.title || t.id} 失败 ${j2.resultMsg || j2.resultCode}`);
        } else {
          done += 1;
          log(`联通祝福[${act.name}]：领取任务 ${t.title || t.id} 成功`);
          const j3 = await wocareApi(acc, 'completeTask', {
            token, channelType: WOCARE_CHANNEL, task: t.id, taskStep: '4', type: act.id, apiCode: 'completeTask'
          });
          if (String(j3.resultCode) === '0000') log(`联通祝福[${act.name}]：完成任务 ${t.title || t.id} 成功`);
        }
      } catch (e) {
        log(`联通祝福[${act.name}]：任务 ${t.title || t.id} 异常 ${brief(e)}`);
      }
      await sleep(800);
    }
    return done;
  }

  async function wocareDraw(acc, token, act) {
    const j = await wocareApi(acc, 'loadInit', { token, channelType: WOCARE_CHANNEL, type: act.id, apiCode: 'loadInit' });
    if (String(j.resultCode) !== '0000') throw new Error(`loadInit ${j.resultMsg || j.resultCode}`);
    const d = j.data || {};
    const groupId = d.zActiveModuleGroupId;
    let count = 0;
    if (act.id === 2) count = d.data && d.data.isPartake ? 0 : 1;
    else if (act.id === 3) count = parseInt(d.raffleCountValue || 0, 10) || 0;
    else count = parseInt(d.mhRaffleCountValue || 0, 10) || 0;
    if (count <= 0) {
      log(`联通祝福[${act.name}]：今日无抽奖次数`);
      return 0;
    }
    log(`联通祝福[${act.name}]：可抽 ${count} 次`);
    let left = Math.min(count, CONFIG.maxDraw);
    let got = 0;
    while (left > 0) {
      left -= 1;
      try {
        const j2 = await wocareApi(acc, 'luckDraw', {
          token, channelType: WOCARE_CHANNEL, zActiveModuleGroupId: groupId, type: act.id, apiCode: 'luckDraw'
        });
        const rd = j2.data || {};
        if (String(j2.resultCode) === '0000' && String(rd.resultCode) === '0000') {
          const prize = (rd.data || {}).prize || {};
          got += 1;
          log(`联通祝福[${act.name}]：中奖 ${prize.prizeName || ''} ${prize.prizeDesc || ''}`);
        } else {
          log(`联通祝福[${act.name}]：未中奖 ${j2.resultMsg || rd.resultMsg || ''}`);
        }
      } catch (e) {
        log(`联通祝福[${act.name}]：抽奖失败 ${brief(e)}`);
      }
      await sleep(1500);
    }
    return got;
  }

  let wocareDown = false; // 联通祝福（wocare.unisk.cn）不可用时置 true，本轮不再重试

  // 抽奖前先探一次域名：解析不了就整轮跳过，不再逐个账号去拿 ticket
  async function probeWocare() {
    if (!CONFIG.draw || wocareDown) return false;
    try {
      await http({ url: 'https://wocare.unisk.cn/', timeout: 8 });
      log('联通祝福：域名可达，继续尝试抽奖');
      return true;
    } catch (e) {
      wocareDown = true;
      log(`联通祝福：wocare.unisk.cn 不可达（${brief(e)}），本轮跳过抽奖`);
      return false;
    }
  }

  async function wocareAll(acc) {
    if (wocareDown) return { draws: 0, err: '联通祝福服务不可用，已跳过' };
    let token = '';
    try {
      token = await wocareLogin(acc);
    } catch (e) {
      if (isConnectError(e)) {
        wocareDown = true;
        log('联通祝福：wocare.unisk.cn 解析/连接失败，本轮后续账号不再尝试抽奖');
      }
      log(`联通祝福：${brief(e)}`);
      return { draws: 0, err: brief(e) };
    }
    let draws = 0;
    for (let i = 0; i < WOCARE_ACTIVITIES.length; i += 1) {
      const act = WOCARE_ACTIVITIES[i];
      try {
        await wocareTask(acc, token, act);
      } catch (e) {
        log(`联通祝福[${act.name}]：任务异常 ${brief(e)}`);
      }
      try {
        draws += await wocareDraw(acc, token, act);
      } catch (e) {
        log(`联通祝福[${act.name}]：抽奖异常 ${brief(e)}`);
      }
      await sleep(800);
    }
    return { draws };
  }

  /* ---------------- 抓登录态（rewrite：script-request-header） ---------------- */
  function capture() {
    const url = String($request.url || '');
    const headers = $request.headers || {};
    let cookie = '';
    let ua = '';
    for (const k in headers) {
      const lk = String(k).toLowerCase();
      if (lk === 'cookie') cookie = String(headers[k]);
      else if (lk === 'user-agent') ua = String(headers[k]);
    }

    // Cookie 名 + 疑似鉴权头（值只打长度/前 12 位），便于判断登录态到底存在哪里
    const kv = {};
    const names = [];
    String(cookie || '').split(';').forEach((item) => {
      const i = item.indexOf('=');
      if (i <= 0) return;
      const key = item.slice(0, i).trim();
      kv[key] = item.slice(i + 1).trim();
      names.push(key);
    });
    log(`抓包命中 ${url.split('?')[0]}`);
    log(`  Cookie 名(${names.length})：${names.join(',') || '无'}`);
    ['token_online', 'ecs_token', 'tokenId', 'token', 'c_mobile', 'desmobile', 'appId'].forEach((n) => {
      if (kv[n]) log(`  Cookie ${n} = ${short(kv[n])}`);
    });

    // 认证信息多来源识别：token_online 优先，其次 ecs_token，再从疑似鉴权头里兜底
    let token = kv.token_online || '';
    let ecs = kv.ecs_token || '';
    if (!token && !ecs) {
      for (const h in headers) {
        if (!/token|authorization/i.test(String(h))) continue;
        const v = String(headers[h] || '').replace(/^Bearer\s+/i, '').trim();
        if (v.length >= 16) { ecs = v; break; }
      }
    }
    if (!token && !ecs) {
      log('本次请求没有可用登录标识（token_online / ecs_token 都没有），跳过');
      notify('❌ 未抓到登录态', '请打开联通 App 任意页面（建议「我的」）触发一次请求');
      return env.done({});
    }

    let mobile = kv.c_mobile || kv.desmobile || '';
    if (!/^\d{11}$/.test(mobile)) mobile = '';

    let list = readStore();
    // 同一手机号 / 同一 token 视为同一账号，先取已有记录再合并字段
    let existing = null;
    for (let j = 0; j < list.length; j += 1) {
      const x = list[j];
      if ((mobile && x.mobile === mobile) || (token && x.token_online === token) || (ecs && x.ecs_token === ecs)) {
        existing = x;
        break;
      }
    }
    const rec = existing || {
      uuid: uuid32(),
      unicomTokenId: uuid32(),
      tokenIdCookie: rand(32, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'),
      mobile: ''
    };
    rec.token_online = token || rec.token_online || '';
    rec.ecs_token = ecs || rec.ecs_token || '';
    rec.appId = kv.appId || rec.appId || '';
    rec.ua = ua || rec.ua || '';
    rec.cookieRaw = cookie;
    if (mobile) rec.mobile = mobile;
    rec.updatedAt = Date.now();

    list = list.filter((it) => !(it === existing
      || (mobile && it.mobile === mobile)
      || (token && it.token_online === token)
      || (ecs && it.ecs_token === ecs)));
    list.push(rec);
    list = normalizeStore(list);
    writeStore(list);

    log(`  已保存 token_online ${rec.token_online ? '有' : '无'}，ecs_token ${rec.ecs_token ? '有' : '无'}，`
      + `appId ${rec.appId || '空'}，手机号 ${rec.mobile ? maskMobile(rec.mobile) : '未知'}，本地共 ${list.length} 个`);
    notify('✅ 登录态已抓取', `已保存 ${rec.mobile ? maskMobile(rec.mobile) : '账号'}，之后每天 ${CONFIG.cron} 自动签到/抽奖`);
    return env.done({});
  }

  /* ---------------- 主流程 ---------------- */
  async function checkin() {
    log(`===== ${CONFIG.name} 签到开始 =====`);
    log(`默认执行时间（cron）：${CONFIG.cron}`);
    try {
      const raw = readStore();
      let list = normalizeStore(raw);
      if (list.length !== raw.length) {
        log(`本地有 ${raw.length} 条记录，按手机号去重后剩 ${list.length} 条`);
        writeStore(list);
      }
      if (!list.length) {
        log('本地没有登录态');
        notify('❌ 未找到登录态', '请在 MitM 生效时打开联通 App 任意页面抓一次 Cookie');
        return;
      }

      log(`抽奖开关 ${CONFIG.draw ? '开' : '关'}，待处理账号 ${list.length} 个`);
      await probeWocare();

      const report = [];
      const seen = {}; // 运行期再按手机号/token 去一次重，兼容历史遗留的重复记录
      let ok = 0;
      let already = 0;
      let bad = 0;

      for (let i = 0; i < list.length; i += 1) {
        const acc = list[i];
        if (!acc.uuid) acc.uuid = uuid32();
        if (!acc.unicomTokenId) acc.unicomTokenId = uuid32();
        if (!acc.tokenIdCookie) acc.tokenIdCookie = rand(32, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789');

        const no = i + 1;
        const lines = [];
        log(`—— 账号${no}${acc.mobile ? `（${maskMobile(acc.mobile)}）` : ''} ——`);

        try {
          await refreshSession(acc);
        } catch (e) {
          log(`账号${no} 登录态失效：${brief(e)}`);
          report.push(`账号${no}：❌ 登录态失效（${brief(e)}）`);
          bad += 1;
          await sleep(500);
          continue;
        }

        const key = acc.mobile || acc.token_online || acc.ecs_token;
        if (key && seen[key]) {
          log(`账号${no} 与前面的记录重复（${acc.mobile ? maskMobile(acc.mobile) : '同一 token'}），跳过`);
          await sleep(200);
          continue;
        }
        if (key) seen[key] = true;

        // 签到
        try {
          const signed = await signGetContinuous(acc);
          if (signed) {
            lines.push('今日已签到');
            already += 1;
          } else {
            const r = await signDaySign(acc);
            lines.push(r.msg);
            if (r.status === 'ok') ok += 1; else already += 1;
          }
        } catch (e) {
          lines.push(`❌ 签到失败（${brief(e)}）`);
          bad += 1;
        }

        // 话费红包 + 月签有礼
        try {
          const amount = await getTelephone(acc);
          if (amount !== null && amount !== undefined) lines.push(`话费红包 ${amount} 元`);
        } catch (e) {
          log(`话费红包查询失败：${brief(e)}`);
        }
        try {
          await monthSign(acc);
        } catch (e) {
          log(`月签有礼失败：${brief(e)}`);
        }

        // 抽奖
        if (CONFIG.draw) {
          const res = await wocareAll(acc);
          if (res && res.err) lines.push(`抽奖跳过（${brief(res.err)}）`);
          else lines.push(`抽奖 ${res ? res.draws : 0} 次`);
        }

        report.push(`账号${no}：${lines.join('；')}`);
        await sleep(800);
      }

      writeStore(list);

      const body = report.join('\n') || '没有可用账号';
      log(`全部完成\n${body}`);
      let subtitle = '✅ 签到成功';
      if (bad && bad >= list.length) subtitle = '❌ 全部失败';
      else if (bad) subtitle = '⚠️ 部分失败';
      else if (!ok && already) subtitle = 'ℹ️ 今日已签到';
      notify(`${subtitle}（${list.length} 个账号）`, body);
    } catch (e) {
      log(`执行异常：${brief(e)}`);
      notify('❌ 执行异常', brief(e));
    }
    log(`===== ${CONFIG.name} 签到结束 =====`);
    env.done();
  }

  /* ---------------- 入口 ---------------- */
  const isRewrite = typeof $request !== 'undefined' && $request;
  if (isRewrite) {
    capture();
  } else {
    checkin();
  }
})();
