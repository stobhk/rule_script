/**
 * iKuuu 每日签到（Surge 适配版）
 */
(function () {
  "use strict";

  var BASE_URL = "https://ikuuu.org";
  var STORE_COOKIE = "ikuuu_org_cookie";
  var STORE_WARN = "ikuuu_expire_warn";
  var WARN_DAYS = 2;
  var RETRY_LIMIT = 3;
  var USER_AGENT = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

  function parseParams(input) {
    var obj = {};
    if (!input) return obj;
    if (typeof input === "object") return input;
    var parts = String(input).split("&");
    for (var i = 0; i < parts.length; i++) {
      var eq = parts[i].indexOf("=");
      if (eq < 0) continue;
      var key = parts[i].slice(0, eq).trim();
      var val = parts[i].slice(eq + 1).trim();
      try { key = decodeURIComponent(key); } catch (e) {}
      try { val = decodeURIComponent(val); } catch (e) {}
      obj[key] = val;
    }
    return obj;
  }

  function asBool(v, def) {
    if (v === undefined || v === null || v === "") return def;
    if (typeof v === "boolean") return v;
    var s = String(v).trim().toLowerCase();
    if (s === "true" || s === "1" || s === "yes" || s === "on") return true;
    if (s === "false" || s === "0" || s === "no" || s === "off") return false;
    return def;
  }

  var cfg = parseParams(typeof $argument !== "undefined" ? $argument : "");
  var enableNotify = asBool(cfg.notify, true);
  var showExpire = asBool(cfg.expireInfo, true);
  var preReadMode = asBool(cfg.parallel, false);
  var targetPolicy = String(cfg.requestNode || "").trim();
  var manualCk = String(cfg.cookie || "")
    .replace(/^\s*cookie\s*:\s*/i, "")
    .replace(/[\r\n]+/g, " ")
    .trim();

  var storedCk = "";
  try {
    storedCk = String($persistentStore.read(STORE_COOKIE) || "").trim();
  } catch (err) {}

  var activeCk = manualCk || storedCk;

  function buildReq(url, headers) {
    var req = {
      url: url,
      timeout: 15,
      "tls-verification": false,
      headers: headers
    };
    if (targetPolicy) {
      req.policy = targetPolicy;
    }
    return req;
  }

  function readExpireSec(ck) {
    var match = String(ck || "").match(/(?:^|;\s*)expire_in=([\d.]+)/);
    if (!match) return 0;
    var sec = Math.floor(parseFloat(match[1]));
    if (sec > 1e12) sec = Math.floor(sec / 1000);
    return sec > 0 ? sec : 0;
  }

  function fmtDate(sec) {
    var d = new Date(sec * 1000);
    var p = function (n) { return n < 10 ? "0" + n : String(n); };
    return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes());
  }

  function checkWarn() {
    var sec = readExpireSec(activeCk);
    if (!sec) return;
    var diff = sec * 1000 - Date.now();
    if (diff <= 0) return;
    var days = Math.ceil(diff / 86400000);
    if (days > WARN_DAYS) return;

    var d = new Date();
    var tag = d.getFullYear() + "-" + (d.getMonth() + 1) + "-" + d.getDate() + "|" + sec;
    if ($persistentStore.read(STORE_WARN) === tag) return;

    $persistentStore.write(tag, STORE_WARN);
    if (enableNotify) {
      $notification.post(
        "iKuuu Cookie 即将到期",
        "剩余约 " + days + " 天",
        "到期时间：" + fmtDate(sec) + "\n请在 Safari 重新登录 ikuuu.org 以自动更新 Cookie。"
      );
    }
  }

  function expireLine() {
    if (!showExpire) return "";
    var sec = readExpireSec(activeCk);
    if (!sec) return "";
    var diff = sec * 1000 - Date.now();
    if (diff <= 0) return "CK 状态：已过期（" + fmtDate(sec) + "）";
    return "CK 剩余：" + Math.ceil(diff / 86400000) + " 天（" + fmtDate(sec) + " 到期）";
  }

  function doneAll(title, msg) {
    var out = String(msg);
    var ex = expireLine();
    if (ex) out += "\n" + ex;
    if (enableNotify) {
      $notification.post("iKuuu 签到", title, out);
    }
    console.log("[iKuuu] " + title + " | " + out.replace(/\n/g, " / "));
    $done();
  }

  function decodeB64(b64) {
    var chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    var clean = String(b64).replace(/[^A-Za-z0-9+/=]/g, "");
    var bytes = [];
    var buf = 0, bits = 0;
    for (var i = 0; i < clean.length; i++) {
      if (clean[i] === "=") break;
      var v = chars.indexOf(clean[i]);
      if (v < 0) continue;
      buf = (buf << 6) | v;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        bytes.push((buf >> bits) & 0xff);
      }
    }
    var str = "";
    for (var j = 0; j < bytes.length; j++) {
      str += "%" + ("0" + bytes[j].toString(16)).slice(-2);
    }
    try {
      return decodeURIComponent(str);
    } catch (e) {
      return "";
    }
  }

  function parseTraffic(html) {
    var body = String(html || "");
    var m = body.match(/var\s+originBody\s*=\s*["']([^"']+)["']/);
    if (m) {
      var decoded = decodeB64(m[1]);
      if (decoded) body = decoded;
    }
    var re = /剩余流量[\s\S]{0,400}?<span[^>]*class="[^"]*counter[^"]*"[^>]*>\s*([\d.]+)\s*<\/span>\s*([KMGTP]?B)/i;
    var hit = body.match(re);
    if (hit) return hit[1] + " " + hit[2].toUpperCase();
    var plain = body.replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ");
    var hit2 = plain.match(/剩余流量\s*[:：]?\s*([\d.]+)\s*([KMGTP]?B)/i);
    return hit2 ? hit2[1] + " " + hit2[2].toUpperCase() : null;
  }

  var UNITS = { B: 1, KB: 1024, MB: 1048576, GB: 1073741824, TB: 1099511627776 };

  function toBytes(str) {
    var m = String(str || "").match(/([\d,]+(?:\.\d+)?)\s*([KMGTP]?B|[KMGTP])(?![A-Za-z])/i);
    if (!m) return null;
    var num = parseFloat(m[1].replace(/,/g, ""));
    var u = m[2].toUpperCase();
    if (u.length === 1) u += "B";
    return UNITS[u] ? num * UNITS[u] : null;
  }

  function fromBytes(b) {
    if (b === null || !isFinite(b)) return "";
    if (b >= UNITS.GB) return (b / UNITS.GB).toFixed(2) + " GB";
    if (b >= UNITS.MB) return Math.round(b / UNITS.MB) + " MB";
    if (b >= UNITS.KB) return Math.round(b / UNITS.KB) + " KB";
    return Math.round(b) + " B";
  }

  function getTraffic(cb, step) {
    step = step || 1;
    $httpClient.get(buildReq(BASE_URL + "/user", {
      "Cookie": activeCk,
      "User-Agent": USER_AGENT,
      "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Referer": BASE_URL + "/user"
    }), function (err, resp, data) {
      if (err && step < 2) {
        return setTimeout(function () { getTraffic(cb, step + 1); }, 1000);
      }
      if (err || !data) return cb(null);
      var val = parseTraffic(data);
      cb(val ? { text: val, bytes: toBytes(val) } : null);
    });
  }

  function doCheckin(step, cb) {
    $httpClient.post(buildReq(BASE_URL + "/user/checkin", {
      "Cookie": activeCk,
      "User-Agent": USER_AGENT,
      "Accept": "application/json, text/javascript, */*; q=0.01",
      "Referer": BASE_URL + "/user",
      "Origin": BASE_URL,
      "X-Requested-With": "XMLHttpRequest"
    }), function (err, resp, data) {
      if (err && step < RETRY_LIMIT) {
        return setTimeout(function () { doCheckin(step + 1, cb); }, 1500);
      }
      if (err) {
        var eStr = String(err);
        if (/certificate|SSL|TLS/i.test(eStr)) {
          return cb({
            fail: true,
            title: "TLS 校验失败",
            body: "请求未通过证书校验：\n1. 在模块参数 requestNode 中指定节点或策略组；\n2. 检查 Surge 的 MITM 根证书是否已在系统设置中安装并信任。"
          });
        }
        return cb({ fail: true, title: "请求失败", body: "接口请求异常：" + eStr });
      }

      var raw = String(data || "").trim();
      var res = null;
      try { res = JSON.parse(raw); } catch (e) {}

      if (!res || typeof res !== "object") {
        if ((resp && resp.status === 302) || /<html|<script/i.test(raw)) {
          return cb({
            fail: true,
            title: "Cookie 已失效",
            body: "返回了登录页面，请在 Safari 重新登录 ikuuu.org 更新 Cookie。"
          });
        }
        return cb({ fail: true, title: "签到失败", body: "无法解析响应：" + raw.slice(0, 100) });
      }

      var code = Number(res.ret);
      var msg = String(res.msg || "").trim() || "无返回说明";
      var title = "签到失败";
      if (code === 1) title = "签到成功";
      else if (/已经?签到|重复签到|签到过了|明天再来/.test(msg)) title = "今日已签到";
      else if (/未登录|失效|过期|请重新登录|请先登录/.test(msg)) title = "Cookie 已失效";

      var gain = null;
      if (/流量/.test(msg)) {
        var bm = msg.match(/([\d,]+(?:\.\d+)?)\s*([KMGTP]?B|[KMGTP])(?=\s*流量)/i);
        if (bm) {
          var bBytes = toBytes(bm[0]);
          if (bBytes !== null) gain = { bytes: bBytes, text: bm[1] + " " + bm[2].toUpperCase() };
        }
      }

      cb({ fail: false, ok: code === 1, title: title, body: msg, gain: gain });
    });
  }

  if (!activeCk) {
    return doneAll(
      "缺少 Cookie",
      "未找到登录凭证：\n1. 开启 Surge MITM 并启用本模块，在 Safari 访问 https://ikuuu.org 登录一次；\n2. 或在模块参数 cookie 中手动填写。"
    );
  }

  checkWarn();

  if (!preReadMode) {
    doCheckin(1, function (r) {
      if (r.fail) return doneAll(r.title, r.body);
      getTraffic(function (tf) {
        doneAll(r.title, r.body + (tf ? "\n剩余流量：" + tf.text : ""));
      });
    });
  } else {
    getTraffic(function (tf) {
      doCheckin(1, function (r) {
        var text = r.body;
        if (tf && r.ok && r.gain && tf.bytes !== null) {
          text += "\n剩余流量：≈ " + fromBytes(tf.bytes + r.gain.bytes);
        } else if (tf) {
          text += "\n剩余流量：" + tf.text + (r.ok ? "（签到前）" : "");
        }
        doneAll(r.title, text);
      });
    });
  }
})();
