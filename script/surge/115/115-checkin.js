/*
 * 115 网盘自动签到（Surge 模块脚本，Stash 亦可直接运行）
 * Cookie 由模块参数手动填写的 UID / CID / SEID（可选 KID）自动拼装，不依赖抓包。
 *
 * 来源：按 cdlongbow/115StrmTool 的登录 / 签到实现改写
 *   签到接口：GET/POST https://proapi.115.com/ios/2.0/user/points_sign
 *     POST 需要 token = sha1("<UID 数字部分>-Points_Sign@#115-<秒级时间戳>") 与 token_time
 *     （对应 p115client 的 user_points_sign / user_points_sign_post，app=android）
 *
 * 运行模式（argument 里的 mode，缺省时自动判断）：
 *   checkin —— cron / generic 脚本：先查状态，未签到则签到（带 3 次重试）
 *   capture —— http-request 脚本（可选）：从 115 网页请求里抓 Cookie 备用
 *
 * argument 支持 k=v&k=v 与 JSON 两种写法（键名大小写不敏感）：
 *   UID / CID / SEID / KID   手动填写，脚本拼成 Cookie（UID、CID、SEID 三者齐全才生效）
 *   cookie=完整 Cookie       整串手填，优先级低于上面三个字段
 *   mode=capture|checkin     notify=true|false     force=true|false
 *
 * 取 Cookie 优先级：UID+CID+SEID 手动拼接 > cookie 整串 > 抓取保存的 Cookie
 */
(function () {
  "use strict";

  var KEY_COOKIE = "p115_cookie";
  var KEY_UID = "p115_uid";
  var KEY_SIGN = "p115_sign_done";
  var API = "https://proapi.115.com/ios/2.0/user/points_sign";
  var UA = "Mozilla/5.0";
  var MAX_RETRY = 3;
  var RETRY_DELAY = 1500;

  /* ---------------- 参数 / 存储 / 通知 ---------------- */

  function lowerKeys(obj) {
    var out = {};
    for (var k in obj) {
      if (Object.prototype.hasOwnProperty.call(obj, k)) out[String(k).toLowerCase()] = obj[k];
    }
    return out;
  }

  function parseArgs(raw) {
    var out = {};
    if (!raw) return out;
    if (typeof raw === "object") return lowerKeys(raw);
    var s = String(raw).trim();
    if (!s) return out;
    try {
      if (s.charAt(0) === "{") return lowerKeys(JSON.parse(s));
    } catch (e) { /* 继续按 k=v 解析 */ }
    s.split("&").forEach(function (kv) {
      var i = kv.indexOf("=");
      if (i < 0) return;
      var k = kv.slice(0, i).trim();
      var v = kv.slice(i + 1).trim();
      try { k = decodeURIComponent(k); } catch (e) {}
      try { v = decodeURIComponent(v); } catch (e) {}
      if (v === "true") v = true;
      else if (v === "false") v = false;
      out[k.toLowerCase()] = v;
    });
    return out;
  }

  var args = parseArgs(typeof $argument === "undefined" ? "" : $argument);
  var notifyOn = args.notify !== false && args.notify !== "false";
  var force = args.force === true || args.force === "true";
  var mode = args.mode ? String(args.mode) : "";
  // Surge 面板脚本触发时 $trigger 为 "button"（点刷新）或 "auto-interval"（定时刷新）
  var trigger = typeof $trigger === "undefined" ? "" : String($trigger);
  var panelMode = mode === "panel" || (!mode && (trigger === "button" || trigger === "auto-interval"));

  function store(k) {
    try { return $persistentStore.read(k) || ""; } catch (e) { return ""; }
  }
  function save(k, v) {
    try { return $persistentStore.write(String(v), k); } catch (e) { return false; }
  }
  function log() {
    try { console.log("[115] " + [].slice.call(arguments).join(" ")); } catch (e) {}
  }
  var lastMsg = "";
  var lastOk = true;

  function push(title, subtitle, body, ok) {
    lastMsg = [subtitle, body].filter(Boolean).join("\n") || title;
    lastOk = ok !== false;
    if (!notifyOn) { log("通知已关闭:", title, subtitle, body); return; }
    try { $notification.post(title, subtitle || "", body || ""); } catch (e) {}
  }

  function hhmm() {
    var d = new Date(Date.now() + 8 * 3600 * 1000);
    return pad2(d.getUTCHours()) + ":" + pad2(d.getUTCMinutes());
  }

  // 面板模式回写 title/content/icon，普通模式只需 $done({}) 释放
  function finish() {
    if (panelMode) {
      try {
        $done({
          title: "115 签到 " + hhmm(),
          content: lastMsg || "今日已签到，无需重复签到",
          icon: lastOk ? "checkmark.seal.fill" : "xmark.seal.fill",
          "icon-color": lastOk ? "#34C759" : "#FF3B30"
        });
      } catch (e) {}
      return;
    }
    try { $done({}); } catch (e) {}
  }

  /* ---------------- 小工具 ---------------- */

  function headerOf(headers, name) {
    if (!headers) return "";
    if (Object.prototype.toString.call(headers) === "[object Array]") {
      var low = name.toLowerCase();
      for (var i = 0; i < headers.length; i++) {
        var h = headers[i] || {};
        if (String(h.field || h.name || "").toLowerCase() === low) return h.value || "";
      }
      return "";
    }
    for (var k in headers) {
      if (k && k.toLowerCase() === name.toLowerCase()) return headers[k];
    }
    return "";
  }

  function parseCookie(str) {
    var out = {};
    String(str || "").split(";").forEach(function (kv) {
      var i = kv.indexOf("=");
      if (i < 0) return;
      out[kv.slice(0, i).trim()] = kv.slice(i + 1).trim();
    });
    return out;
  }

  // UID 形如 "12345678_A1_1699999999_xxx"，token 只取第一个下划线前的数字
  function uidOf(cookie) {
    var f = parseCookie(cookie);
    var v = f.UID || f.uid || "";
    return String(v).split("_")[0].replace(/[^0-9]/g, "");
  }

  function toJson(text) {
    try { return JSON.parse(String(text)); } catch (e) { return null; }
  }

  function pad2(n) { return (n < 10 ? "0" : "") + n; }

  // 固定按 UTC+8 取日期，避免设备时区差异导致「一天两次签到」
  function today() {
    var d = new Date(Date.now() + 8 * 3600 * 1000);
    return d.getUTCFullYear() + "-" + pad2(d.getUTCMonth() + 1) + "-" + pad2(d.getUTCDate());
  }

  // 纯 JS SHA-1：JSC / WebView 引擎都可用（输入为 ASCII 数字与固定串）
  function sha1(str) {
    var bytes = [];
    for (var i = 0; i < str.length; i++) bytes.push(str.charCodeAt(i) & 0xff);
    var bitLen = bytes.length * 8;
    bytes.push(0x80);
    while (bytes.length % 64 !== 56) bytes.push(0);
    bytes.push(0, 0, 0, 0);
    bytes.push((bitLen >>> 24) & 0xff, (bitLen >>> 16) & 0xff, (bitLen >>> 8) & 0xff, bitLen & 0xff);

    var h0 = 0x67452301, h1 = 0xEFCDAB89, h2 = 0x98BADCFE, h3 = 0x10325476, h4 = 0xC3D2E1F0;

    for (var off = 0; off < bytes.length; off += 64) {
      var w = [], k;
      for (k = 0; k < 16; k++) {
        w[k] = (bytes[off + k * 4] << 24) | (bytes[off + k * 4 + 1] << 16) |
               (bytes[off + k * 4 + 2] << 8) | bytes[off + k * 4 + 3];
      }
      for (k = 16; k < 80; k++) {
        var x = w[k - 3] ^ w[k - 8] ^ w[k - 14] ^ w[k - 16];
        w[k] = (x << 1) | (x >>> 31);
      }

      var a = h0, b = h1, c = h2, d = h3, e = h4;
      for (k = 0; k < 80; k++) {
        var f, kk;
        if (k < 20) { f = (b & c) | (~b & d); kk = 0x5A827999; }
        else if (k < 40) { f = b ^ c ^ d; kk = 0x6ED9EBA1; }
        else if (k < 60) { f = (b & c) | (b & d) | (c & d); kk = 0x8F1BBCDC; }
        else { f = b ^ c ^ d; kk = 0xCA62C1D6; }
        var t = (((a << 5) | (a >>> 27)) + f + e + kk + w[k]) | 0;
        e = d; d = c; c = ((b << 30) | (b >>> 2)) | 0; b = a; a = t;
      }

      h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0;
      h3 = (h3 + d) | 0; h4 = (h4 + e) | 0;
    }

    function hex(n) { return ("00000000" + (n >>> 0).toString(16)).slice(-8); }
    return hex(h0) + hex(h1) + hex(h2) + hex(h3) + hex(h4);
  }

  /* ---------------- Cookie 拼装（参数 -> Cookie 字符串） ---------------- */

  function manualCookie() {
    var uid = String(args.uid || "").trim();
    var cid = String(args.cid || "").trim();
    var seid = String(args.seid || "").trim();
    var kid = String(args.kid || "").trim();
    if (!uid || !cid || !seid) return "";
    var parts = ["UID=" + uid, "CID=" + cid, "SEID=" + seid];
    if (kid) parts.push("KID=" + kid);
    return parts.join("; ");
  }

  /* ---------------- 抓 Cookie（可选，http-request） ---------------- */

  function capture() {
    var cookie = headerOf($request.headers, "Cookie");
    if (!cookie) { log("本次请求无 Cookie，跳过"); finish(); return; }

    var f = parseCookie(cookie);
    if (!f.UID || !f.CID || !f.SEID) {
      log("Cookie 缺少 UID/CID/SEID（未登录或未命中接口），忽略；当前字段:", Object.keys(f).join(","));
      finish();
      return;
    }

    var uid = uidOf(cookie);
    var prev = store(KEY_COOKIE);
    var prevUid = uidOf(prev);
    if (prev === cookie) { finish(); return; }

    save(KEY_COOKIE, cookie);
    save(KEY_UID, uid);

    if (!prev) {
      push("115 网盘 Cookie", "✅ 已获取登录 Cookie", "UID " + uid + "\n之后每天会自动签到");
    } else if (prevUid && prevUid !== uid) {
      push("115 网盘 Cookie", "🔄 账号已切换", "旧 UID " + (prevUid || "-") + " → 新 UID " + uid);
    } else {
      log("Cookie 已刷新（UID 未变）");
    }
    log("已保存 Cookie，UID=" + uid);
    finish();
  }

  /* ---------------- 签到（cron / generic） ---------------- */

  function baseHeaders(cookie) {
    return { "Cookie": cookie, "User-Agent": UA, "Accept": "*/*" };
  }

  function checkin() {
    var manual = manualCookie();
    var filled = ["uid", "cid", "seid"].filter(function (k) {
      return String(args[k] || "").trim();
    });
    if (!manual && filled.length) {
      var missing = ["uid", "cid", "seid"].filter(function (k) {
        return filled.indexOf(k) < 0;
      }).join("/").toUpperCase();
      log("手动字段不完整（缺少 " + missing + "），改用其它来源");
      push("115 签到", "⚠️ 手动字段不完整", "UID / CID / SEID 需同时填写，当前缺少 " + missing);
    }

    var cookie = String(manual || args.cookie || store(KEY_COOKIE) || "").trim();
    if (!cookie) {
      push("115 签到", "❌ 未获取到 Cookie", "请在模块参数里填写 UID / CID / SEID", false);
      finish();
      return;
    }
    log(manual ? "Cookie 来源：参数 UID/CID/SEID" :
      (args.cookie ? "Cookie 来源：参数 cookie" : "Cookie 来源：网页抓取"));

    if (!uidOf(cookie)) {
      push("115 签到", "❌ Cookie 异常", "缺少 UID 字段，请检查参数 UID", false);
      finish();
      return;
    }

    if (!force && store(KEY_SIGN) === today()) {
      log("本地记录显示今日已签到，跳过");
      finish();
      return;
    }

    log("查询今日签到状态");
    $httpClient.get({ url: API, headers: baseHeaders(cookie), timeout: 20 }, function (error, resp, data) {
      if (error) {
        push("115 签到", "❌ 状态查询失败", String(error), false);
        finish();
        return;
      }
      var json = toJson(data);
      if (!json) {
        push("115 签到", "❌ 状态查询失败", "返回非 JSON（HTTP " + (resp && resp.status) + "）", false);
        finish();
        return;
      }
      if (json.state === false) {
        push("115 签到", "❌ 状态查询失败", String(json.error || json.errmsg || "state=false"), false);
        finish();
        return;
      }

      var d = json.data || {};
      var signed = Number(d.is_sign_today || d.is_signed_today || 0) === 1;
      if (signed) {
        save(KEY_SIGN, today());
        log("今日已签到");
        push("115 签到", "ℹ️ 今日已签到", "无需重复签到");
        finish();
        return;
      }
      doSign(cookie, 1);
    });
  }

  function doSign(cookie, attempt) {
    var uid = uidOf(cookie);
    var t = Math.floor(Date.now() / 1000);
    var token = sha1(uid + "-Points_Sign@#115-" + t);
    var headers = baseHeaders(cookie);
    headers["Content-Type"] = "application/x-www-form-urlencoded";

    log("第 " + attempt + "/" + MAX_RETRY + " 次签到，token_time=" + t);
    $httpClient.post({
      url: API,
      headers: headers,
      body: "token=" + token + "&token_time=" + t,
      timeout: 20
    }, function (error, resp, data) {
      var json = toJson(data);

      if (!error && json && json.state === true) {
        var d = json.data || {};
        var cd = Number(d.continuous_day || 0);
        var pn = Number(d.points_num || 0);
        save(KEY_SIGN, today());
        log("签到成功：连续 " + cd + " 天，获得 " + pn + " 积分");
        push("115 签到", "✅ 签到成功", "连续签到 " + cd + " 天，获得 " + pn + " 积分");
        finish();
        return;
      }

      var msg = error
        ? String(error)
        : (json && (json.error || json.errmsg))
          ? String(json.error || json.errmsg)
          : "HTTP " + (resp && resp.status) + " " + String(data || "").slice(0, 120);
      log("签到失败：" + msg);

      if (attempt < MAX_RETRY) {
        setTimeout(function () { doSign(cookie, attempt + 1); }, RETRY_DELAY);
        return;
      }
      push("115 签到", "❌ 签到失败", msg + "\n已重试 " + MAX_RETRY + " 次", false);
      finish();
    });
  }

  /* ---------------- 入口 ---------------- */

  var hasRequest = typeof $request !== "undefined" && $request && $request.headers;
  if (mode === "capture" || (!mode && hasRequest)) {
    capture();
  } else {
    checkin();
  }
})();
