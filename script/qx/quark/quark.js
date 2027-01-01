/*
 * 夸克网盘每日签到（Quantumult X 版）
 * 由 sanqi37777/Surge-Modules 的 Scripts/quark_sign.js 主逻辑 + 本仓库 script/stash/js/quark_capture.js
 * 的抓取逻辑合并转换而来，接口地址/参数/返回判断保持不变，仅替换运行环境接口：
 *   $persistentStore -> $prefs     $notification.post -> $notify     $httpClient -> $task.fetch
 *
 * 一个文件同时承担两件事：
 *   1. 抓凭证：被 [rewrite_local] 的 script-request-header 调用（存在 $request 时自动进入抓取模式）
 *   2. 定时签到：被 [task_local] 的 cron 调用（无 $request 时进入签到模式）
 *
 * 部署（把下面的路径换成你自己的脚本地址）：
 *   [rewrite_local]
 *   ^https://drive-m\.quark\.cn/1/clouddrive/.*[?&]kps= url script-request-header https://raw.githubusercontent.com/stobhk/rule_script/main/script/qx/quark/quark.js
 *   [task_local]
 *   45 4 * * * https://raw.githubusercontent.com/stobhk/rule_script/main/script/qx/quark/quark.js, tag=夸克网盘签到, enabled=true
 *   [mitm]
 *   hostname = drive-m.quark.cn
 *
 * 凭证：夸克移动端接口把 kps / sign / vcode 三件套放在 URL 查询参数里，
 *   抓取分支把它们整体 JSON 存进 $prefs 的 quark_cred（与 Surge 版抓取脚本同一个 key，已抓到的不用重抓）；
 *   vcode 每次请求都在变，所以只按 kps（会话身份）判断是不是新账号，kps 没变就静默刷新不重复通知。
 *   凭证没有自动续期，失效时重新打开夸克 App 的签到/领空间页面即可刷新。
 * 签到接口：
 *   GET  /1/clouddrive/capacity/growth/info?pr=ucpro&fr=android&kps=..&sign=..&vcode=..
 *   POST /1/clouddrive/capacity/growth/sign?<同上参数>   body = {"sign_cyclic": true}
 */
(() => {
  'use strict';

  /* ==================== 可修改参数 ==================== */
  const CONFIG = {
    name: '夸克网盘',
    // 默认执行时间：45 4 * * *（每天 04:45）。
    // 注意：QX 的调度时间写在 qx.conf 的 [task_local] 行首，改这里不会改变调度，仅作为记录与文档。
    cron: '45 4 * * *',
    notify: true,          // 是否发通知（false 只写日志）
    pr: 'ucpro',           // 原脚本固定 pr=ucpro&fr=android，不要随意改
    fr: 'android',
    ua: 'Mozilla/5.0',     // 原脚本固定 UA
    timeout: 20,           // 单次请求超时（秒）
    signCyclic: true       // 签到 body 的 sign_cyclic（原脚本固定 true）
    // 原脚本签到失败时不做重试，这里同样不加重试，避免发明新的重试策略
  };

  const PREF = {
    cred: 'quark_cred'     // 与 Surge 版 quark_capture.js 共用同一个 key
  };

  const BASE = 'https://drive-m.quark.cn';
  const API_INFO = `${BASE}/1/clouddrive/capacity/growth/info`;
  const API_SIGN = `${BASE}/1/clouddrive/capacity/growth/sign`;
  const CRED_FIELDS = ['kps', 'sign', 'vcode'];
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

  /* ---------------- 工具 ---------------- */
  const toJson = (text) => {
    try { return JSON.parse(String(text)); } catch (e) { return null; }
  };

  // 凭据只打长度或前 12 位，避免明文落进日志
  const mask = (v) => {
    const s = String(v === undefined || v === null ? '' : v);
    return s.length <= 12 ? `长度 ${s.length}` : `${s.slice(0, 12)}…(${s.length}位)`;
  };

  const convertBytes = (b) => {
    const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
    let i = 0;
    let n = Number(b) || 0;
    while (n >= 1024 && i < units.length - 1) { n /= 1024; i += 1; }
    return `${n.toFixed(2)} ${units[i]}`;
  };

  const parseQuery = (url) => {
    const out = {};
    const raw = String(url || '');
    const i = raw.indexOf('?');
    if (i < 0) return out;
    raw.slice(i + 1).split('#')[0].split('&').forEach((kv) => {
      const eq = kv.indexOf('=');
      if (eq < 0) return;
      const k = kv.slice(0, eq);
      let v = kv.slice(eq + 1);
      try { v = decodeURIComponent(v); } catch (e) { /* 保持原样 */ }
      out[k] = v;
    });
    return out;
  };

  const baseHeaders = (extra) => {
    const h = { 'User-Agent': CONFIG.ua };
    if (extra) for (const k in extra) h[k] = extra[k];
    return h;
  };

  const buildQs = (cred) => `pr=${encodeURIComponent(CONFIG.pr)}&fr=${encodeURIComponent(CONFIG.fr)}`
    + `&kps=${encodeURIComponent(cred.kps)}`
    + `&sign=${encodeURIComponent(cred.sign)}`
    + `&vcode=${encodeURIComponent(cred.vcode)}`;

  // 原脚本行为：非 200 也算失败，并把响应体带出来定性（凭证失效 / 风控等）
  async function fetchJson(options) {
    const resp = await env.fetch(options);
    const status = resp && resp.statusCode ? resp.statusCode : 0;
    const text = resp && resp.body !== undefined && resp.body !== null ? String(resp.body) : '';
    if (status !== 200) {
      throw new Error(`HTTP ${status}: ${text.slice(0, 300)}`);
    }
    const json = toJson(text);
    if (!json) {
      throw new Error(`响应不是 JSON: ${text.slice(0, 200)}`);
    }
    return json;
  }

  /* ---------------- 抓凭证（rewrite：script-request-header） ---------------- */
  function capture() {
    const url = String($request.url || '');
    const params = parseQuery(url);

    const cred = { kps: params.kps || '', sign: params.sign || '', vcode: params.vcode || '' };
    const lacking = CRED_FIELDS.filter((n) => !cred[n]);
    if (lacking.length) {
      env.log(`本次请求缺少 ${lacking.join('/')}，跳过；已带参数:`, Object.keys(params).join(','));
      return env.done({});
    }

    const old = toJson(env.read(PREF.cred));
    // 总是写入最新一套参数，保证签到脚本拿到的是最新 vcode/sign
    env.write(PREF.cred, JSON.stringify(cred));
    env.log(`已保存凭证 kps=${mask(cred.kps)} sign=${mask(cred.sign)} vcode=${mask(cred.vcode)}`);

    // kps 不变说明还是同一个登录态，只静默刷新，不再重复弹通知
    if (old && old.kps === cred.kps) {
      env.log('kps 未变化，仅刷新 vcode/sign');
      return env.done({});
    }

    env.log(`凭证更新，来源 ${url.split('?')[0]}`);
    env.notify(`${CONFIG.name} 签到`, '✅ 凭证已抓取', `kps/sign/vcode 已存入本地\n之后每天 ${CONFIG.cron} 自动签到领空间\n凭证失效时重新打开夸克 App 的签到/领空间页面即可刷新`);
    return env.done({});
  }

  /* ---------------- 签到 ---------------- */
  function readCred() {
    const raw = env.read(PREF.cred);
    if (!raw) return { empty: true, missing: CRED_FIELDS };
    const cred = toJson(raw);
    if (!cred || typeof cred !== 'object') return { empty: false, missing: CRED_FIELDS };
    const missing = CRED_FIELDS.filter((n) => !cred[n]);
    return { empty: false, missing, kps: cred.kps, sign: cred.sign, vcode: cred.vcode };
  }

  async function flow() {
    const cred = readCred();
    if (cred.empty) {
      env.log('本地还没有凭证');
      env.notify(`${CONFIG.name} 签到`, '❌ 没有凭证', '请先开着 QX 打开夸克网盘 App，进入签到领空间/抽奖页面抓取 kps/sign/vcode 后再试');
      return;
    }
    if (cred.missing.length) {
      env.log(`本地凭证不完整，缺少 ${cred.missing.join('/')}`);
      env.notify(`${CONFIG.name} 签到`, '❌ 凭证不完整', `缺少 ${cred.missing.join(' / ')}\n请重新打开夸克网盘 App 的签到领空间页面抓一次凭证`);
      return;
    }

    const qs = buildQs(cred);
    env.log(`凭证就绪 kps=${mask(cred.kps)}`);

    env.log('查询成长信息');
    const info = await fetchJson({ url: `${API_INFO}?${qs}`, headers: baseHeaders(), timeout: CONFIG.timeout });
    const data = info && info.data;
    if (!data) {
      const msg = `获取成长信息失败（返回无 data${info && info.message ? `：${info.message}` : ''}）`;
      env.log(msg);
      env.notify(`${CONFIG.name} 签到`, '❌ 签到失败', `${msg}\n凭证可能已过期，请重新打开夸克 App 签到页抓包刷新`);
      return;
    }

    const vip = data['88VIP'] ? '88VIP' : '普通用户';
    const total = convertBytes(data.total_capacity);
    const signCap = data.cap_composition ? (data.cap_composition.sign_reward || 0) : 0;
    const cap = data.cap_sign || {};
    const head = `${vip}\n💾 总容量 ${total}，签到累计 ${convertBytes(signCap)}`;
    env.log(`成长信息：${vip}，总容量 ${total}，签到累计 ${convertBytes(signCap)}`);

    if (cap.sign_daily) {
      env.log(`今日已签到，连签 ${cap.sign_progress}/${cap.sign_target}`);
      env.notify(`${CONFIG.name} 签到`, 'ℹ️ 今日已签到', `${head}\n今日奖励 ${convertBytes(cap.sign_daily_reward)} 已计入容量，连签 (${cap.sign_progress}/${cap.sign_target})`);
      return;
    }

    env.log('今日未签到，提交签到请求');
    const r = await fetchJson({
      url: `${API_SIGN}?${qs}`,
      method: 'POST',
      headers: baseHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ sign_cyclic: CONFIG.signCyclic }),
      timeout: CONFIG.timeout
    });
    if (!r || !r.data) {
      const msg = `签到异常：${(r && r.message) || '未知错误'}`;
      env.log(msg);
      env.notify(`${CONFIG.name} 签到`, '❌ 签到失败', `${msg}\n凭证可能已过期，请重新抓包`);
      return;
    }

    const reward = r.data.sign_daily_reward;
    const progress = (cap.sign_progress || 0) + 1;
    env.log(`签到成功，本次 +${convertBytes(reward)}，连签 ${progress}/${cap.sign_target}`);

    let body = `${head}\n✅ 本次签到 +${convertBytes(reward)}，连签 (${progress}/${cap.sign_target})`;
    // 回读一次最新容量，让通知里的累计数字是签到后的（原脚本行为）
    try {
      env.log('回读最新容量');
      const again = await fetchJson({ url: `${API_INFO}?${qs}`, headers: baseHeaders(), timeout: CONFIG.timeout });
      const d2 = again && again.data;
      if (d2) {
        const newSignCap = d2.cap_composition ? (d2.cap_composition.sign_reward || 0) : signCap;
        body = `${vip}\n💾 总容量 ${convertBytes(d2.total_capacity)}，签到累计 ${convertBytes(newSignCap)}`
          + `\n✅ 本次签到 +${convertBytes(reward)}，连签 (${progress}/${cap.sign_target})`;
      }
    } catch (e) {
      env.log(`回读容量失败（不影响签到结果）：${e && e.message ? e.message : e}`);
    }

    env.notify(`${CONFIG.name} 签到`, '✅ 签到成功', body);
  }

  async function checkin() {
    env.log(`===== ${CONFIG.name} 签到开始 =====`);
    env.log(`默认执行时间（cron）：${CONFIG.cron}`);
    try {
      await flow();
    } catch (e) {
      const msg = String(e && e.message ? e.message : e);
      env.log(`签到流程异常：${msg}`);
      env.notify(`${CONFIG.name} 签到`, '❌ 签到失败', `${msg}\n凭证可能已过期，请重新打开夸克 App 签到页抓包刷新`);
    }
    env.log(`===== ${CONFIG.name} 签到结束 =====`);
    env.done();
  }

  /* ---------------- 入口 ---------------- */
  const isRewrite = typeof $request !== 'undefined' && $request && $request.headers;
  if (isRewrite) {
    capture();
  } else {
    checkin();
  }
})();
