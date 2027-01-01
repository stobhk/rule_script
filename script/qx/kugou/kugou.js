/*
 * 酷狗概念版 听歌任务签到（Quantumult X 版）
 * 由 script/surge/kugou/kugouCron.js + kugouCapture.js 包装的
 *   https://raw.githubusercontent.com/BOBOLAOSHIV587/Rules/main/Task/KuGou_CV/JS/JS-1/KuGou_CV.js 转换而来，
 * 接口地址 / 请求方法 / 签名算法 / 返回判断沿用原脚本，仅替换运行环境接口：
 *   $persistentStore -> $prefs     $notification.post -> $notify     $httpClient -> $task.fetch
 *
 * 一个文件同时承担两件事：
 *   1. 抓参数：被 [rewrite_local] 的 script-request-header 调用（存在 $request 时自动进入抓取模式）
 *   2. 定时签到：被 [task_local] 的 cron 调用（无 $request 时进入签到模式）
 *
 * 部署（把下面的路径换成你自己的脚本地址）：
 *   [rewrite_local]
 *   ^https:\/\/gateway\.kugou\.com\/youth\/v1\/activity\/get_listen_song_task\? url script-request-header https://raw.githubusercontent.com/stobhk/rule_script/main/script/qx/kugou/kugou.js
 *   [task_local]
 *   5 0 * * * https://raw.githubusercontent.com/stobhk/rule_script/main/script/qx/kugou/kugou.js, tag=酷狗概念版签到, enabled=true
 *   [mitm]
 *   hostname = gateway.kugou.com
 *
 * 与原脚本一致的关键点：
 *   - 持久化键名沿用原脚本：kugou_h5_accounts（按 userid 去重的多账号数组，含 query 与 headers）
 *   - 抓参接口：GET https://gateway.kugou.com/youth/v1/activity/get_listen_song_task?<原始 query>
 *     必需字段 appid / clientver / mid / uuid / dfid / token / userid，缺一不保存
 *   - 签到接口：POST https://gateway.kugou.com/youth/v1/recharge/receive_vip_listen_song?<query + clienttime + signature>
 *   - 签名：signature = MD5(secret + 按 key 字典序拼接的 k=v + secret)，
 *     secret 默认 H5_SECRET，query 里带 appkey 时用 appkey 作密钥并删除 srcappid
 *   - 返回判断：status=1 且 error_code=0 => 签到成功；status=0 且 error_code=131001 => 今日已签到；
 *     error_code=20006 => 签名错误；其余按 error_msg 判定失败
 *
 * 精简说明：
 *   1. 原脚本从远程 Utils.js 拉取 CryptoJS 并在运行时 eval 出 MD5，QX 下改为文件内置 MD5 实现（结果等价）。
 *   2. 原脚本的 BoxJs / 多平台环境探测（Loon / Surge / Stash / Node）已去掉，只保留 QX。
 *   3. 保留核心「抓参数 -> 领取听歌任务（签到）」流程，其余活动任务未移植。
 */
(() => {
  'use strict';

  /* ==================== 可修改参数 ==================== */
  const CONFIG = {
    name: '酷狗概念版',
    // 默认执行时间：5 0 * * *（每天 00:05）。
    // 注意：QX 的调度时间写在 qx.conf 的 [task_local] 行首，改这里不会改变调度，仅作为记录与文档。
    cron: '5 0 * * *',
    notify: true,          // 是否发通知（false 只写日志）
    retryDelay: 1500,      // 多账号之间的间隔（毫秒）
    timeout: 20            // 单次请求超时（秒）
  };

  const PREF = {
    accounts: 'kugou_h5_accounts'   // 沿用原脚本键名
  };

  const BASE = 'https://gateway.kugou.com';
  const SIGN_PATH = '/youth/v1/recharge/receive_vip_listen_song';   // 领取听歌任务（签到）
  const CAPTURE_RE = /gateway\.kugou\.com\/youth\/v1\/activity\/get_listen_song_task\?/i;
  const H5_SECRET = 'NVPh5oo715z5DIWAeQlhMDsWXXQV4hwt';             // 原脚本内置的 H5 密钥
  const MUST_FIELDS = ['appid', 'clientver', 'mid', 'uuid', 'dfid', 'token', 'userid'];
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

  const toJson = (text) => {
    try { return JSON.parse(String(text)); } catch (e) { return null; }
  };

  // 凭据只打前 12 位，避免日志泄露完整 token / Cookie
  const mask = (v) => {
    const s = String(v === undefined || v === null ? '' : v);
    if (!s) return '（空）';
    if (s.length <= 16) return `（共 ${s.length} 字符）`;
    return `${s.slice(0, 12)}…（共 ${s.length} 字符）`;
  };

  const dec = (v) => {
    try { return decodeURIComponent(String(v).replace(/\+/g, ' ')); } catch (e) { return String(v); }
  };

  // 按原顺序解析 query，保持拼回去时的字段顺序
  const parseQuery = (url) => {
    const q = String(url || '').indexOf('?');
    if (q < 0) return [];
    const text = String(url).slice(q + 1).split('#')[0];
    const list = [];
    text.split('&').forEach((piece) => {
      if (!piece) return;
      const i = piece.indexOf('=');
      if (i < 0) return;
      const k = dec(piece.slice(0, i));
      if (!k) return;
      list.push([k, dec(piece.slice(i + 1))]);
    });
    return list;
  };

  const pairsToObject = (pairs) => {
    const o = {};
    pairs.forEach((p) => { o[p[0]] = p[1]; });
    return o;
  };

  const objectToPairs = (obj) => Object.keys(obj).map((k) => [k, obj[k]]);

  const buildQS = (pairs) => pairs.map((p) => `${p[0]}=${encodeURIComponent(p[1])}`).join('&');

  const getValue = (pairs, key) => {
    for (let i = 0; i < pairs.length; i += 1) {
      if (pairs[i][0] === key) return pairs[i][1];
    }
    return '';
  };

  // 与原脚本一致：丢掉伪头与大写小写重复的连接类头
  const sanitizeHeaders = (headers) => {
    const drop = { ':method': 1, ':authority': 1, ':path': 1, ':scheme': 1, 'content-length': 1, connection: 1 };
    const out = {};
    Object.keys(headers || {}).forEach((k) => {
      if (drop[String(k).toLowerCase()]) return;
      out[k] = headers[k];
    });
    return out;
  };

  /* ---------------- MD5（内置，等价原脚本 CryptoJS.MD5） ---------------- */
  const utf8Bytes = (str) => {
    const bytes = [];
    for (let i = 0; i < str.length; i += 1) {
      let c = str.charCodeAt(i);
      if (c < 0x80) {
        bytes.push(c);
      } else if (c < 0x800) {
        bytes.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
      } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
        const next = str.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          c = 0x10000 + ((c - 0xd800) << 10) + (next - 0xdc00);
          i += 1;
          bytes.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 0x3f), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
        } else {
          bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
        }
      } else {
        bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
      }
    }
    return bytes;
  };

  const rotl = (x, n) => ((x << n) | (x >>> (32 - n))) | 0;

  const md5 = (input) => {
    const bytes = utf8Bytes(String(input));
    const bitLen = bytes.length * 8;
    bytes.push(0x80);
    while (bytes.length % 64 !== 56) bytes.push(0);
    bytes.push(bitLen & 0xff, (bitLen >>> 8) & 0xff, (bitLen >>> 16) & 0xff, (bitLen >>> 24) & 0xff, 0, 0, 0, 0);

    const S = [7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
      5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
      4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
      6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21];
    const K = [];
    for (let i = 0; i < 64; i += 1) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) | 0;

    let h0 = 0x67452301;
    let h1 = 0xefcdab89;
    let h2 = 0x98badcfe;
    let h3 = 0x10325476;

    for (let off = 0; off < bytes.length; off += 64) {
      const M = [];
      for (let i = 0; i < 16; i += 1) {
        M[i] = bytes[off + i * 4] | (bytes[off + i * 4 + 1] << 8)
          | (bytes[off + i * 4 + 2] << 16) | (bytes[off + i * 4 + 3] << 24);
      }

      let a = h0;
      let b = h1;
      let c = h2;
      let d = h3;

      for (let i = 0; i < 64; i += 1) {
        let f;
        let g;
        if (i < 16) {
          f = (b & c) | (~b & d);
          g = i;
        } else if (i < 32) {
          f = (d & b) | (~d & c);
          g = (5 * i + 1) % 16;
        } else if (i < 48) {
          f = b ^ c ^ d;
          g = (3 * i + 5) % 16;
        } else {
          f = c ^ (b | ~d);
          g = (7 * i) % 16;
        }
        const sum = (((a + f) | 0) + K[i] + M[g]) | 0;
        const t = d;
        d = c;
        c = b;
        b = (b + rotl(sum, S[i])) | 0;
        a = t;
      }

      h0 = (h0 + a) | 0;
      h1 = (h1 + b) | 0;
      h2 = (h2 + c) | 0;
      h3 = (h3 + d) | 0;
    }

    const hex = (n) => {
      let out = '';
      for (let i = 0; i < 4; i += 1) {
        const b = (n >>> (i * 8)) & 0xff;
        out += (b < 16 ? '0' : '') + b.toString(16);
      }
      return out;
    };
    return hex(h0) + hex(h1) + hex(h2) + hex(h3);
  };

  /* ---------------- 签名：MD5(secret + 排序后的 k=v + secret) ---------------- */
  const calcSignature = (queryPairs) => {
    const obj = pairsToObject(queryPairs);
    if (!Object.prototype.hasOwnProperty.call(obj, 'source_id')) obj.source_id = '';
    delete obj.signature;
    const useAppKey = !!obj.appkey;
    const secret = useAppKey ? String(obj.appkey) : H5_SECRET;
    if (useAppKey) delete obj.srcappid;
    const keys = Object.keys(obj).sort();
    const joined = keys.map((k) => `${k}=${obj[k] === undefined || obj[k] === null ? '' : String(obj[k])}`).join('');
    return md5(secret + joined + secret);
  };

  /* ---------------- 抓参数（rewrite：script-request-header） ---------------- */
  function capture() {
    const url = String($request.url || '');
    if (!CAPTURE_RE.test(url)) {
      env.log('非听歌任务接口，跳过');
      return env.done({});
    }

    const pairs = parseQuery(url);
    if (!getValue(pairs, 'userid') && getValue(pairs, 'kugouid')) {
      pairs.push(['userid', getValue(pairs, 'kugouid')]);
    }

    const lacking = MUST_FIELDS.filter((k) => !getValue(pairs, k));
    if (lacking.length) {
      env.log(`参数缺少 ${lacking.join('/')}，忽略本次抓取`);
      env.notify(`${CONFIG.name} 参数`, '⚠️ 抓参失败', `缺字段：${lacking.join(' / ')}`);
      return env.done({});
    }

    const userid = getValue(pairs, 'userid');
    const record = {
      userid,
      query: pairs,
      headers: sanitizeHeaders(($request.headers || {}))
    };

    let list = [];
    const cached = env.read(PREF.accounts);
    if (cached) {
      const parsed = toJson(cached);
      if (Object.prototype.toString.call(parsed) === '[object Array]') list = parsed;
    }

    let replaced = false;
    for (let i = 0; i < list.length; i += 1) {
      if (String(list[i] && list[i].userid) === String(userid)) {
        list[i] = record;
        replaced = true;
        break;
      }
    }
    if (!replaced) list.push(record);
    env.write(PREF.accounts, JSON.stringify(list));

    env.log(`已保存账号 ${userid}，token ${mask(getValue(pairs, 'token'))}，共 ${list.length} 个账号`);
    env.notify(`${CONFIG.name} 参数`, '✅ 参数已保存', `用户 ${userid}\n共 ${list.length} 个账号，之后每天 ${CONFIG.cron} 自动签到`);
    return env.done({});
  }

  /* ---------------- 签到 ---------------- */
  async function signOne(record) {
    const pairs = Object.prototype.toString.call(record.query) === '[object Array]'
      ? record.query.map((p) => [p[0], p[1]])
      : objectToPairs(record.query || {});

    // 与原脚本一致：重新生成 clienttime，保证 source_id 存在，再算签名
    const obj = pairsToObject(pairs);
    obj.clienttime = String(Date.now());
    if (!Object.prototype.hasOwnProperty.call(obj, 'source_id')) obj.source_id = '';
    const workPairs = objectToPairs(obj);

    const signature = calcSignature(workPairs);
    workPairs.push(['signature', signature]);

    const url = `${BASE}${SIGN_PATH}?${buildQS(workPairs)}`;
    const headers = sanitizeHeaders(record.headers || {});
    env.log(`提交签到：用户 ${record.userid}，signature ${mask(signature)}`);
    const resp = await env.fetch({ url, method: 'POST', headers, timeout: CONFIG.timeout });
    const json = toJson(resp.body);
    const code = json ? Number(json.error_code) : NaN;
    const status = json ? Number(json.status) : NaN;

    if (json && status === 1 && code === 0) {
      return { ok: true, repeat: false, msg: '签到成功' };
    }
    if (json && status === 0 && code === 131001) {
      return { ok: true, repeat: true, msg: '今日已签到' };
    }
    if (json && code === 20006) {
      return { ok: false, repeat: false, msg: '签名错误(err signature)' };
    }
    const detail = json
      ? String(json.error_msg || json.message || `error_code=${json.error_code} status=${json.status}`)
      : `HTTP ${resp.statusCode} ${String(resp.body || '').slice(0, 120)}`;
    return { ok: false, repeat: false, msg: detail };
  }

  async function checkin() {
    env.log(`===== ${CONFIG.name} 签到开始 =====`);
    env.log(`默认执行时间（cron）：${CONFIG.cron}`);

    const cached = env.read(PREF.accounts);
    let list = [];
    if (cached) {
      const parsed = toJson(cached);
      if (Object.prototype.toString.call(parsed) === '[object Array]') list = parsed;
    }
    if (!list.length) {
      env.log('本地没有账号参数');
      env.notify(`${CONFIG.name} 签到`, '❌ 未找到账号', '请先打开酷狗概念版活动页触发一次抓取');
      return env.done();
    }
    env.log(`本地账号数：${list.length}`);

    const lines = [];
    let ok = 0;
    let repeat = 0;
    let fail = 0;

    for (let i = 0; i < list.length; i += 1) {
      const record = list[i] || {};
      try {
        const r = await signOne(record);
        if (r.ok && r.repeat) {
          repeat += 1;
          env.log(`账号 ${record.userid}：${r.msg}`);
          lines.push(`ℹ️ ${record.userid}: ${r.msg}`);
        } else if (r.ok) {
          ok += 1;
          env.log(`账号 ${record.userid}：${r.msg}`);
          lines.push(`✅ ${record.userid}: ${r.msg}`);
        } else {
          fail += 1;
          env.log(`账号 ${record.userid}：${r.msg}`);
          lines.push(`❌ ${record.userid}: ${r.msg}`);
        }
      } catch (e) {
        fail += 1;
        const msg = String(e && e.message ? e.message : e);
        env.log(`账号 ${record.userid} 请求异常：${msg}`);
        lines.push(`❌ ${record.userid}: ${msg}`);
      }
      if (i < list.length - 1) await sleep(CONFIG.retryDelay);
    }

    let subtitle;
    if (fail === 0 && ok === 0) subtitle = `ℹ️ 重复签到 ${repeat}`;
    else if (fail === 0) subtitle = `✅ 签到成功 ${ok}${repeat ? `，重复 ${repeat}` : ''}`;
    else subtitle = `❌ 失败 ${fail}（成功 ${ok}，重复 ${repeat}）`;

    env.log(`===== ${CONFIG.name} 签到结束：成功 ${ok}，重复 ${repeat}，失败 ${fail} =====`);
    env.notify(`${CONFIG.name} 签到`, subtitle, lines.join('\n'));
    return env.done();
  }

  /* ---------------- 入口 ---------------- */
  const isRewrite = typeof $request !== 'undefined' && $request && $request.url;
  if (isRewrite) {
    capture();
  } else {
    checkin();
  }
})();
