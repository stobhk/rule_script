// 夸克网盘签到 - 凭证抓取脚本 (Surge http-request)
// 移植自 LDP924/auto-checkin 的 quark_sign.py 的抓包说明:
// 夸克移动端接口的凭证是 URL 查询参数 kps / sign / vcode 三件套,
// 出现在 drive-m.quark.cn 的 clouddrive 请求 URL 里
// (原脚本指定来源是抽奖/领空间页的 act/growth/reward 请求,
//  capacity/growth/info 与 capacity/growth/sign 请求同样带这三个参数)。
// 本脚本在任意带齐三参数的请求经过时把它们存入 $persistentStore,
// 供 quark_sign.js 使用。凭证只存本地, 不外发。

var STORE_KEY = "quark_cred";

function parseQuery(url) {
  var out = {};
  var qIndex = url.indexOf("?");
  if (qIndex < 0) return out;
  var qs = url.slice(qIndex + 1).split("#")[0];
  var pairs = qs.split("&");
  for (var i = 0; i < pairs.length; i++) {
    var eq = pairs[i].indexOf("=");
    if (eq < 0) continue;
    var k = pairs[i].slice(0, eq);
    var v = pairs[i].slice(eq + 1);
    try { v = decodeURIComponent(v); } catch (e) {}
    out[k] = v;
  }
  return out;
}

try {
  var params = parseQuery($request.url || "");
  if (params.kps && params.sign && params.vcode) {
    var cred = { kps: params.kps, sign: params.sign, vcode: params.vcode };
    var oldRaw = $persistentStore.read(STORE_KEY);
    var isNewIdentity = true;
    if (oldRaw) {
      try {
        var old = JSON.parse(oldRaw);
        // vcode 是时间戳类参数, 几乎每个请求都变, 不能用它判断新旧;
        // 只按 kps (会话身份) 判断: kps 不变时静默刷新存储, 不重复发通知 (实测教训: 2026-12-08 真机上连弹 3 条)。
        if (old.kps === cred.kps) {
          isNewIdentity = false;
        }
      } catch (e) {}
    }
    // 总是写入最新一套参数, 保证签到脚本拿到的是最新 vcode/sign。
    $persistentStore.write(JSON.stringify(cred), STORE_KEY);
    if (isNewIdentity) {
      $notification.post(
        "夸克网盘签到",
        "凭证已抓取 ✅",
        "kps/sign/vcode 已存入本地, 之后每天 09:05 自动签到领空间。凭证失效时重新打开夸克 App 的签到/领空间页面即可刷新。"
      );
      console.log("[quark-capture] credential saved from: " + ($request.url || "").split("?")[0]);
    }
  }
} catch (e) {
  console.log("[quark-capture] error: " + e);
}

$done({});
