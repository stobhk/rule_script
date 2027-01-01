/*
 * WPS 每日签到 + 福利中心打卡领会员（Quantumult X 版）
 * 由 script/stash/js/wps.js 与 wps.cookie.js 转换而来（Cookie 抓取合并进同一文件），
 * 逻辑保持一致，仅替换运行环境接口：
 *   $persistentStore -> $prefs     $notification.post -> $notify     $httpClient -> $task.fetch     $argument / BoxJs -> CONFIG
 *
 * 一个文件同时承担两件事：
 *   1. 抓 Cookie：被 [rewrite_local] 的 script-request-header 调用（存在 $request 时自动进入抓取模式）
 *      从活动页请求头里取 wps_sid，用 account.wps.cn/api/v3/islogin 换 user_id，按 uid 去重后存进 wps_accounts
 *   2. 定时签到：被 [task_local] 的 cron 调用（无 $request 时进入签到模式）
 *
 * 部署（把下面的路径换成你自己的脚本地址）：
 *   [rewrite_local]
 *   ^https:\/\/personal-act\.wps\.cn\/activity-rubik\/activity\/page_info url script-request-header https://raw.githubusercontent.com/stobhk/rule_script/main/script/qx/wps/wps.js
 *   [task_local]
 *   24 0 * * * https://raw.githubusercontent.com/stobhk/rule_script/main/script/qx/wps/wps.js, tag=WPS签到, enabled=true
 *   [mitm]
 *   hostname = personal-act.wps.cn
 *
 * 业务流程（核心流程，与源脚本一致）：
 *   0. Cookie 校验：GET https://account.wps.cn/api/v3/islogin
 *        result=ok 且返回 userid → 登录态有效；服务端明确非 ok → Cookie 已失效；网络错误 → 重试 1 次（源脚本同样区分这两类）
 *   1. 每日签到：GET  https://personal-bus.wps.cn/sign_in/v1/day_info（has_sign 则跳过）
 *                 GET  https://personal-bus.wps.cn/sign_in/v1/encrypt/key（服务端全局公钥，每次现拉）
 *                 POST https://personal-bus.wps.cn/sign_in/v1/sign_in
 *                 请求体加密：extra = AES-256-CBC-Pkcs7(明文, aesKey, aesKey[0:16])，
 *                            token = RSA-PKCS#1v1.5(aesKey, 公钥)，body = {encrypt:true, extra, pay_origin, channel}
 *   2. 福利中心打卡领会员：GET  https://personal-act.wps.cn/activity-rubik/activity/page_info
 *                          （必须带 filter_params.position，否则服务端不给用户态，序列号读不到）
 *                         POST .../component_action（fragment_collect.sign_in，明文 JSON）
 *                         有 sign_series_id 就复用（is_new_sign_series=false），无序列才新建，避免连续天数清零
 *
 * 精简说明（源脚本 1221 行，这里只保留核心流程）：
 *   保留：Cookie 抓取 → 登录态校验 → 每日签到（加密）→ 福利中心打卡领会员
 *   去掉（原因：依赖活动期组件 ID / 与签到无关，换期即失效，维护成本高）：
 *     · 限量爆款「每天10点可领」(privilege_select) —— 需踩整点抢库存，组件号随活动换期变化
 *     · 天天抽奖 (lottery_v2)、会员免费试用 (divide_prize) —— 同上
 *     · 小程序每日打卡 + 领昨日奖励 (clock_in，HMAC-SHA256/MD5 签名) —— 独立活动，不属于本模块签到
 *     · 多账号并发、wps_detail 明细缓存、checkin_registry 登记、动作随机间隔可调
 *   接口地址、请求头、加密方式、返回判断、持久化键名（wps_sid / wps_accounts / wps_status / wps_ck）全部沿用源脚本。
 *   RSA 大数运算改成纯字节数组实现（不用 BigInt），以兼容老版本 QX 的 JavaScriptCore。
 */
(() => {
  'use strict';

  /* ==================== 可修改参数 ==================== */
  const CONFIG = {
    name: 'WPS',
    // 默认执行时间：24 0 * * *（每天 00:24）。
    // 注意：QX 的调度时间写在 qx.conf 的 [task_local] 行首，改这里不会改变调度，仅作为记录与文档。
    cron: '24 0 * * *',
    notify: true,        // 是否发通知（false 只写日志）
    debug: false,        // true = 打印接口原始响应（排查用）
    sid: '',             // 手动填 wps_sid；留空则用抓取结果，或写入 $prefs 的 wps_sid
    taskSignIn: true,    // 每日签到（需加密）
    taskFragment: true   // 福利中心打卡领会员
  };

  const PREF = {
    sid: 'wps_sid',            // 抓取/手填的 wps_sid（单账号，与源脚本同名）
    accounts: 'wps_accounts',  // 账号列表 [{uid, sid}]（与抓取脚本同名，只取第一个账号）
    ck: 'wps_ck',              // Cookie 抓取时间（毫秒时间戳）
    status: 'wps_status'       // 最近一次结果（签到汇总/战报读它）
  };

  const ISLOGIN = 'https://account.wps.cn/api/v3/islogin';              // 动态取 user_id（脚本不硬编码任何账号信息）
  const ENC_KEY = 'https://personal-bus.wps.cn/sign_in/v1/encrypt/key'; // 服务端全局公钥（所有用户共用，每次现拉）
  const DAY_INFO = 'https://personal-bus.wps.cn/sign_in/v1/day_info';
  const SIGN_IN = 'https://personal-bus.wps.cn/sign_in/v1/sign_in';
  const PAGE_INFO = 'https://personal-act.wps.cn/activity-rubik/activity/page_info';
  const COMPONENT = 'https://personal-act.wps.cn/activity-rubik/activity/component_action';

  // 福利中心「天天领福利」的活动标识与组件标识（活动换期需更新，与源脚本一致）
  const FLZX = { activity_number: 'HD2025031721339450', page_number: 'YM2025060910400185' };
  // page_info 必带的 position：真 app 用它定位「福利中心」页，缺了服务端会返回未带用户态的空渲染
  const FLZX_POSITION = 'ios_flzx_grzxsdjg3001';
  // 福利中心打卡免费领会员
  const COMP_FRAGMENT = { component_number: 'ZJ2025061815352884', component_node_id: 'FN1769668388sb3w', type: 42 };

  const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 WpsiOS/26.6.1';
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

  // 北京时间 YYYY-MM-DD（设备时区可能是任意值，固定 +8）
  const beijingDate = () => {
    const d = new Date(Date.now() + TZ_OFFSET);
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

  const errText = (e) => String(e && e.message ? e.message : e);

  // 日志里不打明文凭据：sid 只打前 6 位 + 后 4 位，uid 只打前 3 位 + 后 2 位
  const maskSid = (s) => {
    const v = String(s || '');
    if (!v) return '空';
    return v.length < 12 ? '已获取' : `${v.slice(0, 6)}***${v.slice(-4)}`;
  };

  const maskUid = (uid) => {
    const v = String(uid || '');
    if (!v) return '-';
    return v.length > 5 ? `${v.slice(0, 3)}***${v.slice(-2)}` : `${v.slice(0, 1)}***`;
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

  const debug = (content) => {
    if (!CONFIG.debug) return;
    env.log(`[DEBUG] ${typeof content === 'string' ? content : JSON.stringify(content)}`);
  };

  // 把服务端各种提示归类成清晰、正确的状态文案。
  // 返回 { e: 标记, t: 文案 }；doneLabel = 本任务「已完成」的说法（已签到/已打卡）。
  // ✅ = 已做过 / 已达上限（都属正常完结）；⚠️ = 没领到（已领完/没资格/其它异常，需留意）。
  function classify(msg, doneLabel) {
    const m = String(msg || '');
    if (!m) return { e: '⚠️', t: '未成功' };
    if (/已签|has sign/i.test(m)) return { e: '✅', t: '已签到' };
    if (/Duplicate entry|已领取|已申领|已参与|已参加|已报名|已完成|重复|repeat|already/i.test(m)) return { e: '✅', t: doneLabel || '已完成' };
    if (/无.*次数|没有.*次数|次数.*(用完|不足|为0)|达到?.*上限|已达.*上限|超(出|过).*次数|reach limit|out of limit|上限/i.test(m)) return { e: '✅', t: '已达上限' };
    if (/售罄|领完|抢完|发完|抢光|领光|out of stock|库存(不足)?|no stock|sold out|stock/i.test(m)) return { e: '⚠️', t: '已领完' };
    if (/资格|不满足|未满足|不符合|无权限|没有权限|没有资格|not (match|qualified)|不在.*(范围|名单)|未达条件/i.test(m)) return { e: '⚠️', t: '没资格' };
    return { e: '⚠️', t: m.length > 30 ? `${m.slice(0, 30)}…` : m };
  }

  /* ---------------- 入口一：抓 Cookie（rewrite：script-request-header） ---------------- */

  // 抓取阶段用 wps_sid 换 user_id，判断是新号还是同号重新登录（与 wps.cookie.js 同款请求）
  async function fetchIsLogin(sid, ua) {
    const resp = await env.fetch({
      url: ISLOGIN,
      headers: { Cookie: `wps_sid=${sid}; wps_sids=${sid}`, 'User-Agent': ua || UA },
      timeout: 20
    });
    return String(resp.body === undefined || resp.body === null ? '' : resp.body);
  }

  async function capture() {
    if (String($request.method || '').toUpperCase() === 'OPTIONS') return env.done(true);

    const cookie = headerOf($request.headers, 'Cookie');
    // page_info 请求头里带整套 cookie，从中只取 wps_sid（域 wps.cn 的持久登录态，不轮换、无需刷新）
    const m = /(?:^|;\s*)wps_sids?=([^;]+)/.exec(String(cookie || ''));
    if (!m) {
      env.log('[WARN] 请求头里没找到 wps_sid，可能该请求未带登录态，换个活动页重试');
      return env.done(true);
    }
    const sid = m[1];

    let list = [];
    const parsed = toJson(env.read(PREF.accounts) || '[]');
    if (Object.prototype.toString.call(parsed) === '[object Array]') list = parsed.filter((a) => a && a.sid);
    if (env.read(PREF.sid) === sid) env.write(PREF.sid, ''); // 旧存法里就是这个号，放进列表后不再重复跑
    if (list.some((a) => a.sid === sid)) {
      env.log('[INFO] wps_sid 未变，跳过更新');
      return env.done(true);
    }

    let uid = '';
    try {
      const ua = headerOf($request.headers, 'User-Agent') || '';
      const j = toJson(await fetchIsLogin(sid, ua));
      if (!j || j.result !== 'ok' || !j.userid) {
        env.log(`[WARN] 抓到的 wps_sid 未登录或已失效：${JSON.stringify(j).slice(0, 200)}`);
        return env.done(true);
      }
      uid = String(j.userid);
    } catch (e) {
      env.log(`[WARN] 查账号失败，本次未保存，稍后再进活动页：${errText(e)}`);
      return env.done(true);
    }

    let i = -1;
    for (let k = 0; k < list.length; k += 1) {
      if (list[k].uid === uid) { i = k; break; }
    }
    if (i >= 0) list[i] = { uid, sid };
    else list.push({ uid, sid });
    env.write(PREF.accounts, JSON.stringify(list));
    env.log(`[INFO] 已保存 ${maskUid(uid)}（${maskSid(sid)}），共 ${list.length} 个账号`);
    env.write(PREF.status, ''); // 新 Cookie 待签到验证，先撤掉旧的体检结果
    env.write(PREF.ck, String(Date.now()));

    env.notify(`${CONFIG.name} Cookie`, '✅ 已获取登录 Cookie', `账号：${maskUid(uid)}${i >= 0 ? '（已更新）' : '（新增）'}\n已保存 ${list.length} 个账号`);
    return env.done(true);
  }

  /* ---------------- 入口二：签到 ---------------- */
  let curSid = '';
  let curUid = '';
  const results = [];

  const note = (text) => {
    env.log(String(text));
    results.push(text);
  };

  // 记录本次结果，供「签到汇总」：ok 正常 / cookie 需重新抓取 / fail 其他失败 / none 未使用
  function saveStatus(s, msg) {
    const text = String(msg).slice(0, 100);
    let state = s;
    // 服务器明确提示登录过期的失败，按需要重新抓取处理
    if (state === 'fail' && /过期|重新登录|未登录|请登录|登录失效|登录已失效|token\s*(失效|过期|无效)|not\s*login/i.test(text)) state = 'cookie';
    env.write(PREF.status, JSON.stringify({ v: 1, t: Date.now(), name: CONFIG.name, author: 'MaYIHEI', s: state, msg: text }));
  }

  // 优先 CONFIG.sid，其次 $prefs 的 wps_sid，最后取抓取脚本写的账号列表里的第一个账号
  function resolveSid() {
    const manual = nz(CONFIG.sid);
    if (manual) return manual;
    const saved = env.read(PREF.sid).trim();
    if (saved) return saved;
    const list = toJson(env.read(PREF.accounts) || '[]');
    if (Object.prototype.toString.call(list) === '[object Array]') {
      for (let i = 0; i < list.length; i += 1) {
        const a = list[i];
        if (a && a.sid) {
          if (a.uid) curUid = String(a.uid);
          return String(a.sid);
        }
      }
    }
    return '';
  }

  /* ---------------- HTTP（携带 wps_sid；签到带 token 头） ---------------- */
  function httpReq(method, url, opt) {
    const o = opt || {};
    const headers = {
      'User-Agent': UA,
      Cookie: `wps_sid=${curSid}; wps_sids=${curSid}`,
      Origin: 'https://personal-act.wps.cn',
      Referer: 'https://personal-act.wps.cn/'
    };
    if (o.body) headers['Content-Type'] = 'application/json';
    if (o.token) headers.token = o.token;

    const req = { url, headers, timeout: 30 };
    if (method === 'POST') {
      req.method = 'POST';
      req.body = o.body;
    }
    return env.fetch(req).then((resp) => ({
      status: resp.statusCode || 0,
      body: String(resp.body === undefined || resp.body === null ? '' : resp.body)
    }));
  }

  // 校验登录态并取 user_id（签到加密需要，不写进脚本）。返回 ok / cookie（服务端明确失效）/ net（网络问题）。
  // 关键：区分「网络超时(reject)」与「服务端明确返回非 ok(真失效)」——
  // 网络错误重试一次自愈，绝不能误报成 cookie 失效让用户白重抓。
  async function login() {
    let lastErr = '';
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt > 0) await sleep(3000);
      try {
        const r = await httpReq('GET', ISLOGIN);
        const j = toJson(r.body);
        if (!j || j.result !== 'ok' || !j.userid) {
          // 服务端明确判失效 = 真·登录态失效，不重试
          env.log(`[ERROR] islogin 非 ok：${String(r.body || '').slice(0, 200)}`);
          return 'cookie';
        }
        curUid = String(j.userid);
        env.log(`[INFO] user_id 已获取（${maskUid(curUid)}）`);
        return 'ok';
      } catch (e) {
        lastErr = errText(e); // 网络超时 / 连接失败 / 响应非 JSON → 值得重试
        env.log(`[WARN] islogin 网络错误（${attempt + 1}/2）：${lastErr}`);
      }
    }
    env.log(`[ERROR] islogin 重试后仍失败：${lastErr}`);
    return 'net';
  }

  /* ---------------- 任务一：每日签到（请求体加密） ---------------- */
  async function taskSignIn() {
    const tag = '每日签到';
    try {
      // 已签则跳过
      const di = await httpReq('GET', DAY_INFO);
      const info = ((toJson(di.body) || {}).data || {}).info || {};
      if (info.has_sign) {
        note(`✅ ${tag}:已签到`);
        return;
      }

      // 取全局公钥
      const ek = await httpReq('GET', ENC_KEY);
      const pubKeyB64 = (toJson(ek.body) || {}).data;
      if (!pubKeyB64) throw new Error(`公钥获取失败: ${String(ek.body || '').slice(0, 120)}`);

      // aesKey = 22 位随机 base36 + 10 位 unix 秒；extra = AES(明文)；token = RSA(aesKey)
      const aesKey = genAesKey();
      // user_id 必须为数字：服务端 Go 结构体是 int64，字符串会报 json: cannot unmarshal string；32 = iPhone
      const plain = JSON.stringify({ user_id: Number(curUid), platform: 32 });
      const extra = aesEncrypt(plain, aesKey, aesKey.substr(0, 16));
      const token = rsaEncryptB64(aesKey, pubKeyB64);

      const body = JSON.stringify({ encrypt: true, extra, pay_origin: 'ios_ucs_rwzx sign', channel: '' });
      const r = await httpReq('POST', SIGN_IN, { body, token });
      const j = toJson(r.body);
      if (j && j.result === 'ok') {
        const names = ((j.data || {}).rewards || []).map((x) => x.reward_name).filter(Boolean);
        note(`✅ ${tag}:成功${names.length ? ` ${names.join('/')}` : ''}`);
      } else {
        const st = classify(j && (j.ext_msg || j.msg), '已签到');
        note(`${st.e} ${tag}:${st.t}`);
        if (st.e !== '✅') debug(`${tag} 响应: ${String(r.body || '').slice(0, 300)}`);
      }
    } catch (e) {
      note(`❌ ${tag}:异常`);
      env.log(`[ERROR] ${tag}: ${errText(e)}`);
    }
  }

  /* ---------------- 任务二：福利中心打卡免费领会员（连续打卡） ---------------- */
  // page_info 返回活动页全部组件的实时状态，打卡序列 sign_series_id 就在 fragment 组件里
  async function fetchPageInfo() {
    // 必带 filter_params 的 position，否则服务端返回的组件不含本用户态（打卡序列读不到）
    const filter = encodeURIComponent(JSON.stringify({ cs_from: '', mk_key: '', position: FLZX_POSITION }));
    const pi = await httpReq('GET',
      `${PAGE_INFO}?activity_number=${FLZX.activity_number}&page_number=${FLZX.page_number}&filter_params=${filter}`);
    const pj = toJson(pi.body);
    if (!pj || pj.result !== 'ok' || Object.prototype.toString.call(pj.data) !== '[object Array]') {
      debug(`page_info 异常: ${String(pi.body || '').slice(0, 300)}`);
      return null;
    }
    return pj.data;
  }

  // 在 page_info 组件数组里按组件号 + 节点号定位某个组件
  function findComp(list, number, node) {
    const arr = list || [];
    for (let i = 0; i < arr.length; i += 1) {
      const c = arr[i];
      if (c && c.number === number && (!node || c.component_node_id === node)) return c;
    }
    return null;
  }

  // 关键：必须先取当前签到序列 sign_series_id 再签——服务端靠它累计连续天数。
  // 有序列就复用（is_new_sign_series=false），只有从无序列（第一次）时才置 true，
  // 否则等于每天「新建序列」→ 连续天数永远停在第 1 天。
  async function taskFragment() {
    const tag = '打卡领会员';
    const comp = COMP_FRAGMENT;
    try {
      const today = beijingDate();

      const list = await fetchPageInfo();
      const node = findComp(list, comp.component_number);
      // 安全闸：page_info 没拿到 fragment 组件（网络错/换期）→ 绝不盲签，否则会被当「新序列」从头开始
      if (!node) {
        note(`⚠️ ${tag}:未取到序列状态，跳过（避免误清零连续天数）`);
        debug(`${tag} page_info 未含 fragment 组件 ${comp.component_number}`);
        return;
      }
      const fc = node.fragment_collect || {};
      const seriesId = fc.sign_series_id || '';
      const records = fc.sign_records || [];
      debug(`${tag} 读到 series_id=${seriesId || '(空)'} records=${records.map((r) => `${r.sign_date}:${r.sign_status}`).join(',')}`);

      // 今天已签则跳过（sign_records 里今天 sign_status==signed）
      const todayRec = records.filter((r) => r && r.sign_date === today)[0];
      if (todayRec && todayRec.sign_status === 'signed') {
        note(`✅ ${tag}:已打卡`);
        return;
      }

      const signIn = (sid, isNew) => {
        const reqObj = {
          component_uniq_number: {
            activity_number: FLZX.activity_number,
            page_number: FLZX.page_number,
            component_number: comp.component_number,
            component_node_id: comp.component_node_id
          },
          component_type: comp.type,
          component_action: 'fragment_collect.sign_in',
          fragment_collect: { sign_date: today, series_id: sid, is_new_sign_series: isNew }
        };
        return httpReq('POST', COMPONENT, { body: JSON.stringify(reqObj) });
      };

      let isNew = !seriesId;
      let r = await signIn(seriesId, isNew);
      // 上一个序列周期已结束 → 服务端回「sign date <今天> not in series」，这时才新建序列
      if (!isNew && /not in se/i.test(String(r.body || ''))) {
        debug(`${tag} 旧序列已结束，新建序列: ${String(r.body).slice(0, 200)}`);
        isNew = true;
        r = await signIn('', true);
      }

      const j = toJson(r.body);
      if (!j) {
        note(`❌ ${tag}:无响应`);
        debug(`${tag} 响应: ${String(r.body || '').slice(0, 300)}`);
        return;
      }
      if (j.result !== 'ok') {
        const st = classify(j.msg || j.ext_msg, '已打卡');
        note(`${st.e} ${tag}:${st.t}`);
        if (st.e !== '✅') debug(`${tag} 响应: ${String(r.body || '').slice(0, 300)}`);
        return;
      }
      const inner = (j.data || {}).fragment_collect || {};
      if (inner.success === true) {
        note(`✅ ${tag}:成功${isNew ? '(新序列)' : ''}`);
      } else {
        const st = classify(inner.reason || j.msg, '已打卡');
        note(`${st.e} ${tag}:${st.t}`);
        if (st.e !== '✅') debug(`${tag} 响应: ${String(r.body || '').slice(0, 300)}`);
      }
    } catch (e) {
      note(`❌ ${tag}:异常`);
      env.log(`[ERROR] ${tag}: ${errText(e)}`);
    }
  }

  /* ---------------- 结论与汇总通知 ---------------- */
  function report(subtitle, body) {
    env.log(`===== ${CONFIG.name} 签到结束（${subtitle.replace(/^\S+\s*/, '')} | ${hhmm()}） =====`);
    env.notify(`${CONFIG.name} 签到`, subtitle, body === undefined ? results.join('\n') : body);
    return env.done(false);
  }

  /* ---------------- 主流程 ---------------- */
  async function main() {
    env.log(`===== ${CONFIG.name} 签到开始（${hhmm()}） =====`);
    env.log(`默认执行时间（cron）：${CONFIG.cron}；实际调度以 qx.conf 的 [task_local] 行首为准`);
    env.log(`[INFO] 任务开关：每日签到=${CONFIG.taskSignIn} 打卡领会员=${CONFIG.taskFragment}`);

    // 清除 Cookie：把 $prefs 的 wps_clear 置为 true 再运行一次（对应源脚本的 wps_clear 开关）
    if (String(env.read('wps_clear')).toLowerCase() === 'true') {
      env.write(PREF.sid, '');
      env.write(PREF.accounts, '');
      env.write('wps_clear', 'false');
      return report('✅ Cookie 已清除', '请重新抓取：打开 WPS APP 进任意活动页停留 1 秒');
    }

    curSid = resolveSid();
    if (!curSid) {
      env.log('[ERROR] 未找到 wps_sid');
      saveStatus('none', '未抓取 Cookie');
      return report('🚫 缺少 Cookie', '请先开启本脚本的抓取（[rewrite_local] + [mitm]），打开 WPS APP 进任意活动页停留 1 秒');
    }
    env.log(`[INFO] wps_sid：${maskSid(curSid)}`);

    const state = await login();
    if (state === 'cookie') {
      saveStatus('cookie', 'wps_sid 已过期');
      return report('🚫 登录态失效', 'wps_sid 已过期，请重新抓取（打开 WPS 进活动页）');
    }
    if (state === 'net') {
      saveStatus('fail', '网络异常，未能校验登录态');
      return report('⚠️ 网络异常', 'islogin 请求超时（非 Cookie 失效），稍后会自动重试或手动运行一次');
    }

    if (CONFIG.taskSignIn) await taskSignIn();
    if (CONFIG.taskFragment) await taskFragment();

    if (!results.length) note('ℹ️ 所有任务均已关闭（CONFIG 开关）');
    const bad = results.filter((r) => /^(⚠️|❌)/.test(r));
    const allDone = results.length > 0 && bad.length === 0 && results.every((r) => /已签到|已打卡/.test(r));

    saveStatus('ok', results.join(' · ') || '任务已完成');
    if (bad.length) return report(`⚠️ ${bad.length} 项没完成`);
    if (allDone) return report('ℹ️ 今日已签到');
    return report('✅ 全部完成');
  }

  /* ---------------- 入口 ---------------- */
  const isRewrite = typeof $request !== 'undefined' && $request && $request.headers;
  if (isRewrite) {
    capture().catch((e) => {
      env.log(`[ERROR] Cookie 抓取失败：${errText(e)}`);
      env.done(true);
    });
  } else {
    main().catch((e) => {
      note(`❌ 运行异常：${errText(e)}`);
      saveStatus('fail', errText(e));
      report('❌ 运行异常');
    });
  }

  /* ===================================================
   * 以下为纯 JS 加密工具（接口要求现算，不依赖任何平台 crypto / BigInt）
   * =================================================== */

  // aesKey: 22 位随机 base36 + 10 位 unix 秒（共 32 字符 → AES-256）
  function genAesKey() {
    const cs = '0123456789abcdefghijklmnopqrstuvwxyz';
    let s = '';
    for (let i = 0; i < 22; i += 1) s += cs[Math.floor(Math.random() * 36)];
    return s + Math.floor(Date.now() / 1000);
  }

  /* ---------------- UTF-8 / Base64 ---------------- */
  function utf8Bytes(str) {
    const out = [];
    const s = String(str);
    for (let i = 0; i < s.length; i += 1) {
      const c = s.charCodeAt(i);
      if (c < 0x80) {
        out.push(c);
      } else if (c < 0x800) {
        out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
      } else if (c >= 0xd800 && c <= 0xdbff) {
        const c2 = s.charCodeAt(i + 1);
        i += 1;
        const cp = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00);
        out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
      } else {
        out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
      }
    }
    return out;
  }

  function bytesUtf8(b) {
    let s = '';
    let i = 0;
    while (i < b.length) {
      const c = b[i];
      i += 1;
      if (c < 0x80) {
        s += String.fromCharCode(c);
      } else if (c < 0xe0) {
        s += String.fromCharCode(((c & 31) << 6) | (b[i] & 63));
        i += 1;
      } else if (c < 0xf0) {
        s += String.fromCharCode(((c & 15) << 12) | ((b[i] & 63) << 6) | (b[i + 1] & 63));
        i += 2;
      } else {
        const cp = ((c & 7) << 18) | ((b[i] & 63) << 12) | ((b[i + 1] & 63) << 6) | (b[i + 2] & 63);
        i += 3;
        const v = cp - 0x10000;
        s += String.fromCharCode(0xd800 + (v >> 10), 0xdc00 + (v & 1023));
      }
    }
    return s;
  }

  const _B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

  function b64enc(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 3) {
      const b0 = bytes[i];
      const b1 = bytes[i + 1];
      const b2 = bytes[i + 2];
      s += _B64[b0 >> 2] + _B64[((b0 & 3) << 4) | (b1 >> 4)];
      s += i + 1 < bytes.length ? _B64[((b1 & 15) << 2) | (b2 >> 6)] : '=';
      s += i + 2 < bytes.length ? _B64[b2 & 63] : '=';
    }
    return s;
  }

  function b64dec(str) {
    const out = [];
    let buf = 0;
    let bits = 0;
    const s = String(str);
    for (let i = 0; i < s.length; i += 1) {
      const c = s.charAt(i);
      if (c === '=') break;
      const v = _B64.indexOf(c);
      if (v < 0) continue;
      buf = (buf << 6) | v;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        out.push((buf >> bits) & 0xff);
      }
    }
    return out;
  }

  /* ---------------- 大数（RSA 用，大端字节数组，不用 BigInt） ---------------- */
  const bnTrim = (a) => {
    let i = 0;
    while (i < a.length - 1 && a[i] === 0) i += 1;
    return i ? a.slice(i) : a;
  };

  const bnCmp = (a, b) => {
    const x = bnTrim(a);
    const y = bnTrim(b);
    if (x.length !== y.length) return x.length < y.length ? -1 : 1;
    for (let i = 0; i < x.length; i += 1) {
      if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
    }
    return 0;
  };

  // 要求 a >= b
  const bnSub = (a, b) => {
    const x = bnTrim(a);
    const y = bnTrim(b);
    const out = new Array(x.length);
    let borrow = 0;
    for (let i = 0; i < x.length; i += 1) {
      const xi = x.length - 1 - i;
      const yi = y.length - 1 - i;
      let d = x[xi] - borrow - (yi >= 0 ? y[yi] : 0);
      if (d < 0) { d += 256; borrow = 1; } else borrow = 0;
      out[xi] = d;
    }
    return bnTrim(out);
  };

  const bnAdd = (a, b) => {
    const x = bnTrim(a);
    const y = bnTrim(b);
    const len = Math.max(x.length, y.length) + 1;
    const out = new Array(len);
    let carry = 0;
    for (let i = 0; i < len; i += 1) {
      const xi = x.length - 1 - i;
      const yi = y.length - 1 - i;
      const s = (xi >= 0 ? x[xi] : 0) + (yi >= 0 ? y[yi] : 0) + carry;
      out[len - 1 - i] = s & 0xff;
      carry = s >> 8;
    }
    return bnTrim(out);
  };

  // a、b 均 < n 时：(a + b) mod n
  const bnAddMod = (a, b, n) => {
    const s = bnAdd(a, b);
    return bnCmp(s, n) >= 0 ? bnSub(s, n) : s;
  };

  // 二进制双倍加求模乘：r = a * b mod n（a、b < n）
  const bnModMul = (a, b, n) => {
    const x = bnTrim(a);
    const y = bnTrim(b);
    let r = [0];
    const bits = y.length * 8;
    for (let i = bits - 1; i >= 0; i -= 1) {
      r = bnAddMod(r, r, n);
      if ((y[y.length - 1 - (i >> 3)] >> (i & 7)) & 1) r = bnAddMod(r, x, n);
    }
    return r;
  };

  const bnModPow = (base, exp, n) => {
    const b = bnTrim(base);
    const e = bnTrim(exp);
    let r = [1];
    const bits = e.length * 8;
    for (let i = bits - 1; i >= 0; i -= 1) {
      r = bnModMul(r, r, n);
      if ((e[e.length - 1 - (i >> 3)] >> (i & 7)) & 1) r = bnModMul(r, b, n);
    }
    return r;
  };

  // RSA 公钥加密：pemB64 = encrypt/key 返回的 data（base64 的 PKCS#1 PEM）
  // → 从 DER 里解出 n、e → PKCS#1 v1.5(type 2) 填充 → base64 密文
  function rsaEncryptB64(msg, pemB64) {
    const pem = bytesUtf8(b64dec(pemB64));
    const der = b64dec(pem.replace(/-----[^-]+-----/g, '').replace(/\s/g, ''));
    let p = 0;
    p += 1; // SEQUENCE tag
    const sl = der[p];
    p += 1;
    if (sl & 0x80) p += sl & 0x7f; // 跳过长度字节

    const readInt = () => {
      p += 1; // INTEGER tag
      let l = der[p];
      p += 1;
      if (l & 0x80) {
        const nb = l & 0x7f;
        l = 0;
        for (let i = 0; i < nb; i += 1) {
          l = (l << 8) | der[p];
          p += 1;
        }
      }
      const v = der.slice(p, p + l);
      p += l;
      return bnTrim(v);
    };

    const n = readInt();
    const e = readInt();
    const k = n.length; // 模数字节数（RSA-512 = 64）

    const m = utf8Bytes(msg);
    const psLen = k - 3 - m.length;
    if (psLen < 8) throw new Error('RSA 明文过长');
    const block = [0x00, 0x02];
    for (let i = 0; i < psLen; i += 1) block.push(1 + Math.floor(Math.random() * 255)); // 非零随机填充
    block.push(0x00);
    for (let i = 0; i < m.length; i += 1) block.push(m[i]);

    let c = bnModPow(block, e, n);
    if (c.length < k) {
      const head = new Array(k - c.length);
      for (let i = 0; i < head.length; i += 1) head[i] = 0;
      c = head.concat(c);
    }
    return b64enc(c);
  }

  /* ---------------- AES-256-CBC + Pkcs7（key/iv 为 UTF8 字符串，输出 base64） ---------------- */
  const _SB = [];
  (() => {
    const p = [];
    const l = [];
    let x = 1;
    for (let i = 0; i < 256; i += 1) {
      p[i] = x;
      x ^= (x << 1) ^ (x & 0x80 ? 0x11b : 0);
      p[i] &= 0xff;
    }
    for (let i = 0; i < 255; i += 1) l[p[i]] = i;
    let si = 0;
    for (let i = 0; i < 256; i += 1) {
      let xx = si ? p[255 - l[si]] : 0;
      let t = xx;
      for (let r = 0; r < 4; r += 1) {
        t = ((t << 1) | (t >>> 7)) & 0xff;
        xx ^= t;
      }
      xx = (xx ^ 0x63) & 0xff;
      _SB[si] = xx;
      si = si ? p[(l[si] + 1) % 255] : 1;
    }
  })();

  const _RCON = [1, 2, 4, 8, 16, 32, 64, 128, 27, 54];

  const _xt = (a) => ((a << 1) ^ (a & 0x80 ? 0x11b : 0)) & 0xff;

  function _mul(a, b) {
    let r = 0;
    let bb = b;
    let aa = a;
    while (bb) {
      if (bb & 1) r ^= aa;
      aa = _xt(aa);
      bb >>= 1;
    }
    return r;
  }

  function _keyExp(key) {
    const Nk = key.length / 4;
    const Nr = Nk + 6;
    const w = [];
    for (let i = 0; i < Nk; i += 1) w[i] = [key[4 * i], key[4 * i + 1], key[4 * i + 2], key[4 * i + 3]];
    for (let i = Nk; i < 4 * (Nr + 1); i += 1) {
      let t = w[i - 1].slice();
      if (i % Nk === 0) {
        t.push(t.shift());
        t = t.map((b) => _SB[b]);
        t[0] ^= _RCON[i / Nk - 1];
      } else if (Nk > 6 && i % Nk === 4) {
        t = t.map((b) => _SB[b]);
      }
      w[i] = w[i - Nk].map((b, j) => b ^ t[j]);
    }
    return { w, Nr };
  }

  function _enc(inp, ks) {
    const s = [[], [], [], []];
    for (let i = 0; i < 16; i += 1) s[i % 4][i >> 2] = inp[i];
    const ar = (k) => {
      for (let c = 0; c < 4; c += 1) for (let r = 0; r < 4; r += 1) s[r][c] ^= k[c][r];
    };
    ar(ks.w.slice(0, 4));
    for (let rd = 1; rd < ks.Nr; rd += 1) {
      for (let r = 0; r < 4; r += 1) for (let c = 0; c < 4; c += 1) s[r][c] = _SB[s[r][c]];
      for (let r = 1; r < 4; r += 1) {
        const row = s[r].slice();
        for (let c = 0; c < 4; c += 1) s[r][c] = row[(c + r) % 4];
      }
      for (let c = 0; c < 4; c += 1) {
        const a = [s[0][c], s[1][c], s[2][c], s[3][c]];
        s[0][c] = _mul(a[0], 2) ^ _mul(a[1], 3) ^ a[2] ^ a[3];
        s[1][c] = a[0] ^ _mul(a[1], 2) ^ _mul(a[2], 3) ^ a[3];
        s[2][c] = a[0] ^ a[1] ^ _mul(a[2], 2) ^ _mul(a[3], 3);
        s[3][c] = _mul(a[0], 3) ^ a[1] ^ a[2] ^ _mul(a[3], 2);
      }
      ar(ks.w.slice(4 * rd, 4 * rd + 4));
    }
    for (let r = 0; r < 4; r += 1) for (let c = 0; c < 4; c += 1) s[r][c] = _SB[s[r][c]];
    for (let r = 1; r < 4; r += 1) {
      const row = s[r].slice();
      for (let c = 0; c < 4; c += 1) s[r][c] = row[(c + r) % 4];
    }
    ar(ks.w.slice(4 * ks.Nr, 4 * ks.Nr + 4));
    const out = [];
    for (let i = 0; i < 16; i += 1) out[i] = s[i % 4][i >> 2];
    return out;
  }

  function aesEncrypt(plain, keyStr, ivStr) {
    const ks = _keyExp(utf8Bytes(keyStr));
    const data = utf8Bytes(plain);
    const pad = 16 - (data.length % 16);
    for (let i = 0; i < pad; i += 1) data.push(pad);
    let prev = utf8Bytes(ivStr);
    const out = [];
    for (let i = 0; i < data.length; i += 16) {
      const blk = data.slice(i, i + 16).map((b, j) => b ^ prev[j]);
      prev = _enc(blk, ks);
      for (let k = 0; k < prev.length; k += 1) out.push(prev[k]);
    }
    return b64enc(out);
  }
})();
