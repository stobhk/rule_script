/*
 * 115 网盘自动签到（Quantumult X 版）
 * 由 script/surge/115/115-checkin.js 转换而来，逻辑保持一致，仅替换运行环境接口：
 *   $persistentStore -> $prefs     $notification.post -> $notify     $httpClient -> $task.fetch
 *
 * 一个文件同时承担两件事：
 *   1. 抓 Cookie：被 [rewrite_local] 的 script-request-header 调用（存在 $request 时自动进入抓取模式）
 *   2. 定时签到：被 [task_local] 的 cron 调用（无 $request 时进入签到模式）
 *
 * 部署（把下面的路径换成你自己的脚本地址）：
 *   [rewrite_local]
 *   ^https?:\/\/(?:webapi|proapi)\.115\.com\/ url script-request-header https://raw.githubusercontent.com/stobhk/rule_script/main/script/qx/115/115.js
 *   [task_local]
 *   13 9 * * * https://raw.githubusercontent.com/stobhk/rule_script/main/script/qx/115/115.js, tag=115签到, enabled=true
 *   [mitm]
 *   hostname = 115.com, webapi.115.com, proapi.115.com
 *
 * Cookie 组装规则：抓包保存的 Cookie 为基底，CONFIG.uid/cid/seid/kid 中手动填了就用手动的值覆盖同名项。
 * 签到接口：GET/POST https://proapi.115.com/ios/2.0/user/points_sign
 *   POST 需要 token = sha1("<UID 数字部分>-Points_Sign@#115-<秒级时间戳>") 与 token_time
 */
(() => {
  'use strict';

  /* ==================== 可修改参数 ==================== */
  const CONFIG = {
    name: '115 网盘',
    // 默认执行时间：13 9 * * *（每天 09:13）。
    // 注意：QX 的调度时间写在 qx.conf 的 [task_local] 行首，改这里不会改变调度，仅作为记录与文档。
    cron: '13 9 * * *',
    notify: true,          // 是否发通知（false 只写日志）
    maxRetry: 3,           // 签到失败重试次数
    retryDelay: 1500,      // 重试间隔（毫秒）
    force: false,          // true = 忽略「今日已签到」本地记录，强制请求一次
    // 手动填写的 Cookie 字段（留空则完全使用抓包结果）
    uid: '',
    cid: '',
    seid: '',
    kid: ''
  };

  const PREF = {
    cookie: 'p115_cookie',
    uid: 'p115_uid',
    sign: 'p115_sign_done'
  };

  const API = 'https://proapi.115.com/ios/2.0/user/points_sign';
  const UA = 'Mozilla/5.0';
  const CORE_FIELDS = ['UID', 'CID', 'SEID'];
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
    done() {
      try { $done(); } catch (e) { /* ignore */ }
    }
  };

  /* ---------------- 工具 ---------------- */
  const pad2 = (n) => (n < 10 ? `0${n}` : `${n}`);

  // 固定按 UTC+8 取日期，避免设备时区差异导致「一天两次签到」
  const today = () => {
    const d = new Date(Date.now() + 8 * 3600 * 1000);
    return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
  };

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const toJson = (text) => {
    try { return JSON.parse(String(text)); } catch (e) { return null; }
  };

  const nz = (v) => {
    const s = String(v === undefined || v === null ? '' : v).trim();
    return /^(none|null|nil|undefined|-|false)$/i.test(s) ? '' : s;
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

  // 按原顺序拆 Cookie，便于覆盖后原样拼回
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
    cookieEntries(str).forEach((e) => { map[e[0].toUpperCase()] = e[1]; });
    return map;
  };

  // UID 形如 "12345678_A1_1699999999_xxx"，token 只取第一个下划线前的数字
  const uidOf = (cookie) => {
    const map = cookieMap(cookie);
    return String(map.UID || '').split('_')[0].replace(/[^0-9]/g, '');
  };

  const sha1 = (str) => {
    const bytes = [];
    for (let i = 0; i < str.length; i += 1) bytes.push(str.charCodeAt(i) & 0xff);
    const bitLen = bytes.length * 8;
    bytes.push(0x80);
    while (bytes.length % 64 !== 56) bytes.push(0);
    bytes.push(0, 0, 0, 0);
    bytes.push((bitLen >>> 24) & 0xff, (bitLen >>> 16) & 0xff, (bitLen >>> 8) & 0xff, bitLen & 0xff);

    let h0 = 0x67452301; let h1 = 0xEFCDAB89; let h2 = 0x98BADCFE; let h3 = 0x10325476; let h4 = 0xC3D2E1F0;

    for (let off = 0; off < bytes.length; off += 64) {
      const w = [];
      for (let k = 0; k < 16; k += 1) {
        w[k] = (bytes[off + k * 4] << 24) | (bytes[off + k * 4 + 1] << 16)
          | (bytes[off + k * 4 + 2] << 8) | bytes[off + k * 4 + 3];
      }
      for (let k = 16; k < 80; k += 1) {
        const x = w[k - 3] ^ w[k - 8] ^ w[k - 14] ^ w[k - 16];
        w[k] = (x << 1) | (x >>> 31);
      }

      let a = h0; let b = h1; let c = h2; let d = h3; let e = h4;
      for (let k = 0; k < 80; k += 1) {
        let f; let kk;
        if (k < 20) { f = (b & c) | (~b & d); kk = 0x5A827999; } else if (k < 40) { f = b ^ c ^ d; kk = 0x6ED9EBA1; } else if (k < 60) { f = (b & c) | (b & d) | (c & d); kk = 0x8F1BBCDC; } else { f = b ^ c ^ d; kk = 0xCA62C1D6; }
        const t = (((a << 5) | (a >>> 27)) + f + e + kk + w[k]) | 0;
        e = d; d = c; c = ((b << 30) | (b >>> 2)) | 0; b = a; a = t;
      }

      h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0; h4 = (h4 + e) | 0;
    }

    const hex = (n) => (`00000000${(n >>> 0).toString(16)}`).slice(-8);
    return hex(h0) + hex(h1) + hex(h2) + hex(h3) + hex(h4);
  };

  /* ---------------- Cookie 组装：手动项覆盖抓取项 ---------------- */
  function resolveCookie() {
    const captured = env.read(PREF.cookie).trim();
    const base = captured;

    const manual = {
      UID: nz(CONFIG.uid),
      CID: nz(CONFIG.cid),
      SEID: nz(CONFIG.seid),
      KID: nz(CONFIG.kid)
    };

    const entries = cookieEntries(base);
    const seen = {};
    const overridden = [];
    const result = [];

    entries.forEach((e) => {
      const name = e[0];
      const upper = name.toUpperCase();
      let value = e[1];
      if (manual[upper]) {
        if (value !== manual[upper]) overridden.push(upper);
        value = manual[upper];
      }
      if (upper === 'KID' && !value) return;
      result.push(`${name}=${value}`);
      seen[upper] = true;
    });

    Object.keys(manual).forEach((name) => {
      if (!manual[name] || seen[name]) return;
      result.push(`${name}=${manual[name]}`);
      overridden.push(name);
      seen[name] = true;
    });

    const missing = CORE_FIELDS.filter((name) => !seen[name]);
    const source = [];
    if (captured) source.push('抓取保存');
    if (overridden.length) source.push(`手动覆盖 ${overridden.join('/')}`);

    return {
      cookie: missing.length ? '' : result.join('; '),
      missing,
      source: source.length ? source.join(' + ') : '无'
    };
  }

  /* ---------------- 抓 Cookie（rewrite：script-request-header） ---------------- */
  function capture() {
    const cookie = headerOf($request.headers, 'Cookie');
    if (!cookie) {
      env.log('本次请求无 Cookie，跳过');
      return env.done();
    }

    const map = cookieMap(cookie);
    const lacking = CORE_FIELDS.filter((name) => !map[name]);
    if (lacking.length) {
      env.log(`Cookie 缺少 ${lacking.join('/')}（未登录或未命中接口），忽略；当前字段:`, Object.keys(map).join(','));
      env.notify(`${CONFIG.name} Cookie`, '⚠️ 未获取到登录态', `缺少 ${lacking.join('/')}`);
      return env.done();
    }

    const uid = uidOf(cookie);
    const prev = env.read(PREF.cookie);
    const prevUid = uidOf(prev);
    if (prev === cookie) {
      env.log('Cookie 与已保存的一致，无需更新');
      return env.done();
    }

    env.write(PREF.cookie, cookie);
    env.write(PREF.uid, uid);

    if (!prev) {
      env.log(`已获取 Cookie，UID=${uid}`);
      env.notify(`${CONFIG.name} Cookie`, '✅ 已获取登录 Cookie', `UID ${uid}\n之后每天 ${CONFIG.cron} 自动签到`);
    } else if (prevUid && prevUid !== uid) {
      env.log(`账号已切换：${prevUid} -> ${uid}`);
      env.notify(`${CONFIG.name} Cookie`, '🔄 账号已切换', `旧 UID ${prevUid || '-'} → 新 UID ${uid}`);
    } else {
      env.log(`Cookie 已刷新（UID 未变：${uid}）`);
      env.notify(`${CONFIG.name} Cookie`, '🔄 Cookie 已更新', `UID ${uid}`);
    }
    return env.done();
  }

  /* ---------------- 签到 ---------------- */
  const baseHeaders = (cookie) => ({ Cookie: cookie, 'User-Agent': UA, Accept: '*/*' });

  async function queryStatus(cookie) {
    const resp = await env.fetch({ url: API, headers: baseHeaders(cookie), timeout: 20 });
    return toJson(resp.body);
  }

  async function sign(cookie) {
    const uid = uidOf(cookie);
    const t = Math.floor(Date.now() / 1000);
    const token = sha1(`${uid}-Points_Sign@#115-${t}`);
    const headers = baseHeaders(cookie);
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    env.log(`提交签到，token_time=${t}`);
    const resp = await env.fetch({
      url: API,
      method: 'POST',
      headers,
      body: `token=${token}&token_time=${t}`,
      timeout: 20
    });
    return { json: toJson(resp.body), status: resp.statusCode, body: resp.body };
  }

  async function checkin() {
    env.log(`===== ${CONFIG.name} 签到开始 =====`);
    env.log(`默认执行时间（cron）：${CONFIG.cron}`);

    const resolved = resolveCookie();
    if (!resolved.cookie) {
      env.log(`Cookie 不完整，缺少 ${resolved.missing.join('/')}`);
      env.notify(`${CONFIG.name} 签到`, '❌ Cookie 不完整', `缺少 ${resolved.missing.join(' / ')}\n请先登录 115 网页版触发一次抓取`);
      return env.done();
    }
    env.log(`Cookie 来源：${resolved.source}`);

    if (!uidOf(resolved.cookie)) {
      env.notify(`${CONFIG.name} 签到`, '❌ Cookie 异常', 'UID 不是数字开头，请检查 CONFIG.uid');
      return env.done();
    }

    if (!CONFIG.force && env.read(PREF.sign) === today()) {
      env.log('本地记录显示今日已签到，跳过');
      env.notify(`${CONFIG.name} 签到`, 'ℹ️ 今日已签到', '无需重复签到');
      return env.done();
    }

    const cookie = resolved.cookie;
    try {
      env.log('查询今日签到状态');
      const status = await queryStatus(cookie);
      if (!status) {
        env.notify(`${CONFIG.name} 签到`, '❌ 状态查询失败', '返回不是 JSON，请检查 Cookie 是否过期');
        return env.done();
      }
      if (status.state === false) {
        const msg = String(status.error || status.errmsg || 'state=false');
        env.log(`状态查询失败：${msg}`);
        env.notify(`${CONFIG.name} 签到`, '❌ 状态查询失败', msg);
        return env.done();
      }

      const d = status.data || {};
      const signed = Number(d.is_sign_today || d.is_signed_today || 0) === 1;
      if (signed) {
        env.write(PREF.sign, today());
        env.log('今日已签到');
        env.notify(`${CONFIG.name} 签到`, 'ℹ️ 今日已签到', '无需重复签到');
        return env.done();
      }
    } catch (e) {
      env.log(`状态查询异常：${e && e.message ? e.message : e}`);
      env.notify(`${CONFIG.name} 签到`, '❌ 状态查询失败', String(e && e.message ? e.message : e));
      return env.done();
    }

    for (let attempt = 1; attempt <= CONFIG.maxRetry; attempt += 1) {
      try {
        const r = await sign(cookie);
        if (r.json && r.json.state === true) {
          const d = r.json.data || {};
          const cd = Number(d.continuous_day || 0);
          const pn = Number(d.points_num || 0);
          env.write(PREF.sign, today());
          env.log(`签到成功：连续 ${cd} 天，获得 ${pn} 积分`);
          env.notify(`${CONFIG.name} 签到`, '✅ 签到成功', `连续签到 ${cd} 天，获得 ${pn} 积分`);
          return env.done();
        }
        const msg = (r.json && (r.json.error || r.json.errmsg))
          ? String(r.json.error || r.json.errmsg)
          : `HTTP ${r.status} ${String(r.body || '').slice(0, 120)}`;
        env.log(`第 ${attempt}/${CONFIG.maxRetry} 次签到失败：${msg}`);
        if (attempt === CONFIG.maxRetry) {
          env.notify(`${CONFIG.name} 签到`, '❌ 签到失败', `${msg}\n已重试 ${CONFIG.maxRetry} 次`);
          return env.done();
        }
        await sleep(CONFIG.retryDelay);
      } catch (e) {
        const msg = String(e && e.message ? e.message : e);
        env.log(`第 ${attempt}/${CONFIG.maxRetry} 次签到异常：${msg}`);
        if (attempt === CONFIG.maxRetry) {
          env.notify(`${CONFIG.name} 签到`, '❌ 签到失败', `${msg}\n已重试 ${CONFIG.maxRetry} 次`);
          return env.done();
        }
        await sleep(CONFIG.retryDelay);
      }
    }
    return env.done();
  }

  /* ---------------- 入口 ---------------- */
  const isRewrite = typeof $request !== 'undefined' && $request && $request.headers;
  if (isRewrite) {
    capture();
  } else {
    checkin();
  }
})();
