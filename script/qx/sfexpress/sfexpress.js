/*
 * 顺丰速运 · 会员每日签到 + 积分任务（Quantumult X 版）
 * 由本仓库 script/stash/js/sfexpress.js（MaYIHEI/paperclip）转换而来，
 * 接口地址/请求方法/headers/参数/返回判断保持不变，仅替换运行环境接口：
 *   $persistentStore -> $prefs     $notification.post -> $notify     Env.send -> $task.fetch
 *
 * 一个文件同时承担两件事：
 *   1. 抓 Cookie：被 [rewrite_local] 的 script-request-body 调用（存在 $request 时进入抓取模式）
 *   2. 定时签到：被 [task_local] 的 cron 调用（无 $request 时进入签到模式）
 *
 * 部署（把下面的路径换成你自己的脚本地址）：
 *   [rewrite_local]
 *   ^https://ccsp-egmas\.sf-express\.com/cx-app-member/member/app/user/universalSign url script-request-body https://raw.githubusercontent.com/stobhk/rule_script/main/script/qx/sfexpress/sfexpress.js
 *   [task_local]
 *   5 5 * * * https://raw.githubusercontent.com/stobhk/rule_script/main/script/qx/sfexpress/sfexpress.js, tag=顺丰速运签到, enabled=true
 *   [mitm]
 *   hostname = ccsp-egmas.sf-express.com
 *   说明：原 Surge 规则是 requires-body=true，签到要原样重放这条 App 请求换登录态，
 *         所以这里用 script-request-body（不是 script-request-header），否则存不到 body。
 *
 * 流程：
 *   1) 抓取：保存 App 换取会员页登录态的整条请求（url + headers + body）到 sfexpress_data
 *   2) 签到：重放该请求拿 sign → 用 sign 换会员页 Cookie → 签到 → 做积分任务 → 领奖励 → 查余额
 *
 * 与原脚本的差异（仅精简，不改接口）：
 *   · 去掉 Loon 专用的 http://1.1.1.1/checkin/sfexpress 面板入口与 sfexpress_detail 战报明细存储；
 *   · $argument 的 merge 开关改为 CONFIG.merge（同名同义：开启后只写日志、不单独弹通知）；
 *   · BoxJS 调试开关改为读 sfexpress_debug（与原来同一个 key），也可直接改 CONFIG.debug。
 *   · sfexpress_status / checkin_registry 的签到状态协议 v1 原样保留，签到汇总仍可读取。
 */
(() => {
  'use strict';

  /* ==================== 可修改参数 ==================== */
  const CONFIG = {
    name: '顺丰速运',
    // 默认执行时间：5 5 * * *（每天 05:05）。
    // 注意：QX 的调度时间写在 qx.conf 的 [task_local] 行首，改这里不会改变调度，仅作为记录与文档。
    cron: '5 5 * * *',
    notify: true,          // 是否发通知（false 只写日志）
    merge: false,          // 原 $argument merge=true：开启后不单独弹通知，交给签到汇总统一发
    timeout: 60,           // 原脚本 cron 的 timeout=60
    debug: false           // true = 打印接口原始响应（等同原 BoxJS 的 sfexpress_debug=true）
  };

  const PREF = {
    cookie: 'sfexpress_data',      // 抓到的整条 App 请求（url/headers/body）
    clear: 'sfexpress_clear',      // 置 true 时下次运行先清 Cookie
    debug: 'sfexpress_debug',      // 兼容原 BoxJS 调试开关
    status: 'sfexpress_status',    // 本次结果，供「签到汇总」读取
    ckTime: 'sfexpress_ck',        // Cookie 抓取时间
    registry: 'checkin_registry'   // 公共索引（签到汇总用）
  };

  const AUTHOR = 'MaYIHEI';
  const WEB = 'https://mcs-mimp-web.sf-express.com';
  const API = `${WEB}/mcs-mimp/commonPost/~memberNonactivity~`;
  const SIGN_TOKEN = 'wwesldfs29aniversaryvdld29';
  const WEB_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 mediaCode=SFEXPRESSAPP-iOS-ML';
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
      if (!CONFIG.notify || CONFIG.merge) {
        env.log(CONFIG.merge ? '通知已合并（merge=true）' : '通知已关闭', `${title} | ${text.replace(/\n/g, ' | ')}`);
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

  const errMsg = (j) => j.errorMessage || j.message || JSON.stringify(j).slice(0, 200);

  const mask = (s) => {
    const v = String(s === undefined || s === null ? '' : s);
    if (!v || v.length < 12) return '***';
    return `${v.slice(0, 6)}...${v.slice(-4)}`;
  };

  // 北京时间 YYYY-MM-DD
  const day = (t) => new Date(t + 8 * 3600 * 1000).toISOString().slice(0, 10);

  const debugOn = () => CONFIG.debug || env.read(PREF.debug) === 'true';

  const debug = (content) => {
    if (!debugOn()) return;
    env.log(`[DEBUG] ${content}`);
  };

  /* ---------------- 抓 Cookie（rewrite：script-request-body） ---------------- */
  // 保存 App 换取会员页登录态的整条请求，签到时原样重放，换出当天的网页登录态
  function capture() {
    env.log(`抓取钩子触发 ${String($request.url || '').split('?')[0]}`);

    const body = toJson($request.body);
    // App 也会为其他网页换登录态，只要会员页这条
    if (!body || body.name !== 'mcs-mimp-web.sf-express.com') {
      env.log(`不是会员页的登录请求（${body && body.name ? body.name : '无请求体'}），跳过`);
      return env.done({});
    }

    const src = $request.headers || {};
    const headers = {};
    for (const k in src) {
      if (!Object.prototype.hasOwnProperty.call(src, k)) continue;
      const lk = k.toLowerCase();
      if (['cookie', 'content-length', 'host', 'connection', 'accept-encoding'].indexOf(lk) >= 0) continue;
      headers[lk] = src[k];
    }
    if (!headers.token) {
      env.log('请求头没有 token，跳过');
      return env.done({});
    }

    const ck = { url: $request.url, headers, body: $request.body };
    const old = toJson(env.read(PREF.cookie));
    env.write(PREF.cookie, JSON.stringify(ck));

    // 打开会员页会连发几次，登录 token 没变就不重复通知
    if (old && old.headers && old.headers.token === headers.token) {
      env.log('Cookie 未变化，已更新为最新请求');
      return env.done({});
    }

    env.write(PREF.status, ''); // 新 Cookie 待签到验证，先撤掉旧的结果
    env.write(PREF.ckTime, String(Date.now())); // Cookie 抓取时间（变了才记）
    env.log(`已保存 Cookie，token=${mask(headers.token)}`);
    env.notify(`${CONFIG.name} Cookie`, '✅ 顺丰速运 Cookie 获取成功', `token: ${mask(headers.token)}\n之后每天 ${CONFIG.cron} 自动签到`);
    return env.done({});
  }

  /* ---------------- 网络 ---------------- */
  // 返回 { status, headers, body, json }；网络错误返回 null
  async function request(method, url, headers, body, noRedirect) {
    const options = { url, method, headers: headers || {}, timeout: CONFIG.timeout };
    if (body !== undefined) options.body = body;
    // 换会员页登录态要靠 302 响应头里的 Set-Cookie，原脚本在 QX 上用 opts.redirection=false 关闭自动跳转
    if (noRedirect) options.opts = { redirection: false };
    try {
      const resp = await env.fetch(options);
      const status = resp && (resp.status || resp.statusCode);
      debug(`${String(url).split('?')[0]} → HTTP ${status} ${String(resp && resp.body).slice(0, 500)}`);
      return {
        status,
        headers: (resp && resp.headers) || {},
        body: resp ? resp.body : '',
        json: toJson(resp && resp.body)
      };
    } catch (e) {
      env.log(`[ERROR] ${String(url).split('?')[0]} ${e && e.message ? e.message : e}`);
      return null;
    }
  }

  // 会员页接口：带 signature 请求头的 JSON POST
  async function post(url, body, cookie) {
    const ts = String(Date.now());
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/plain, */*',
      cookie,
      timestamp: ts,
      signature: md5(`token=${SIGN_TOKEN}&timestamp=${ts}&sysCode=MCS-MIMP-CORE`),
      syscode: 'MCS-MIMP-CORE',
      platform: 'SFAPP',
      channel: 'autoappmy',
      origin: WEB,
      'user-agent': WEB_UA
    };
    const r = await request('POST', url, headers, JSON.stringify(body));
    if (!r) return null;
    return r.json || { success: false, errorMessage: `HTTP ${r.status} ${String(r.body).slice(0, 100)}` };
  }

  const call = (path, body, cookie) => post(API + path, body, cookie);

  // 从响应头的 Set-Cookie 里取指定名字的 Cookie（各平台可能合并成一个字符串）
  function pickCookies(headers, names) {
    let key = '';
    for (const k in headers || {}) {
      if (Object.prototype.hasOwnProperty.call(headers, k) && k.toLowerCase() === 'set-cookie') { key = k; break; }
    }
    const raw = key ? [].concat(headers[key]).join('\n') : '';
    const out = [];
    names.forEach((n) => {
      const m = raw.match(new RegExp(`(?:^|[\\n,]\\s*)${n}=([^;\\s,]+)`));
      if (m) out.push(`${n}=${m[1]}`);
    });
    return out.join('; ');
  }

  /* ---------------- 签到状态（协议 v1，供签到汇总读取） ---------------- */
  // ok 正常 / cookie 需重新抓取 / fail 其他失败 / none 未使用
  function saveStatus(s, msg, asset) {
    const text = String(msg).slice(0, 100);
    // 同一天已有带奖励的成功记录时，再次运行得到的「今日已签」不覆盖它的奖励文字，只合并本次的资产等信息
    let keep = null;
    if (s === 'ok' && /^今日已/.test(text)) {
      const old = toJson(env.read(PREF.status));
      if (old && old.s === 'ok' && !/^今日已/.test(old.msg) && day(old.t) === day(Date.now())) keep = old;
    }
    const rec = { s, msg: text, asset };
    checkinReport(PREF.status, keep ? keepReward(keep, rec) : rec, {
      name: '顺丰速运',
      author: AUTHOR,
      run: 'http://1.1.1.1/checkin/sfexpress',
      open: 'https://apps.apple.com/app/id899529698'
    });
  }

  // 保留当天带奖励的旧记录（状态、奖励文字、时间），合并本次拿到的资产等；本次没有的沿用旧值
  function keepReward(old, rec) {
    const out = { s: old.s, msg: old.msg, t: old.t, asset: old.asset, exp: old.exp };
    for (const k in rec) if (rec[k] !== undefined && k !== 's' && k !== 'msg') out[k] = rec[k];
    return out;
  }

  function checkinReport(key, rec, info) {
    env.write(key, JSON.stringify(Object.assign({ v: 1, t: Date.now(), name: info.name, author: info.author }, rec)));
    let reg = {};
    try { reg = JSON.parse(env.read(PREF.registry) || '{}') || {}; } catch (e) { reg = {}; }
    if (JSON.stringify(reg[key]) === JSON.stringify(info)) return;
    reg[key] = info;
    env.write(PREF.registry, JSON.stringify(reg));
  }

  /* ---------------- 签到 ---------------- */
  function fail(msg, title) {
    // 会员页提示用户信息失效时，按需要重新抓取处理
    saveStatus(/用户信息失效|重新进入/.test(msg) ? 'cookie' : 'fail', msg);
    env.log(`失败：${msg}`);
    env.notify(CONFIG.name, title, msg);
  }

  // 重放 App 请求拿 sign，再用 sign 换会员页登录 Cookie；失败返回空串
  async function login(ck) {
    const r = await request('POST', ck.url, ck.headers, ck.body);
    if (!r) {
      fail('登录请求无响应', '❌ 网络无响应');
      return '';
    }
    const sign = r.json && r.json.success && r.json.obj && r.json.obj.sign;
    if (!sign) {
      const m = r.json ? errMsg(r.json) : `HTTP ${r.status}`;
      saveStatus('cookie', `登录失效 ${m}`);
      env.log(`换取登录 sign 失败：${m}`);
      env.notify(CONFIG.name, '🚫 Cookie 已失效', `${m}\n请打开顺丰速运 App →「我的」→ 点会员/积分入口重新抓取`);
      return '';
    }
    env.log('登录 sign 已获取，换取会员页登录态');
    const biz = JSON.stringify({ path: '/up-member/newHome', supportShare: 'YES', from: 'autoappmy' });
    const url = `${WEB}/mcs-mimp/share/app/activityRedirect?sign=${encodeURIComponent(sign)}&source=SFAPP&bizCode=${encodeURIComponent(biz)}`;
    const jump = await request('GET', url, { 'user-agent': WEB_UA }, undefined, true);
    const cookie = pickCookies(jump && jump.headers, ['sessionId', 'JSESSIONID', '_login_user_id_', '_login_mobile_']);
    if (!/sessionId=/.test(cookie)) {
      fail(`换取会员页登录态失败 HTTP ${jump ? jump.status : '无响应'}`, '❌ 登录会员页失败');
      return '';
    }
    env.log(`会员页登录态已获取（${cookie.split(';').length} 项 Cookie）`);
    return cookie;
  }

  async function flow() {
    const ck = toJson(env.read(PREF.cookie));
    if (!ck || !ck.url || !ck.headers) {
      saveStatus('none', '未抓取 Cookie');
      env.log('本地没有 Cookie');
      env.notify(CONFIG.name, '🚫 缺少 Cookie', '请先开启重写规则，打开顺丰速运 App →「我的」→ 点会员/积分入口');
      return;
    }

    // 1. 重放 App 请求，换会员页登录态
    const cookie = await login(ck);
    if (!cookie) return;

    // 2. 签到
    const lines = [];
    const today = await call('integralSignV2Service~getTodaySign', {}, cookie);
    if (!today) return fail('查询签到状态无响应', '❌ 网络无响应');
    if (!today.success) return fail(`查询签到状态失败 ${errMsg(today)}`, '❌ 查询签到状态失败');

    let signText;
    let days;
    let prizes = [];
    if (today.obj && today.obj.signed) {
      days = today.obj.dayCount;
      signText = `今日已签到，连签 ${days} 天`;
    } else {
      const s = await call('integralSignV2Service~sign', { tab: 2 }, cookie);
      if (!s) return fail('签到请求无响应', '❌ 网络无响应');
      if (!s.success || !s.obj) return fail(`签到失败 ${errMsg(s)}`, '❌ 签到失败');
      prizes = ((s.obj.award && s.obj.award.productDTOList) || []).map((p) => p.productName).filter(Boolean);
      days = s.obj.dayCount;
      signText = `成功，连签 ${days} 天${prizes.length ? `，获得 ${prizes.join('、')}` : ''}`;
    }
    env.log(`签到：${signText}`);
    lines.push(`✅ 签到：${signText}`);

    // 3. 积分任务：未完成的逐个完成（要寄件等真实操作的会失败，跳过），再一次领取全部奖励
    const list = await call('integralTaskStrategyService~queryPointTaskAndSignFromES', { channelType: '1' }, cookie);
    const tasks = (list && list.success && list.obj && list.obj.taskTitleLevels) || [];
    if (!list || !list.success) env.log(`任务列表获取失败 ${list ? errMsg(list) : '无响应'}`);
    let done = 0;
    for (let i = 0; i < tasks.length; i += 1) {
      const t = tasks[i];
      if (t.status !== 2) continue;
      const r = await post(`${WEB}/mcs-mimp/commonRoutePost/memberEs/taskRecord/finishTask`, { taskCode: t.taskCode }, cookie);
      const ok = r && r.success && r.obj === true;
      env.log(`任务「${t.title}」${ok ? '已完成' : `跳过，${!r ? '无响应' : (r.success ? '需要在 App 里实际操作' : errMsg(r))}`}`);
      if (ok) done += 1;
    }
    const reward = await post(`${WEB}/mcs-mimp/commonNoLoginPost/~memberNonactivity~integralTaskStrategyService~fetchTasksReward`, { channelType: '1' }, cookie);
    const got = ((reward && reward.success && reward.obj) || []).reduce((n, x) => n + (Number(x.point) || 0), 0);
    if (!reward || !reward.success) env.log(`领取任务积分失败 ${reward ? errMsg(reward) : '无响应'}`);
    lines.push(`${reward && reward.success ? '✅' : '⚠️'} 积分任务：完成 ${done} 个，领取 +${got} 积分`);

    // 4. 查积分余额
    const after = await call('integralTaskStrategyService~queryPointTaskAndSignFromES', { channelType: '1' }, cookie);
    const total = after && after.success && after.obj ? after.obj.totalPoint : undefined;
    if (total !== undefined) lines.push(`ℹ️ 当前积分：${total}`);

    const signed = !/^今日已签到/.test(signText);
    // 摘要：奖励在前、连签在后，40 字内
    const parts = [prizes.length && `获得 ${prizes.join('、')}`, got && `任务 +${got} 积分`, days != null && `连签 ${days} 天`].filter(Boolean);
    const msg = (signed || got ? parts.join(' · ') : `今日已签到${days != null ? ` · 连签 ${days} 天` : ''}`).slice(0, 40) || '签到完成';
    saveStatus('ok', msg, total !== undefined ? `积分 ${total}` : undefined);

    env.log(`===== 结果：${signed ? '签到成功' : '今日已签到'} =====`);
    env.notify(CONFIG.name, signed ? '✅ 签到成功' : '✨ 今日已签到', lines.join('\n'));
  }

  async function checkin() {
    env.log(`===== ${CONFIG.name} 签到开始 =====`);
    env.log(`默认执行时间（cron）：${CONFIG.cron}`);

    if (env.read(PREF.clear) === 'true') {
      env.write(PREF.cookie, '');
      env.write(PREF.clear, 'false');
      env.log('已按 sfexpress_clear 清除 Cookie');
      env.notify(CONFIG.name, '', '✅ Cookie 已清除，请重新抓取');
      env.log(`===== ${CONFIG.name} 签到结束 =====`);
      return env.done();
    }

    try {
      await flow();
    } catch (e) {
      const msg = String(e && e.message ? e.message : e);
      saveStatus('fail', msg);
      env.log(`运行异常：${msg}`);
      env.notify(CONFIG.name, '❌ 运行异常', msg);
    }
    env.log(`===== ${CONFIG.name} 签到结束 =====`);
    return env.done();
  }

  /**
   * 轻量 MD5 实现（基于 Joseph Myers 公版实现 v2.2，与源脚本一致）
   * 输入 utf-8 字符串，输出 32 位小写 hex
   */
  function md5(str) {
    function rotateLeft(lValue, iShiftBits) {
      return (lValue << iShiftBits) | (lValue >>> (32 - iShiftBits));
    }
    function addUnsigned(lX, lY) {
      const lX8 = (lX & 0x80000000), lY8 = (lY & 0x80000000);
      const lX4 = (lX & 0x40000000), lY4 = (lY & 0x40000000);
      const lResult = (lX & 0x3FFFFFFF) + (lY & 0x3FFFFFFF);
      if (lX4 & lY4) return (lResult ^ 0x80000000 ^ lX8 ^ lY8);
      if (lX4 | lY4) {
        if (lResult & 0x40000000) return (lResult ^ 0xC0000000 ^ lX8 ^ lY8);
        return (lResult ^ 0x40000000 ^ lX8 ^ lY8);
      }
      return (lResult ^ lX8 ^ lY8);
    }
    function F(x, y, z) { return (x & y) | ((~x) & z); }
    function G(x, y, z) { return (x & z) | (y & (~z)); }
    function H(x, y, z) { return (x ^ y ^ z); }
    function I(x, y, z) { return (y ^ (x | (~z))); }
    function FF(a, b, c, d, x, s, ac) {
      a = addUnsigned(a, addUnsigned(addUnsigned(F(b, c, d), x), ac));
      return addUnsigned(rotateLeft(a, s), b);
    }
    function GG(a, b, c, d, x, s, ac) {
      a = addUnsigned(a, addUnsigned(addUnsigned(G(b, c, d), x), ac));
      return addUnsigned(rotateLeft(a, s), b);
    }
    function HH(a, b, c, d, x, s, ac) {
      a = addUnsigned(a, addUnsigned(addUnsigned(H(b, c, d), x), ac));
      return addUnsigned(rotateLeft(a, s), b);
    }
    function II(a, b, c, d, x, s, ac) {
      a = addUnsigned(a, addUnsigned(addUnsigned(I(b, c, d), x), ac));
      return addUnsigned(rotateLeft(a, s), b);
    }
    function convertToWordArray(input) {
      let lWordCount;
      const lMessageLength = input.length;
      const lNumberOfWords_temp1 = lMessageLength + 8;
      const lNumberOfWords_temp2 = (lNumberOfWords_temp1 - (lNumberOfWords_temp1 % 64)) / 64;
      const lNumberOfWords = (lNumberOfWords_temp2 + 1) * 16;
      const lWordArray = Array(lNumberOfWords - 1);
      let lBytePosition = 0;
      let lByteCount = 0;
      while (lByteCount < lMessageLength) {
        lWordCount = (lByteCount - (lByteCount % 4)) / 4;
        lBytePosition = (lByteCount % 4) * 8;
        lWordArray[lWordCount] = (lWordArray[lWordCount] | (input.charCodeAt(lByteCount) << lBytePosition));
        lByteCount++;
      }
      lWordCount = (lByteCount - (lByteCount % 4)) / 4;
      lBytePosition = (lByteCount % 4) * 8;
      lWordArray[lWordCount] = lWordArray[lWordCount] | (0x80 << lBytePosition);
      lWordArray[lNumberOfWords - 2] = lMessageLength << 3;
      lWordArray[lNumberOfWords - 1] = lMessageLength >>> 29;
      return lWordArray;
    }
    function wordToHex(lValue) {
      let WordToHexValue = '', WordToHexValue_temp = '', lByte, lCount;
      for (lCount = 0; lCount <= 3; lCount++) {
        lByte = (lValue >>> (lCount * 8)) & 255;
        WordToHexValue_temp = `0${lByte.toString(16)}`;
        WordToHexValue = WordToHexValue + WordToHexValue_temp.substr(WordToHexValue_temp.length - 2, 2);
      }
      return WordToHexValue;
    }
    function utf8Encode(input) {
      let string = input.replace(/\r\n/g, '\n');
      let utftext = '';
      for (let n = 0; n < string.length; n++) {
        const c = string.charCodeAt(n);
        if (c < 128) utftext += String.fromCharCode(c);
        else if ((c > 127) && (c < 2048)) {
          utftext += String.fromCharCode((c >> 6) | 192);
          utftext += String.fromCharCode((c & 63) | 128);
        } else {
          utftext += String.fromCharCode((c >> 12) | 224);
          utftext += String.fromCharCode(((c >> 6) & 63) | 128);
          utftext += String.fromCharCode((c & 63) | 128);
        }
      }
      return utftext;
    }
    let x = [], k, AA, BB, CC, DD, a, b, c, d;
    const S11 = 7, S12 = 12, S13 = 17, S14 = 22;
    const S21 = 5, S22 = 9, S23 = 14, S24 = 20;
    const S31 = 4, S32 = 11, S33 = 16, S34 = 23;
    const S41 = 6, S42 = 10, S43 = 15, S44 = 21;
    str = utf8Encode(str);
    x = convertToWordArray(str);
    a = 0x67452301; b = 0xEFCDAB89; c = 0x98BADCFE; d = 0x10325476;
    for (k = 0; k < x.length; k += 16) {
      AA = a; BB = b; CC = c; DD = d;
      a = FF(a, b, c, d, x[k + 0], S11, 0xD76AA478);
      d = FF(d, a, b, c, x[k + 1], S12, 0xE8C7B756);
      c = FF(c, d, a, b, x[k + 2], S13, 0x242070DB);
      b = FF(b, c, d, a, x[k + 3], S14, 0xC1BDCEEE);
      a = FF(a, b, c, d, x[k + 4], S11, 0xF57C0FAF);
      d = FF(d, a, b, c, x[k + 5], S12, 0x4787C62A);
      c = FF(c, d, a, b, x[k + 6], S13, 0xA8304613);
      b = FF(b, c, d, a, x[k + 7], S14, 0xFD469501);
      a = FF(a, b, c, d, x[k + 8], S11, 0x698098D8);
      d = FF(d, a, b, c, x[k + 9], S12, 0x8B44F7AF);
      c = FF(c, d, a, b, x[k + 10], S13, 0xFFFF5BB1);
      b = FF(b, c, d, a, x[k + 11], S14, 0x895CD7BE);
      a = FF(a, b, c, d, x[k + 12], S11, 0x6B901122);
      d = FF(d, a, b, c, x[k + 13], S12, 0xFD987193);
      c = FF(c, d, a, b, x[k + 14], S13, 0xA679438E);
      b = FF(b, c, d, a, x[k + 15], S14, 0x49B40821);
      a = GG(a, b, c, d, x[k + 1], S21, 0xF61E2562);
      d = GG(d, a, b, c, x[k + 6], S22, 0xC040B340);
      c = GG(c, d, a, b, x[k + 11], S23, 0x265E5A51);
      b = GG(b, c, d, a, x[k + 0], S24, 0xE9B6C7AA);
      a = GG(a, b, c, d, x[k + 5], S21, 0xD62F105D);
      d = GG(d, a, b, c, x[k + 10], S22, 0x2441453);
      c = GG(c, d, a, b, x[k + 15], S23, 0xD8A1E681);
      b = GG(b, c, d, a, x[k + 4], S24, 0xE7D3FBC8);
      a = GG(a, b, c, d, x[k + 9], S21, 0x21E1CDE6);
      d = GG(d, a, b, c, x[k + 14], S22, 0xC33707D6);
      c = GG(c, d, a, b, x[k + 3], S23, 0xF4D50D87);
      b = GG(b, c, d, a, x[k + 8], S24, 0x455A14ED);
      a = GG(a, b, c, d, x[k + 13], S21, 0xA9E3E905);
      d = GG(d, a, b, c, x[k + 2], S22, 0xFCEFA3F8);
      c = GG(c, d, a, b, x[k + 7], S23, 0x676F02D9);
      b = GG(b, c, d, a, x[k + 12], S24, 0x8D2A4C8A);
      a = HH(a, b, c, d, x[k + 5], S31, 0xFFFA3942);
      d = HH(d, a, b, c, x[k + 8], S32, 0x8771F681);
      c = HH(c, d, a, b, x[k + 11], S33, 0x6D9D6122);
      b = HH(b, c, d, a, x[k + 14], S34, 0xFDE5380C);
      a = HH(a, b, c, d, x[k + 1], S31, 0xA4BEEA44);
      d = HH(d, a, b, c, x[k + 4], S32, 0x4BDECFA9);
      c = HH(c, d, a, b, x[k + 7], S33, 0xF6BB4B60);
      b = HH(b, c, d, a, x[k + 10], S34, 0xBEBFBC70);
      a = HH(a, b, c, d, x[k + 13], S31, 0x289B7EC6);
      d = HH(d, a, b, c, x[k + 0], S32, 0xEAA127FA);
      c = HH(c, d, a, b, x[k + 3], S33, 0xD4EF3085);
      b = HH(b, c, d, a, x[k + 6], S34, 0x4881D05);
      a = HH(a, b, c, d, x[k + 9], S31, 0xD9D4D039);
      d = HH(d, a, b, c, x[k + 12], S32, 0xE6DB99E5);
      c = HH(c, d, a, b, x[k + 15], S33, 0x1FA27CF8);
      b = HH(b, c, d, a, x[k + 2], S34, 0xC4AC5665);
      a = II(a, b, c, d, x[k + 0], S41, 0xF4292244);
      d = II(d, a, b, c, x[k + 7], S42, 0x432AFF97);
      c = II(c, d, a, b, x[k + 14], S43, 0xAB9423A7);
      b = II(b, c, d, a, x[k + 5], S44, 0xFC93A039);
      a = II(a, b, c, d, x[k + 12], S41, 0x655B59C3);
      d = II(d, a, b, c, x[k + 3], S42, 0x8F0CCC92);
      c = II(c, d, a, b, x[k + 10], S43, 0xFFEFF47D);
      b = II(b, c, d, a, x[k + 1], S44, 0x85845DD1);
      a = II(a, b, c, d, x[k + 8], S41, 0x6FA87E4F);
      d = II(d, a, b, c, x[k + 15], S42, 0xFE2CE6E0);
      c = II(c, d, a, b, x[k + 6], S43, 0xA3014314);
      b = II(b, c, d, a, x[k + 13], S44, 0x4E0811A1);
      a = II(a, b, c, d, x[k + 4], S41, 0xF7537E82);
      d = II(d, a, b, c, x[k + 11], S42, 0xBD3AF235);
      c = II(c, d, a, b, x[k + 2], S43, 0x2AD7D2BB);
      b = II(b, c, d, a, x[k + 9], S44, 0xEB86D391);
      a = addUnsigned(a, AA); b = addUnsigned(b, BB);
      c = addUnsigned(c, CC); d = addUnsigned(d, DD);
    }
    return (wordToHex(a) + wordToHex(b) + wordToHex(c) + wordToHex(d)).toLowerCase();
  }

  /* ---------------- 入口 ---------------- */
  const isRewrite = typeof $request !== 'undefined' && $request && $request.url;
  if (isRewrite) {
    capture();
  } else {
    checkin();
  }
})();
