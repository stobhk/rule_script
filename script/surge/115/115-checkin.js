/*
 * 115 网盘自动签到（Surge 模块脚本，Stash 亦可直接运行）
 *
 * 定时策略（本版重点）：
 *   Surge 的 cron 只能固定时间，无法直接「窗口内随机」。做法是把 cron 设成每 10 分钟一跳，
 *   脚本每天第一次运行时在 START_TIME ~ END_TIME 之间取一个随机时刻写入 p115_plan，
 *   之后每次跳都不做请求，直到时间到达才真正签到。等价于「每天在这两个时间之间随机执行一次」。
 *   START_TIME 默认 00:00、END_TIME 默认 23:59；若 START > END 则视为跨天窗口（如 23:00~01:00）。
 *
 * Cookie 组装规则：
 *   1. 基底：抓取保存的 Cookie（持久化键 p115_cookie）；没有则用参数 cookie 整串
 *   2. 参数里手动填了 UID / CID / SEID / KID 的项，逐项覆盖基底同名项
 *   3. 基底没有的项用手动值补齐；UID/CID/SEID 仍缺任一 → 报错不发请求
 *   => 有手动输入以手动为准，没有输入则以抓取的 Cookie 为准
 *
 * 来源：按 cdlongbow/115StrmTool 的登录 / 签到实现改写
 *   签到接口：GET/POST https://proapi.115.com/ios/2.0/user/points_sign
 *     POST 需要 token = sha1("<UID 数字部分>-Points_Sign@#115-<秒级时间戳>") 与 token_time
 *
 * 运行模式（argument 的 mode，缺省时自动判断）：
 *   checkin —— cron / generic：先查状态，未签到则签到（3 次重试）
 *   panel   —— 被 [Panel] 引用的 generic：同 checkin，但用 $done({...}) 回写面板
 *   capture —— http-request（可选）：从 115 请求里抓 Cookie 保存为基底
 *   gate=true 时走「随机时间窗口」判断（只给 cron 用；面板/手动固定 gate=false 立即执行）
 */
(function () {
  "use strict";

  var KEY_COOKIE = "p115_cookie";
  var KEY_UID = "p115_uid";
  var KEY_SIGN = "p115_sign_done";
  var KEY_PLAN = "p115_plan";
  var API = "https://proapi.115.com/ios/2.0/user/points_sign";
  var UA = "Mozilla/5.0";
  var MAX_RETRY = 3;
  var RETRY_DELAY = 1500;
  var CORE_FIELDS = ["UID", "CID", "SEID"];
  var TZ_OFFSET = 8 * 3600 * 1000; // 固定 UTC+8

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
  var gateOn = args.gate === true || args.gate === "true";
  var mode = args.mode ? String(args.mode) : "";
  // Surge 面板脚本触发时 $trigger 为 "button"（点刷新）或 "auto-interval"（定时刷新）
  var trigger = typeof $trigger === "undefined" ? "" : String($trigger);
  var panelMode = mode === "panel" || (!mode && (trigger === "button" || trigger === "auto-interval"));

  // 模块参数默认值用 none 占位（Surge 要求每个参数都有值，否则报
  // "the value of argument ... is not found"），这里统一当空值处理
  function nz(v) {
    var s = String(v === undefined || v === null ? "" : v).trim();
    if (/^(none|null|nil|undefined|-|false)$/i.test(s)) return "";
    return s;
  }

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

  function pad2(n) { return (n < 10 ? "0" : "") + n; }

  function wallClock(ts) {
    var d = new Date((ts === undefined ? Date.now() : ts) + TZ_OFFSET);
    return pad2(d.getUTCHours()) + ":" + pad2(d.getUTCMinutes());
  }

  function hhmm() { return wallClock(Date.now()); }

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

  // 返回按原顺序排列的 [[name, value], ...]，便于覆盖后原样拼回
  function cookieEntries(str) {
    var list = [];
    String(str || "").split(";").forEach(function (kv) {
      var i = kv.indexOf("=");
      if (i < 0) return;
      var name = kv.slice(0, i).trim();
      if (!name) return;
      list.push([name, kv.slice(i + 1).trim()]);
    });
    return list;
  }

  function cookieMap(str) {
    var map = {};
    cookieEntries(str).forEach(function (e) { map[e[0].toUpperCase()] = e[1]; });
    return map;
  }

  // UID 形如 "12345678_A1_1699999999_xxx"，token 只取第一个下划线前的数字
  function uidOf(cookie) {
    var map = cookieMap(cookie);
    var v = map.UID || "";
    return String(v).split("_")[0].replace(/[^0-9]/g, "");
  }

  function toJson(text) {
    try { return JSON.parse(String(text)); } catch (e) { return null; }
  }

  // 固定按 UTC+8 取日期，避免设备时区差异导致「一天两次签到」
  function dateStr(ts) {
    var d = new Date((ts === undefined ? Date.now() : ts) + TZ_OFFSET);
    return d.getUTCFullYear() + "-" + pad2(d.getUTCMonth() + 1) + "-" + pad2(d.getUTCDate());
  }
  function today() { return dateStr(Date.now()); }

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

  /* ---------------- 随机时间窗口 ---------------- */

  function parseHHMM(v, fallback) {
    var m = /^(\d{1,2}):(\d{2})$/.exec(String(v || "").trim());
    if (!m) return fallback;
    var h = Number(m[1]), mi = Number(m[2]);
    if (h > 23 || mi > 59) return fallback;
    return h * 60 + mi;
  }

  function windowMinutes() {
    var startMin = parseHHMM(nz(args.start_time), 0);              // 默认 00:00
    var endMin = parseHHMM(nz(args.end_time), 23 * 60 + 59);        // 默认 23:59
    var span = endMin - startMin;
    if (span < 0) span += 1440;                                     // 跨天窗口
    if (span === 0) span = 24 * 60 - 1;                             // 起止相同视为全天
    return { startMin: startMin, spanMin: span };
  }

  // 生成今天（UTC+8）窗口内的随机时刻（毫秒时间戳）
  function makePlan() {
    var w = windowMinutes();
    var d = new Date(Date.now() + TZ_OFFSET);
    var y = d.getUTCFullYear(), mo = d.getUTCMonth(), day = d.getUTCDate();
    var startTs = Date.UTC(y, mo, day, 0, 0, 0) - TZ_OFFSET + w.startMin * 60000;
    var at = startTs + Math.floor(Math.random() * w.spanMin * 60000);
    return { date: dateStr(Date.now()), at: at };
  }

  function loadPlan() {
    try { return JSON.parse(store(KEY_PLAN) || "null"); } catch (e) { return null; }
  }

  // gate=true（仅 cron 使用）：未到今日随机时间就跳过，到了才签到
  function gatedCheckin() {
    var todayStr = today();
    if (store(KEY_SIGN) === todayStr && !force) {
      log("今日已签到，跳过本次调度");
      finish();
      return;
    }

    var plan = loadPlan();
    if (!plan || plan.date !== todayStr) {
      plan = makePlan();
      save(KEY_PLAN, JSON.stringify(plan));
      log("今日随机执行时间：" + dateStr(plan.at) + " " + wallClock(plan.at));
    }

    if (Date.now() < plan.at) {
      log("未到随机时间 " + wallClock(plan.at) + "，本次跳过");
      finish();
      return;
    }
    log("到达随机时间 " + wallClock(plan.at) + "，开始签到");
    doCheckin();
  }

  /* ---------------- Cookie 组装：手动项覆盖抓取项 ---------------- */

  function resolveCookie() {
    var captured = String(store(KEY_COOKIE) || "").trim();
    var wholeArg = nz(args.cookie);
    var base = captured || wholeArg;

    var manual = {
      UID: nz(args.uid),
      CID: nz(args.cid),
      SEID: nz(args.seid),
      KID: nz(args.kid)
    };

    var seen = {};
    var overridden = [];
    var result = [];

    cookieEntries(base).forEach(function (e) {
      var name = e[0], upper = name.toUpperCase();
      var value = e[1];
      if (manual[upper]) {
        if (value !== manual[upper]) overridden.push(upper);
        value = manual[upper];
      }
      if (upper === "KID" && !value) return;
      result.push(name + "=" + value);
      seen[upper] = true;
    });

    Object.keys(manual).forEach(function (name) {
      if (!manual[name] || seen[name]) return;
      result.push(name + "=" + manual[name]);
      overridden.push(name);
      seen[name] = true;
    });

    var missing = CORE_FIELDS.filter(function (name) { return !seen[name]; });

    var source = [];
    if (captured) source.push("抓取保存");
    if (wholeArg) source.push("参数 cookie");
    if (overridden.length) source.push("手动覆盖 " + overridden.join("/"));

    return {
      cookie: missing.length ? "" : result.join("; "),
      missing: missing,
      source: source.length ? source.join(" + ") : "无"
    };
  }

  /* ---------------- 抓 Cookie（可选，http-request） ---------------- */

  function capture() {
    var cookie = headerOf($request.headers, "Cookie");
    if (!cookie) { log("本次请求无 Cookie，跳过"); finish(); return; }

    var map = cookieMap(cookie);
    var lacking = CORE_FIELDS.filter(function (name) { return !map[name]; });
    if (lacking.length) {
      log("Cookie 缺少 " + lacking.join("/") + "（未登录或未命中接口），忽略；当前字段:", Object.keys(map).join(","));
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

  /* ---------------- 签到（cron / generic / panel） ---------------- */

  function baseHeaders(cookie) {
    return { "Cookie": cookie, "User-Agent": UA, "Accept": "*/*" };
  }

  function doCheckin() {
    var resolved = resolveCookie();

    if (!resolved.cookie) {
      push("115 签到", "❌ Cookie 不完整",
        "缺少 " + resolved.missing.join(" / ") + "\n请填参数或先抓取一次 Cookie", false);
      finish();
      return;
    }
    log("Cookie 来源：" + resolved.source);

    if (!uidOf(resolved.cookie)) {
      push("115 签到", "❌ Cookie 异常", "UID 不是数字开头，请检查参数 UID", false);
      finish();
      return;
    }

    if (!force && store(KEY_SIGN) === today()) {
      log("本地记录显示今日已签到，跳过");
      push("115 签到", "ℹ️ 今日已签到", "无需重复签到");
      finish();
      return;
    }

    var cookie = resolved.cookie;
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
  } else if (gateOn) {
    gatedCheckin();
  } else {
    doCheckin();
  }
})();
