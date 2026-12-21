/*
 * 中国联通手机营业厅 · 签到 / 抽奖（Surge / Stash 通用）
 *
 * 移植自 https://github.com/xbwlgzs1/unicom-daily-tasks （core/legacy.py, UserService）
 * 只抽取与该功能相关的最小链路，其余 11 个业务模块未纳入：
 *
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
 *
 * 说明：
 *   · wocare 接口的 body 是 base64(JSON) + MD5 签名，签名算法照抄源码
 *     sign = md5( 按 key 排序的 "k=v" 拼接 + "&sign=f4cd4ffeb5554586acf65ba7110534f5" )
 *   · 脚本不内置任何账号信息；登录态由抓包脚本写入 $persistentStore（键 unicom_accounts）
 *   · 兼容 Surge / Stash：只使用 $httpClient / $persistentStore / $notification / $done
 */
(function () {
  "use strict";

  /* ================= 常量（与上游一致） ================= */
  var UA_APP = "Dalvik/2.1.0 (Linux; U; Android 12; Mi 10 Pro MIUI/21.11.3);unicom{version:android@11.0802}";
  var APP_VERSION = "android@11.0802";
  var STORE_KEY = "unicom_accounts";
  var PREFIX = "[联通] ";
  var WOCARE_CHANNEL = "wocareMBHServiceLife1";
  var WOCARE_APIKEY = "beea1c7edf7c4989b2d3621c4255132f";
  var WOCARE_ENCKEY = "f4cd4ffeb5554586acf65ba7110534f5";
  var WOCARE_ACTIVITIES = [
    { name: "星座配对", id: 2 },
    { name: "大转盘", id: 3 },
    { name: "盲盒抽奖", id: 4 }
  ];
  var MAX_DRAW = 5; // 单个活动一次最多抽几次，防止次数统计异常时死循环

  /* ================= 基础工具 ================= */
  function log(msg) {
    try { console.log(PREFIX + String(msg)); } catch (e) {}
  }

  function notify(title, sub, body) {
    try { $notification.post(String(title), sub ? String(sub) : "", body ? String(body) : ""); }
    catch (e) { log("通知失败：" + e); }
  }

  function parseArgs(raw) {
    var out = {};
    if (!raw) return out;
    if (typeof raw === "object") {
      for (var k0 in raw) out[String(k0).toUpperCase()] = raw[k0];
      return out;
    }
    String(raw).split("&").forEach(function (kv) {
      var i = kv.indexOf("=");
      if (i < 0) return;
      out[kv.slice(0, i).trim().toUpperCase()] = kv.slice(i + 1).trim();
    });
    return out;
  }

  function readStore() {
    try {
      var raw = $persistentStore.read(STORE_KEY);
      if (!raw) return [];
      var arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr : [];
    } catch (e) { return []; }
  }

  function writeStore(list) {
    try { $persistentStore.write(JSON.stringify(list || []), STORE_KEY); return true; }
    catch (e) { log("写存储失败：" + e); return false; }
  }

  function rand(n, chars) {
    chars = chars || "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    var s = "";
    for (var i = 0; i < n; i++) s += chars.charAt(Math.floor(Math.random() * chars.length));
    return s;
  }

  function uuid32() {
    return rand(32, "0123456789abcdef");
  }

  function ts14() {
    var d = new Date();
    function p(x, n) { var s = String(x); while (s.length < (n || 2)) s = "0" + s; return s; }
    return String(d.getFullYear()) + p(d.getMonth() + 1) + p(d.getDate()) + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  }

  function nowMs() { return String(Date.now()); }

  /* ---------- URL / 查询串 ---------- */
  function qs(obj) {
    var out = [];
    for (var k in obj) {
      if (!Object.prototype.hasOwnProperty.call(obj, k)) continue;
      if (obj[k] === undefined || obj[k] === null) continue;
      out.push(encodeURIComponent(k) + "=" + encodeURIComponent(String(obj[k])));
    }
    return out.join("&");
  }

  function formBody(obj) { return qs(obj); }

  /* ---------- base64（自带实现，避免宿主差异） ---------- */
  var B64CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  function utf8Bytes(str) {
    var out = [];
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i);
      if (c < 0x80) out.push(c);
      else if (c < 0x800) { out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f)); }
      else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
        var c2 = str.charCodeAt(++i);
        var cp = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00);
        out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
      } else { out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f)); }
    }
    return out;
  }

  function b64encode(str) {
    var bytes = utf8Bytes(String(str));
    var out = "";
    for (var i = 0; i < bytes.length; i += 3) {
      var b1 = bytes[i], b2 = bytes[i + 1], b3 = bytes[i + 2];
      out += B64CHARS.charAt(b1 >> 2);
      out += B64CHARS.charAt(((b1 & 3) << 4) | ((b2 === undefined ? 0 : b2) >> 4));
      out += (b2 === undefined) ? "=" : B64CHARS.charAt(((b2 & 15) << 2) | ((b3 === undefined ? 0 : b3) >> 6));
      out += (b3 === undefined) ? "=" : B64CHARS.charAt(b3 & 63);
    }
    return out;
  }

  function b64decode(str) {
    var s = String(str || "").replace(/\s/g, "").replace(/-/g, "+").replace(/_/g, "/");
    while (s.length % 4) s += "=";
    var bytes = [];
    for (var i = 0; i < s.length; i += 4) {
      var c1 = B64CHARS.indexOf(s.charAt(i));
      var c2 = B64CHARS.indexOf(s.charAt(i + 1));
      var c3 = B64CHARS.indexOf(s.charAt(i + 2));
      var c4 = B64CHARS.indexOf(s.charAt(i + 3));
      if (c1 < 0 || c2 < 0) break;
      bytes.push((c1 << 2) | (c2 >> 4));
      if (c3 >= 0) bytes.push(((c2 & 15) << 4) | (c3 >> 2));
      if (c4 >= 0) bytes.push(((c3 & 3) << 6) | c4);
    }
    var out = "";
    for (var j = 0; j < bytes.length; j++) out += String.fromCharCode(bytes[j]);
    try { return decodeURIComponent(escape(out)); } catch (e) { return out; }
  }

  /* ---------- MD5（wocare 签名需要；JSC 无 crypto） ---------- */
  function md5(str) {
    function add32(a, b) { return (a + b) & 0xffffffff; }
    function rol(n, c) { return (n << c) | (n >>> (32 - c)); }
    function cmn(q, a, b, x, s, t) { return add32(rol(add32(add32(a, q), add32(x, t)), s), b); }
    function ff(a, b, c, d, x, s, t) { return cmn((b & c) | (~b & d), a, b, x, s, t); }
    function gg(a, b, c, d, x, s, t) { return cmn((b & d) | (c & ~d), a, b, x, s, t); }
    function hh(a, b, c, d, x, s, t) { return cmn(b ^ c ^ d, a, b, x, s, t); }
    function ii(a, b, c, d, x, s, t) { return cmn(c ^ (b | ~d), a, b, x, s, t); }

    var bytes = utf8Bytes(String(str));
    var len = bytes.length;
    var words = [];
    for (var i = 0; i < len; i++) words[i >> 2] |= bytes[i] << ((i % 4) * 8);
    words[len >> 2] |= 0x80 << ((len % 4) * 8);
    var bitLen = len * 8;
    var n = ((len + 8) >> 6) + 1;
    for (var w = words.length; w < n * 16; w++) words[w] = 0;
    words[n * 16 - 2] = bitLen & 0xffffffff;
    words[n * 16 - 1] = Math.floor(bitLen / 4294967296);

    var a = 1732584193, b = -271733879, c = -1732584194, d = 271733878;
    for (var k = 0; k < words.length; k += 16) {
      var oa = a, ob = b, oc = c, od = d;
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
    function hex(v) {
      var s = "";
      for (var i2 = 0; i2 < 4; i2++) {
        var bytev = (v >> (i2 * 8)) & 0xff;
        s += ("0" + bytev.toString(16)).slice(-2);
      }
      return s;
    }
    return hex(a) + hex(b) + hex(c) + hex(d);
  }

  /* ================= HTTP ================= */
  function http(method, url, opts, cb) {
    opts = opts || {};
    var req = { url: url, headers: opts.headers || {}, timeout: opts.timeout || 20 };
    if (opts.noRedirect) req["auto-redirect"] = false;
    if (opts.body !== undefined && opts.body !== null) req.body = opts.body;
    var fn = String(method || "GET").toUpperCase() === "POST" ? $httpClient.post : $httpClient.get;
    try {
      fn(req, function (err, resp, data) {
        cb(err || null, resp || {}, data);
      });
    } catch (e) { cb(e, {}, ""); }
  }

  function jsonOf(text) {
    try { return JSON.parse(String(text || "")); } catch (e) { return null; }
  }

  /* ================= 账号态 ================= */
  function cookieOf(acc) {
    var parts = [
      "TOKENID_COOKIE=chinaunicom-" + (acc.tokenIdCookie || ""),
      "UNICOM_TOKENID=" + (acc.unicomTokenId || ""),
      "sdkuuid=" + (acc.unicomTokenId || "")
    ];
    if (acc.token_online) parts.push("token_online=" + acc.token_online);
    if (acc.appId) parts.push("appId=" + acc.appId);
    if (acc.ecs_token) parts.push("ecs_token=" + acc.ecs_token);
    return parts.join("; ");
  }

  function baseHeaders(acc, extra) {
    var h = {
      "User-Agent": UA_APP,
      "Accept": "application/json, text/plain, */*",
      "Cookie": cookieOf(acc)
    };
    if (extra) for (var k in extra) h[k] = extra[k];
    return h;
  }

  /* 1) 用 token_online 换 ecs_token / 手机号 */
  function refreshSession(acc, cb) {
    var url = "https://m.client.10010.com/mobileService/onLine.htm";
    var body = formBody({
      isFirstInstall: "1",
      netWay: "Wifi",
      version: APP_VERSION,
      token_online: acc.token_online,
      provinceChanel: "general",
      deviceModel: "ALN-AL10",
      step: "dingshi",
      androidId: "291a7deb1d716b5a",
      reqtime: nowMs(),
      appId: acc.appId || ""
    });
    http("POST", url, {
      headers: baseHeaders(acc, { "Content-Type": "application/x-www-form-urlencoded" }),
      body: body
    }, function (err, resp, data) {
      if (err) { log("onLine 请求失败：" + err); cb(err); return; }
      var j = jsonOf(data);
      if (!j) { log("onLine 返回非 JSON：" + String(data).substring(0, 120)); cb("bad json"); return; }
      if (String(j.code) !== "0") {
        log("onLine 失败 code=" + j.code + " msg=" + (j.msg || ""));
        cb("login failed: " + (j.msg || j.code));
        return;
      }
      acc.ecs_token = j.ecs_token || acc.ecs_token || "";
      acc.t3_token = j.t3_token || acc.t3_token || "";
      var mob = j.desmobile || "";
      if (/^\d{11}$/.test(mob)) acc.mobile = mob;
      acc.city = Array.isArray(j.list) ? j.list : (acc.city || []);
      log("登录态有效，ecs_token " + (acc.ecs_token ? "已获取" : "缺失") + (acc.mobile ? "，手机号 " + maskMobile(acc.mobile) : ""));
      cb(null, acc);
    });
  }

  function maskMobile(m) {
    var s = String(m || "");
    return s.length === 11 ? s.substring(0, 3) + "****" + s.substring(7) : s;
  }

  /* ================= 2) 签到区 ================= */
  function signGetContinuous(acc, cb) {
    var url = "https://activity.10010.com/sixPalaceGridTurntableLottery/signin/getContinuous?" +
      qs({ taskId: "", channel: "wode", imei: acc.uuid });
    http("GET", url, { headers: baseHeaders(acc, { Referer: "https://img.client.10010.com/" }) }, function (err, resp, data) {
      if (err) { cb(err); return; }
      var j = jsonOf(data) || {};
      if (String(j.code) !== "0000") { cb("code=" + j.code + " " + (j.desc || "")); return; }
      var signed = (j.data || {}).todayIsSignIn === "y";
      log("签到状态：" + (signed ? "今日已签到" : "今日未签到"));
      cb(null, signed);
    });
  }

  function signDaySign(acc, cb) {
    var url = "https://activity.10010.com/sixPalaceGridTurntableLottery/signin/daySign";
    http("POST", url, {
      headers: baseHeaders(acc, { "Content-Type": "application/x-www-form-urlencoded", Referer: "https://img.client.10010.com/" }),
      body: ""
    }, function (err, resp, data) {
      if (err) { cb(err); return; }
      var j = jsonOf(data) || {};
      var code = String(j.code);
      if (code === "0000") {
        var d = j.data || {};
        var msg = "签到成功" + (d.statusDesc ? "：" + d.statusDesc : "") + (d.redSignMessage ? " " + d.redSignMessage : "");
        log(msg);
        cb(null, msg);
        return;
      }
      if (code === "0002" && String(j.desc || "").indexOf("已经签到") >= 0) {
        log("签到：今日已完成");
        cb(null, "今日已完成签到");
        return;
      }
      log("签到失败 code=" + code + " desc=" + (j.desc || ""));
      cb("签到失败：" + (j.desc || code));
    });
  }

  function getTelephone(acc, cb) {
    var url = "https://act.10010.com/SigninApp/convert/getTelephone";
    http("POST", url, {
      headers: baseHeaders(acc, { "Content-Type": "application/x-www-form-urlencoded" }),
      body: ""
    }, function (err, resp, data) {
      if (err) { cb(err); return; }
      var j = jsonOf(data) || {};
      if (String(j.status) !== "0000") { cb(null, null); return; }
      var d = j.data || {};
      log("话费红包总额：" + d.telephone + " 元" + (Number(d.needexpNumber) > 0 ? "（其中 " + d.needexpNumber + " 元月底到期）" : ""));
      cb(null, d.telephone);
    });
  }

  function monthSign(acc, cb) {
    var url = "https://activity.10010.com/sixPalaceGridTurntableLottery/floor/getMonthSign";
    http("GET", url, { headers: baseHeaders(acc, { Referer: "https://img.client.10010.com/" }) }, function (err, resp, data) {
      if (err) { cb(err); return; }
      var j = jsonOf(data) || {};
      if (String(j.code) !== "0000") { cb(null, 0); return; }
      var list = (j.data || {}).taskList || [];
      var todo = list.filter(function (t) {
        return String(t.taskStatus) === "1" && t.taskId && t.id;
      });
      if (!todo.length) { log("月签有礼：无可领取奖励"); cb(null, 0); return; }
      var i = 0, got = 0;
      (function next() {
        if (i >= todo.length) { log("月签有礼：领取完成，共 " + got + " 个"); cb(null, got); return; }
        var t = todo[i++];
        var u = "https://activity.10010.com/sixPalaceGridTurntableLottery/task/getTaskReward?" + qs({ taskId: t.taskId });
        http("GET", u, { headers: baseHeaders(acc, { Referer: "https://img.client.10010.com/" }) }, function (e2, r2, d2) {
          var jj = jsonOf(d2) || {};
          if (String(jj.code) === "0000") { got++; log("月签有礼：" + (t.taskName || "奖励") + " 领取成功"); }
          else log("月签有礼：" + (t.taskName || "奖励") + " 领取失败 " + (jj.desc || jj.code));
          setTimeout(next, 800);
        });
      })();
    });
  }

  /* ================= 3) 联通祝福抽奖 ================= */
  function wocareBody(apiCode, requestData) {
    var timestamp = ts14() + String(new Date().getMilliseconds()).padStart(3, "0");
    var body = {
      version: "1",
      apiCode: apiCode,
      channelId: WOCARE_APIKEY,
      transactionId: timestamp + rand(6, "0123456789"),
      timeStamp: timestamp,
      messageContent: b64encode(JSON.stringify(requestData || {}))
    };
    var keys = Object.keys(body).sort();
    var arr = keys.map(function (k) { return k + "=" + body[k]; });
    arr.push("sign=" + WOCARE_ENCKEY);
    body.sign = md5(arr.join("&"));
    return body;
  }

  function wocareApi(acc, apiCode, requestData, cb) {
    var url = "https://wocare.unisk.cn/api/v1/" + apiCode;
    http("POST", url, {
      headers: baseHeaders(acc, { "Content-Type": "application/x-www-form-urlencoded", Referer: "https://wocare.unisk.cn/" }),
      body: formBody(wocareBody(apiCode, requestData))
    }, function (err, resp, data) {
      if (err) { cb(err); return; }
      var j = jsonOf(data);
      if (!j) { cb("非 JSON：" + String(data).substring(0, 100)); return; }
      if (j.messageContent) {
        var dec = jsonOf(b64decode(j.messageContent));
        if (dec && typeof dec === "object") {
          if (dec.data !== undefined) j.data = dec.data;
          if (dec.resultMsg !== undefined) j.resultMsg = dec.resultMsg;
          if (dec.resultCode !== undefined) j.resultCode = dec.resultCode;
        }
      }
      cb(null, j);
    });
  }

  function openPlatLine(acc, toUrl, cb) {
    var url = "https://m.client.10010.com/mobileService/openPlatform/openPlatLineNew.htm?" + qs({ to_url: toUrl });
    http("GET", url, { headers: baseHeaders(acc), noRedirect: true }, function (err, resp, data) {
      if (err) { cb(err); return; }
      var headers = resp.headers || {};
      var loc = "";
      for (var k in headers) { if (String(k).toLowerCase() === "location") { loc = headers[k]; break; } }
      if (!loc) { cb("未拿到 302 Location（宿主可能自动跟随了跳转）"); return; }
      var m = /[?&]ticket=([^&]+)/.exec(loc);
      if (!m) { cb("Location 中无 ticket"); return; }
      cb(null, decodeURIComponent(m[1]));
    });
  }

  function wocareLogin(acc, cb) {
    var toUrl = "https://wocare.unisk.cn/mbh/getToken?" + qs({
      channelType: WOCARE_CHANNEL, homePage: "home", duanlianjieabc: "qAz2m"
    });
    openPlatLine(acc, toUrl, function (err, ticket) {
      if (err) { cb("取 ticket 失败：" + err); return; }
      log("联通祝福：ticket 已获取");
      var mob = acc.mobile || "";
      var url = "https://wocare.unisk.cn/mbh/getToken?" + qs({
        channelType: WOCARE_CHANNEL,
        type: "02",
        ticket: ticket,
        version: APP_VERSION,
        timestamp: ts14() + String(new Date().getMilliseconds()).padStart(3, "0"),
        desmobile: mob,
        num: "0",
        postage: rand(32),
        homePage: "home",
        duanlianjieabc: "qAz2m",
        userNumber: mob
      });
      http("GET", url, { headers: baseHeaders(acc), noRedirect: true }, function (e2, resp2) {
        if (e2) { cb("取 sid 失败：" + e2); return; }
        var hs = resp2.headers || {}, loc = "";
        for (var k in hs) { if (String(k).toLowerCase() === "location") { loc = hs[k]; break; } }
        var sid = "";
        var m1 = /[?&]sid=([^&]+)/.exec(loc);
        var m2 = /[?&]uuid=([^&]+)/.exec(loc);
        if (m1) sid = decodeURIComponent(m1[1]);
        else if (m2) sid = decodeURIComponent(m2[1]);
        if (!sid) { cb("Location 中无 sid"); return; }
        log("联通祝福：sid 已获取");
        wocareApi(acc, "loginmbh", { sid: sid, channelType: WOCARE_CHANNEL, apiCode: "loginmbh" }, function (e3, j3) {
          if (e3) { cb("wocare 登录失败：" + e3); return; }
          if (String(j3.resultCode) !== "0000") { cb("wocare 登录失败：" + (j3.resultMsg || j3.resultCode)); return; }
          var token = (j3.data || {}).token;
          if (!token) { cb("wocare 登录未返回 token"); return; }
          log("联通祝福：登录成功");
          cb(null, token);
        });
      });
    });
  }

  function wocareTask(acc, token, act, cb) {
    wocareApi(acc, "getDrawTask", {
      token: token, channelType: WOCARE_CHANNEL, type: act.id, apiCode: "getDrawTask"
    }, function (err, j) {
      if (err) { cb(err); return; }
      if (String(j.resultCode) !== "0000") { cb(null, 0); return; }
      var list = (j.data || {}).taskList || [];
      var todo = list.filter(function (t) { return String(t.taskStatus) === "0" || !t.taskStatus; });
      if (!todo.length) { cb(null, 0); return; }
      var i = 0, done = 0;
      (function next() {
        if (i >= todo.length) { cb(null, done); return; }
        var t = todo[i++];
        wocareApi(acc, "completeTask", {
          token: token, channelType: WOCARE_CHANNEL, task: t.id, taskStep: "1", type: act.id, apiCode: "completeTask"
        }, function (e2, j2) {
          if (!e2 && String(j2.resultCode) === "0000") {
            done++;
            log("联通祝福[" + act.name + "]：领取任务 " + (t.title || t.id) + " 成功");
            wocareApi(acc, "completeTask", {
              token: token, channelType: WOCARE_CHANNEL, task: t.id, taskStep: "4", type: act.id, apiCode: "completeTask"
            }, function (e3, j3) {
              if (!e3 && String(j3.resultCode) === "0000") log("联通祝福[" + act.name + "]：完成任务 " + (t.title || t.id) + " 成功");
              setTimeout(next, 800);
            });
            return;
          }
          log("联通祝福[" + act.name + "]：任务 " + (t.title || t.id) + " 失败 " + ((j2 && (j2.resultMsg || j2.resultCode)) || ""));
          setTimeout(next, 800);
        });
      })();
    });
  }

  function wocareDraw(acc, token, act, cb) {
    wocareApi(acc, "loadInit", {
      token: token, channelType: WOCARE_CHANNEL, type: act.id, apiCode: "loadInit"
    }, function (err, j) {
      if (err) { cb(err, 0); return; }
      if (String(j.resultCode) !== "0000") { cb("loadInit " + (j.resultMsg || j.resultCode), 0); return; }
      var d = j.data || {};
      var groupId = d.zActiveModuleGroupId;
      var count = 0;
      if (act.id === 2) count = d.data && d.data.isPartake ? 0 : 1;
      else if (act.id === 3) count = parseInt(d.raffleCountValue || 0, 10) || 0;
      else count = parseInt(d.mhRaffleCountValue || 0, 10) || 0;
      if (count <= 0) { log("联通祝福[" + act.name + "]：今日无抽奖次数"); cb(null, 0); return; }
      log("联通祝福[" + act.name + "]：可抽 " + count + " 次");
      var left = Math.min(count, MAX_DRAW), got = 0;
      (function next() {
        if (left <= 0) { cb(null, got); return; }
        left--;
        wocareApi(acc, "luckDraw", {
          token: token, channelType: WOCARE_CHANNEL, zActiveModuleGroupId: groupId, type: act.id, apiCode: "luckDraw"
        }, function (e2, j2) {
          if (e2) { log("联通祝福[" + act.name + "]：抽奖失败 " + e2); setTimeout(next, 1000); return; }
          var rd = (j2.data || {});
          if (String(j2.resultCode) === "0000" && String(rd.resultCode) === "0000") {
            var prize = (rd.data || {}).prize || {};
            got++;
            log("联通祝福[" + act.name + "]：中奖 " + (prize.prizeName || "") + " " + (prize.prizeDesc || ""));
          } else {
            log("联通祝福[" + act.name + "]：未中奖 " + (j2.resultMsg || rd.resultMsg || ""));
          }
          setTimeout(next, 1500);
        });
      })();
    });
  }

  function wocareAll(acc, cb) {
    wocareLogin(acc, function (err, token) {
      if (err) { log("联通祝福：" + err); cb(null, { draws: 0, err: err }); return; }
      var acts = WOCARE_ACTIVITIES.slice();
      var i = 0, draws = 0;
      (function nextAct() {
        if (i >= acts.length) { cb(null, { draws: draws }); return; }
        var act = acts[i++];
        wocareTask(acc, token, act, function () {
          wocareDraw(acc, token, act, function (e2, n) {
            draws += (n || 0);
            setTimeout(nextAct, 800);
          });
        });
      })();
    });
  }

  /* ================= 抓包（降级用：从 App 请求里抓登录态） ================= */
  function captureFromRequest() {
    try {
      var url = ($request && $request.url) || "";
      var headers = ($request && $request.headers) || {};
      var cookie = "";
      for (var k in headers) { if (String(k).toLowerCase() === "cookie") { cookie = String(headers[k]); break; } }
      if (!cookie) { log("抓包：请求无 Cookie，跳过"); $done({}); return; }
      var kv = {};
      cookie.split(";").forEach(function (item) {
        var i = item.indexOf("=");
        if (i > 0) kv[item.slice(0, i).trim()] = item.slice(i + 1).trim();
      });
      var token = kv["token_online"] || "";
      var appId = kv["appId"] || "";
      if (!token) { log("抓包：" + (url.split("?")[0]) + " 的 Cookie 里没有 token_online，跳过"); $done({}); return; }
      var list = readStore();
      var idx = -1;
      for (var j = 0; j < list.length; j++) {
        if (list[j].token_online === token) { idx = j; break; }
      }
      var rec = (idx >= 0) ? list[idx] : { uuid: uuid32(), unicomTokenId: uuid32(), tokenIdCookie: rand(32, "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"), mobile: "" };
      rec.token_online = token;
      rec.appId = appId || rec.appId || "";
      rec.ecs_token = kv["ecs_token"] || rec.ecs_token || "";
      rec.updatedAt = Date.now();
      if (idx >= 0) list[idx] = rec; else list.push(rec);
      writeStore(list);
      log("抓包：已保存登录态（appId=" + (rec.appId || "空") + "，ecs_token " + (rec.ecs_token ? "有" : "无") + "），本地共 " + list.length + " 个账号");
      notify("中国联通", "登录态已抓取 ✅", "已保存到本地，之后每天自动签到/抽奖");
      $done({});
    } catch (e) {
      log("抓包异常：" + e);
      $done({});
    }
  }

  /* ================= 主流程 ================= */
  var args = parseArgs(typeof $argument === "undefined" ? "" : $argument);
  var wantDraw = args.DRAW !== "false" && args.DRAW !== false && args.DRAW !== "0";

  function runCheckin() {
    var list = readStore();
    log("开始执行，本地账号 " + list.length + " 个，抽奖开关 " + (wantDraw ? "开" : "关"));
    if (!list.length) {
      notify("中国联通", "未找到登录态", "请先在 MitM 生效时打开联通 App 任意页面抓一次 Cookie");
      $done({});
      return;
    }
    var i = 0;
    var report = [];
    (function nextAccount() {
      if (i >= list.length) {
        var body = report.join("\n");
        log("全部完成\n" + body);
        notify("中国联通", "任务完成（" + list.length + " 个账号）", body);
        writeStore(list);
        $done({});
        return;
      }
      var acc = list[i++];
      if (!acc.uuid) acc.uuid = uuid32();
      if (!acc.unicomTokenId) acc.unicomTokenId = uuid32();
      if (!acc.tokenIdCookie) acc.tokenIdCookie = rand(32, "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789");
      var lines = [];
      log("—— 账号" + i + (acc.mobile ? "（" + maskMobile(acc.mobile) + "）" : "") + " ——");
      refreshSession(acc, function (err) {
        if (err) {
          lines.push("❌ 登录态失效：" + err);
          report.push("账号" + i + "：" + lines.join("；"));
          setTimeout(nextAccount, 500);
          return;
        }
        signGetContinuous(acc, function (e1, signed) {
          var afterSign = function () {
            getTelephone(acc, function (e2, amount) {
              if (amount !== null && amount !== undefined) lines.push("话费红包 " + amount + " 元");
              monthSign(acc, function () {
                if (!wantDraw) {
                  report.push("账号" + i + "：" + lines.join("；"));
                  setTimeout(nextAccount, 500);
                  return;
                }
                wocareAll(acc, function (e3, res) {
                  if (res && res.err) lines.push("抽奖跳过（" + res.err + "）");
                  else lines.push("抽奖 " + (res ? res.draws : 0) + " 次");
                  report.push("账号" + i + "：" + lines.join("；"));
                  setTimeout(nextAccount, 800);
                });
              });
            });
          };
          if (e1) { lines.push("签到状态查询失败（" + e1 + "）"); afterSign(); return; }
          if (signed) { lines.push("今日已签到"); afterSign(); return; }
          signDaySign(acc, function (e4, msg) {
            lines.push(e4 ? "签到失败（" + e4 + "）" : (msg || "签到成功"));
            afterSign();
          });
        });
      });
    })();
  }

  try {
    if (typeof $request !== "undefined" && $request) captureFromRequest();
    else runCheckin();
  } catch (e) {
    log("执行异常：" + e);
    notify("中国联通", "执行异常", String(e));
    try { $done({}); } catch (e2) {}
  }
})();
