/*
 * 吾爱破解 每日签到（Quantumult X 版）
 * 由 script/surge/52pojie/52pojie.js 转换而来，接口地址 / 请求头 / 返回判断沿用原脚本：
 *   $persistentStore -> $prefs     $notification.post -> $notify     $httpClient -> $task.fetch
 *
 * 一个文件同时承担两件事：
 *   1. 抓 Cookie：被 [rewrite_local] 的 script-request-header 调用（存在 $request 时自动进入抓取模式）
 *   2. 定时签到：被 [task_local] 的 cron 调用（无 $request 时进入签到模式）
 *
 * 部署（把下面的路径换成你自己的脚本地址）：
 *   [rewrite_local]
 *   ^https:\/\/www\.52pojie\.cn\/home\.php\? url script-request-header https://raw.githubusercontent.com/stobhk/rule_script/main/script/qx/52pojie/52pojie.js
 *   [task_local]
 *   8 9 * * * https://raw.githubusercontent.com/stobhk/rule_script/main/script/qx/52pojie/52pojie.js, tag=吾爱破解签到, enabled=true
 *   [mitm]
 *   hostname = www.52pojie.cn
 *
 * 与原脚本一致的关键点：
 *   - 持久化键名沿用原脚本：wuai_cookie（Cookie）、wuai_debug / wuai_bark_key（原脚本的调试与 Bark 参数，QX 下不再使用但仍保留说明）
 *   - Cookie 必须包含 _auth= 授权字段，否则视为未登录
 *   - 登录校验：GET https://www.52pojie.cn/home.php?mod=spacecp&ac=credit&showcredit=1
 *   - 签到接口：GET https://www.52pojie.cn/home.php?mod=task&do=apply&id=2&referer=%2F
 *   - 返回判断：已完成 / 恭喜您 => 签到成功；您已 / 下期再来 => 重复签到；需要先登录 / 先登录 => Cookie 失效；403 => 服务器暂停签到
 *
 * 精简说明：原脚本内嵌了吾爱破解 WAF（/waf_zw_verify）的 JS 挑战求解器，属于站点反爬专有算法，
 *   此处不移植。命中 WAF 挑战页时直接判定为「被 WAF 拦截」，并在通知里提示稍后重试或手动签到。
 */
(() => {
  'use strict';

  /* ==================== 可修改参数 ==================== */
  const CONFIG = {
    name: '吾爱破解',
    // 默认执行时间：8 9 * * *（每天 09:08）。
    // 注意：QX 的调度时间写在 qx.conf 的 [task_local] 行首，改这里不会改变调度，仅作为记录与文档。
    cron: '8 9 * * *',
    notify: true,          // 是否发通知（false 只写日志）
    maxRetry: 1,           // 签到失败重试次数（原脚本为单次请求，默认不重试）
    retryDelay: 3000,      // 重试间隔（毫秒）
    timeout: 20            // 单次请求超时（秒）
  };

  const PREF = {
    cookie: 'wuai_cookie'   // 沿用原脚本键名
  };

  const BASE = 'https://www.52pojie.cn';
  const CREDIT_URL = `${BASE}/home.php?mod=spacecp&ac=credit&showcredit=1`;
  const APPLY_URL = `${BASE}/home.php?mod=task&do=apply&id=2&referer=%2F`;

  // 与原脚本一致的请求头（浏览器 UA + Discuz 任务页来源）
  const HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36',
    Accept: '*/*',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8,en-GB;q=0.7,en-US;q=0.6',
    'Content-Type': 'text/plain;charset=UTF-8',
    Origin: BASE,
    Referer: `${APPLY_URL}forum.php`,
    'Sec-Fetch-Site': 'same-origin',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Dest': 'empty'
  };

  // 返回页面判断（Discuz 任务页提示语）
  const RULE = {
    success: /已完成|恭喜您|签到成功/,
    repeat: /您已|下期再来|已经签到/,
    login: /需要先登录|先登录|请先登录/,
    waf: /waf_zw_verify/
  };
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
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

  // 取 Cookie 里的某个字段（大小写不敏感）
  const cookieField = (cookie, name) => {
    const list = String(cookie || '').split(';');
    const low = name.toLowerCase();
    for (let i = 0; i < list.length; i += 1) {
      const kv = list[i];
      const p = kv.indexOf('=');
      if (p < 0) continue;
      if (kv.slice(0, p).trim().toLowerCase() === low) return kv.slice(p + 1).trim();
    }
    return '';
  };

  /* ---------------- 抓 Cookie（rewrite：script-request-header） ---------------- */
  function capture() {
    const cookie = headerOf($request.headers, 'Cookie');
    if (!cookie) {
      env.log('本次请求无 Cookie，跳过');
      return env.done({});
    }
    // 原脚本要求存在 _auth= 授权字段，否则视为未登录
    if (cookie.indexOf('_auth=') < 0) {
      env.log(`Cookie 缺少 _auth 授权字段，忽略；Cookie ${mask(cookie)}`);
      env.notify(`${CONFIG.name} Cookie`, '⚠️ 未获取到登录态', '缺少 _auth 授权字段，请确认已在网页登录');
      return env.done({});
    }

    const prev = env.read(PREF.cookie);
    if (prev === cookie) {
      env.log('Cookie 与已保存的一致，无需更新');
      return env.done({});
    }

    env.write(PREF.cookie, cookie);
    const uid = cookieField(cookie, 'htVC_2132_uid') || cookieField(cookie, 'uid');

    if (!prev) {
      env.log(`已保存 Cookie（${mask(cookie)}）`);
      env.notify(`${CONFIG.name} Cookie`, '✅ 已获取登录 Cookie', `之后每天 ${CONFIG.cron} 自动签到`);
    } else {
      env.log(`Cookie 已更新（${mask(cookie)}）`);
      env.notify(`${CONFIG.name} Cookie`, '🔄 Cookie 已更新', uid ? `UID ${uid}` : '已完成保存');
    }
    return env.done({});
  }

  /* ---------------- 签到 ---------------- */
  const headersOf = (cookie) => {
    const h = {};
    Object.keys(HEADERS).forEach((k) => { h[k] = HEADERS[k]; });
    h.Cookie = cookie;
    return h;
  };

  const request = async (url, cookie) => {
    const resp = await env.fetch({
      url,
      method: 'GET',
      headers: headersOf(cookie),
      timeout: CONFIG.timeout
    });
    return { status: resp.statusCode, body: String(resp.body === undefined || resp.body === null ? '' : resp.body) };
  };

  async function checkin() {
    env.log(`===== ${CONFIG.name} 签到开始 =====`);
    env.log(`默认执行时间（cron）：${CONFIG.cron}`);

    // 统一收尾：先打结束分隔行，再发通知
    const finish = (subtitle, body) => {
      env.log(`===== ${CONFIG.name} 签到结束 =====`);
      env.notify(`${CONFIG.name} 签到`, subtitle, body);
      return env.done();
    };

    const cookie = env.read(PREF.cookie);
    if (!cookie) {
      env.log('未找到本地 Cookie');
      return finish('❌ 未获取 Cookie', '请先打开 https://www.52pojie.cn/home.php 登录后刷新页面抓取');
    }
    if (cookie.indexOf('_auth=') < 0) {
      env.log('Cookie 缺少 _auth 授权字段');
      return finish('❌ Cookie 关键字段缺失', '_auth 字段不存在，需重新抓取');
    }
    env.log(`使用本地 Cookie（${mask(cookie)}）`);

    // 第一步：积分页校验登录态（与原脚本一致）
    try {
      env.log('校验登录态：GET 积分页');
      const credit = await request(CREDIT_URL, cookie);
      env.log(`积分页返回：HTTP ${credit.status}，长度 ${credit.body.length}`);
      if (RULE.waf.test(credit.body)) {
        env.log('命中 WAF 挑战页（waf_zw_verify）');
        return finish('⚠️ 被 WAF 拦截', '站点要求 JS 挑战验证，请稍后重试或手动签到');
      }
      if (RULE.login.test(credit.body)) {
        env.log('积分页提示需要先登录，Cookie 已失效');
        return finish('❌ Cookie 已失效', '请重新登录抓取 Cookie');
      }
    } catch (e) {
      const msg = String(e && e.message ? e.message : e);
      env.log(`积分页请求异常：${msg}`);
      return finish('❌ 登录校验失败', msg);
    }

    // 第二步：领取每日签到任务
    for (let attempt = 1; attempt <= CONFIG.maxRetry; attempt += 1) {
      try {
        env.log(`提交签到（第 ${attempt}/${CONFIG.maxRetry} 次）：GET 任务页`);
        const r = await request(APPLY_URL, cookie);
        env.log(`任务页返回：HTTP ${r.status}`);

        if (RULE.waf.test(r.body)) {
          env.log('命中 WAF 挑战页（waf_zw_verify）');
          return finish('⚠️ 被 WAF 拦截', '站点要求 JS 挑战验证，请稍后重试或手动签到');
        }
        if (RULE.success.test(r.body)) {
          env.log('签到成功');
          return finish('✅ 签到成功', '今日签到任务已完成');
        }
        if (RULE.repeat.test(r.body)) {
          env.log('已签到，无需重复');
          return finish('ℹ️ 今日已签到', '无需重复签到');
        }
        if (RULE.login.test(r.body)) {
          env.log('任务页提示需要先登录，Cookie 已失效');
          return finish('❌ Cookie 已失效', '请重新登录抓取 Cookie');
        }
        if (r.status === 403) {
          env.log('HTTP 403，服务器暂停签到');
          return finish('⚠️ 服务器暂停签到', 'HTTP 403');
        }

        const snippet = r.body.replace(/\s+/g, ' ').slice(0, 120);
        env.log(`未识别的返回：HTTP ${r.status} ${snippet}`);
        if (attempt === CONFIG.maxRetry) {
          return finish('❌ 签到失败', `返回未识别：HTTP ${r.status}`);
        }
        await sleep(CONFIG.retryDelay);
      } catch (e) {
        const msg = String(e && e.message ? e.message : e);
        env.log(`第 ${attempt}/${CONFIG.maxRetry} 次签到异常：${msg}`);
        if (attempt === CONFIG.maxRetry) {
          return finish('❌ 签到失败', `${msg}\n已重试 ${CONFIG.maxRetry} 次`);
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
