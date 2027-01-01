/*
 * 威锋论坛 签到 + 任务（Quantumult X 版）
 * 由 FoKit/Scripts 的 weifeng.js（原脚本走 BoxJs / 环境变量取账号密码，兼容 QX/Surge/Loon/青龙）转换而来，
 * 逻辑保持一致，仅替换运行环境接口：
 *   BoxJs / $persistentStore -> $prefs + 文件顶部 CONFIG      $notification.post -> $notify      $httpClient -> $task.fetch
 *
 * 本模块没有网页 Cookie 抓取流程（靠账号密码登录拿 token），所以只需要 [task_local]，
 * 不需要 [rewrite_local] / [mitm]。凭据两种填法（取值顺序）：
 *   1. 直接改下面 CONFIG 的 feng_username / feng_password
 *   2. 先写入 $prefs 的 feng_username / feng_password（CONFIG 留空时读它）
 * token 由脚本自动保存/复用，持久化键沿用源脚本：feng_token
 *
 * 部署（把下面的路径换成你自己的脚本地址）：
 *   [task_local]
 *   2 0 * * * https://raw.githubusercontent.com/stobhk/rule_script/main/script/qx/weifeng/weifeng.js, tag=威锋论坛签到, enabled=true
 *   （无 [rewrite_local] / [mitm]：不抓包，账号密码手填）
 *
 * 业务流程（与源脚本一致）：
 *   0. 取 token：$prefs 的 feng_token 为空时，POST https://api.wfdata.club/v1/auth/signin（account / password）
 *   1. 签到：POST https://api.wfdata.club/v1/attendance/userSignIn（x-access-token）
 *        status.code 为 0 或 1021 → 用 status.message 作为结果（message=success 即签到成功）
 *        其它 code → 判定 token 失效：清空 feng_token 后重新登录再签（源脚本的递归逻辑）
 *   2. 任务：分享 5 次（/v1/thread/share，tid=1）+ 发帖 1 次（/v2/thread/publish），
 *            再 POST /v1/task/award 交任务（task=share&taskId=13、14）
 *   3. 用户信息：GET https://api.wfdata.club/v1/user/homePageInfo（昵称/等级/金币/注册天数/连签天数）
 *
 * 所有请求都带源脚本内嵌的 x-running-env（固定串）与各接口自己的 x-request-id（公开常量，不含账号信息）。
 * 与源脚本的差异（仅健壮性，不改接口与参数）：
 *   · 参数改成 CONFIG（QX 没有 $argument / BoxJs）
 *   · 源脚本的 http_post / http_get 在出错或非 200 时不 resolve，会一直挂着不结束；这里改为抛错，
 *     让失败能及时落进日志与汇总通知
 *   · token 失效重登加了一层「最大重试次数」（源脚本是无上限递归，网络异常时可能死循环）
 */
(() => {
  'use strict';

  /* ==================== 可修改参数 ==================== */
  const CONFIG = {
    name: '威锋论坛',
    // 默认执行时间：2 0 * * *（每天 00:02）。
    // 注意：QX 的调度时间写在 qx.conf 的 [task_local] 行首，改这里不会改变调度，仅作为记录与文档。
    cron: '2 0 * * *',
    notify: true,          // 是否发通知（false 只写日志）
    // 源脚本同名参数（BoxJs 键）：留空则读 $prefs 里的同名键
    feng_username: '',
    feng_password: '',
    maxLoginRetry: 1,      // token 失效后「重新登录再签」的次数（源脚本无上限递归，这里限一层）
    timeout: 20
  };

  const PREF = {
    token: 'feng_token',           // 登录后保存的 accessToken（与源脚本同名）
    username: 'feng_username',     // 可选：把账号密码写进 $prefs，CONFIG 留空即可
    password: 'feng_password'
  };

  // 源脚本内嵌的固定设备指纹头（公开常量，与账号无关）
  const RUNNING = 'M0hhBBSkMGg71/hbUpHuOd4i4/1ZzT9LZbOzF+1dkKswn9Ib0qJkcOAnkXDwTcY4QJx6M5+lDT6y6+tQg6wGZoV/+zUcGczM3wEm0y0uB1naLlMjg+qumDkwYtey/XzovWzIs3eIwTcTTnlrMzlpB8oZ+kGBYiu9TOHfmLZUJ9jgW2FZ5c7W5ibg3uq606PxKmyVIqxJWAniJxdqEbf37601Ec031FSLZPN8TEPodEJkpkCbY6/QqD8LfQOtiipAAJi11HaK1yM78Wp+F31bPMK+YlwQS4NzibV0gA+SPp84ET23JxzgEELL/jZiAqeZMixKaHPp3clnAKf2CTYNnhQ1Y3PBcDbD4pZMVtUwRh9cMcWxFhct8T4/D+eO2/7IzJda8bwvy75AaDev3PtU2A==';

  const API = {
    // 签到（源脚本用 http_post 调用，无 body）
    signin: { method: 'POST', url: 'https://api.wfdata.club/v1/attendance/userSignIn', rid: 'UUhIl4ogsHmoE6MZNCc99B1mIRrrNqjukn0zzekcN3un0vaaH7FNHvgXi3qDMO9D' },
    // 登录（body: account=..&password=..）
    login: { method: 'POST', url: 'https://api.wfdata.club/v1/auth/signin', rid: ' /9ESQHOIeA8UQktLh6vDlMb+HHLyk+SJby4LdkK/iM0Pe68+gz9IvcQMwyk2MTDS' },
    // 个人信息（源脚本用 http_get）
    homePageInfo: { method: 'GET', url: 'https://api.wfdata.club/v1/user/homePageInfo', rid: 'ItdBL/7kPKkupGrKMKmKGedj/8Im0nDDPet4XuY92NjR83Ey/LnrfGe80vLHxfMV' },
    // 任务 1：分享（body: tid=1）
    share: { method: 'POST', url: 'https://api.wfdata.club/v1/thread/share', rid: '/R2ZHSmGTziyeazINmiY5VpSJVIoIHvZkBKufI5ujVht1gLM8W/Z3CGaxTVWEkYf' },
    // 任务 2：发帖
    publish: { method: 'POST', url: 'https://api.wfdata.club/v2/thread/publish', rid: 'D+6OXXW6hNqyUIwPjEYG6V3esfq6wfreTqLog2u0F1AYkzhRIM29erRFGwNsFA6q' },
    // 交任务（body: task=share&taskId=13|14）
    award: { method: 'POST', url: 'https://api.wfdata.club/v1/task/award', rid: 'LllYnOgUbzlLSTFSk9uUB2H7pL6/Jk3q7lSHWZKVWJqme6W0syRx7MFWGpkQN35f' }
  };

  const PUBLISH_BODY = '{"threadType":"Dynamic","content":"<p>开心</p>"}';
  const TZ_OFFSET = 8 * 3600 * 1000;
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

  const toJson = (text) => {
    try { return JSON.parse(String(text)); } catch (e) { return null; }
  };

  const nz = (v) => {
    const s = String(v === undefined || v === null ? '' : v).trim();
    return /^(none|null|nil|undefined|-|false)$/i.test(s) ? '' : s;
  };

  const errText = (e) => String(e && e.message ? e.message : e);

  // 日志里不打明文凭据：token 只打长度，账号只打前 3 位
  const mask = (v) => {
    const s = String(v === undefined || v === null ? '' : v);
    return s ? `${s.length} 位` : '空';
  };

  const maskName = (v) => {
    const s = String(v || '');
    return s.length > 3 ? `${s.slice(0, 3)}***` : `${s.slice(0, 1)}***`;
  };

  /* ---------------- 日志 / 汇总 ---------------- */
  const lines = [];
  const note = (text) => {
    env.log(String(text).replace(/\n/g, ' / '));
    lines.push(text);
  };

  const userName = nz(CONFIG.feng_username) || nz(env.read(PREF.username));
  const password = nz(CONFIG.feng_password) || nz(env.read(PREF.password));

  /* ---------------- 请求 ---------------- */
  async function call(api, opt) {
    const o = opt || {};
    const headers = {
      'x-request-id': api.rid,
      'x-running-env': RUNNING
    };
    if (o.token) headers['x-access-token'] = o.token;

    const req = { url: api.url, method: api.method, headers, timeout: CONFIG.timeout };
    if (o.body !== undefined && o.body !== null) {
      req.body = o.body;
      // 源脚本（Env.post）在有 body 且未指定 Content-Type 时统一按表单提交，这里保持一致
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
    }

    const resp = await env.fetch(req);
    const status = resp.statusCode || 0;
    const body = String(resp.body === undefined || resp.body === null ? '' : resp.body);
    // 源脚本只在 HTTP 200 时算成功，这里同样以 200 为准，非 200 当失败处理
    if (status !== 200) throw new Error(`HTTP ${status} ${body.slice(0, 120)}`);
    return body;
  }

  /* ---------------- 登录 / token ---------------- */
  async function login() {
    env.log('POST /v1/auth/signin（用账号密码换 accessToken）');
    const text = await call(API.login, { body: `account=${userName}&password=${password}` });
    const land = toJson(text);
    if (!land || !land.status) throw new Error(`登录返回无法解析：${String(text).slice(0, 120)}`);

    if (Number(land.status.code) === 0 && land.data && land.data.accessToken) {
      const token = String(land.data.accessToken);
      env.write(PREF.token, token);
      env.log(`登录成功，token 已保存（${mask(token)}）`);
      return token;
    }
    throw new Error(String(land.status.message || land.status.code || '登录失败'));
  }

  async function ensureToken() {
    const cached = env.read(PREF.token).trim();
    if (cached) {
      env.log(`使用已保存的 token（${mask(cached)}）`);
      return cached;
    }
    return login();
  }

  /* ---------------- 签到 ---------------- */
  // 返回 { ok, text, code, message }
  async function signin(retryLeft) {
    const token = env.read(PREF.token).trim() || await ensureToken();
    env.log('POST /v1/attendance/userSignIn（签到）');
    const sig = toJson(await call(API.signin, { token })) || {};
    const st = sig.status || {};
    const code = String(st.code === undefined || st.code === null ? '' : st.code);
    const message = String(st.message === undefined || st.message === null ? '' : st.message);

    // 0 = 成功；1021 源脚本同样按成功处理（message 里会写原因，如已签到）
    if (code === '0' || code === '1021') {
      const text = message === 'success' ? '✅签到成功' : `⚠️${message || `code ${code}`}`;
      return { ok: message === 'success', text, code, message };
    }

    // token 失效：清空后重新登录再签（对应源脚本 setdata('', 'feng_token') + 递归调用自己）
    env.log(`签到返回 code=${code}，判定 token 失效：${message}`);
    env.write(PREF.token, '');
    if (retryLeft > 0) {
      env.log(`重新登录后重试签到（剩余 ${retryLeft} 次）`);
      return signin(retryLeft - 1);
    }
    return { ok: false, text: `❌${message || `code ${code}`}`, code, message };
  }

  /* ---------------- 任务：分享 5 次 + 发帖 1 次 + 交任务 ---------------- */
  async function task(token) {
    env.log('任务：分享 5 次 + 发帖 1 次（源脚本固定 6 次循环，第 6 次走 publish）');
    for (let i = 0; i < 6; i += 1) {
      if (i === 5) {
        env.log(`第 ${i + 1}/6 次：发帖 /v2/thread/publish`);
        await call(API.publish, { token, body: PUBLISH_BODY });
      } else {
        env.log(`第 ${i + 1}/6 次：分享 /v1/thread/share`);
        await call(API.share, { token, body: 'tid=1' });
      }
    }

    for (const id of ['13', '14']) {
      const text = await call(API.award, { token, body: `task=share&taskId=${id}` });
      const j = toJson(text) || {};
      const msg = j.status && j.status.message ? String(j.status.message) : String(text).slice(0, 80);
      note(`任务 taskId=${id}：${msg}`);
    }
    return '所有任务已完成，详情请查看日志。';
  }

  /* ---------------- 个人信息 ---------------- */
  async function infon(token) {
    env.log('GET /v1/user/homePageInfo（个人信息）');
    const j = toJson(await call(API.homePageInfo, { token })) || {};
    return j.data || {};
  }

  /* ---------------- 汇总 ---------------- */
  function report(subtitle) {
    env.log(`===== ${CONFIG.name} 签到结束（${subtitle.replace(/^\S+\s*/, '')} | ${hhmm()}） =====`);
    env.notify(`${CONFIG.name} 签到`, subtitle, lines.join('\n') || '无明细');
    return env.done(false);
  }

  /* ---------------- 主流程 ---------------- */
  async function main() {
    env.log(`===== ${CONFIG.name} 签到开始（${hhmm()}） =====`);
    env.log(`默认执行时间（cron）：${CONFIG.cron}；实际调度以 qx.conf 的 [task_local] 行首为准`);

    if (!userName || !password) {
      note('❌ 未配置账号密码');
      return report('❌ 未配置账号密码');
    }
    env.log(`账号：${maskName(userName)}，密码：${mask(password)}`);

    let token = '';
    try {
      token = await ensureToken();
    } catch (e) {
      note(`❌ 登录失败：${errText(e)}`);
      return report('❌ 登录失败');
    }

    let signed;
    try {
      signed = await signin(CONFIG.maxLoginRetry);
    } catch (e) {
      note(`❌ 签到请求异常：${errText(e)}`);
      return report('❌ 签到失败');
    }
    note(`签到：${signed.text}`);

    let taskText = '';
    try {
      taskText = await task(env.read(PREF.token).trim() || token);
      note(`任务：${taskText}`);
    } catch (e) {
      note(`⚠️ 任务异常：${errText(e)}`);
    }

    let info = null;
    try {
      info = await infon(env.read(PREF.token).trim() || token);
    } catch (e) {
      env.log(`个人信息获取失败：${errText(e)}`);
    }
    if (info && info.userBaseInfo) {
      const u = info.userBaseInfo;
      note(`用户:${u.userName || '-'}  等级:Lv${u.level === undefined ? '-' : u.level}  金币:${info.weTicket === undefined ? '-' : info.weTicket}`
        + `  注册:${info.joinDays === undefined ? '-' : info.joinDays}天  连签:${info.signInTotalCount === undefined ? '-' : info.signInTotalCount}天`);
    }

    if (signed.ok) return report('✅ 签到成功');
    if (/已签|重复|已经签|签过/.test(signed.message)) return report('ℹ️ 今日已签到');
    return report('❌ 签到失败');
  }

  /* ---------------- 入口 ---------------- */
  // 本模块不需要抓包；万一被误配到 rewrite 里，直接放行，不做任何事
  if (typeof $request !== 'undefined' && $request) {
    env.log('本脚本不需要抓包，请只配置到 [task_local]');
    env.done(true);
  } else {
    main().catch((e) => {
      note(`❌ 运行异常：${errText(e)}`);
      report('❌ 签到失败');
    });
  }
})();
