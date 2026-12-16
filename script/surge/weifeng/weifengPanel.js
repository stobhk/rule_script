/**
 * 威锋论坛 Surge Panel 包装脚本
 * 作用：拉取原脚本并捕获 $notification.post 内容，输出至 Surge Panel
 */
const SCRIPT_URL = "https://raw.githubusercontent.com/FoKit/Scripts/main/scripts/weifeng.js";

const PANEL_STYLE = {
  title: "威锋论坛签到",
  icon: "checkmark.seal.fill",
  "icon-color": "#FF7AC6"
};

let logs = [];
let finished = false;

function renderPanel(content, isError = false) {
  if (finished) return;
  finished = true;
  const now = new Date();
  const timeStr = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
  $done({
    title: `${PANEL_STYLE.title} (${timeStr})`,
    content: content || "执行完成，但未获取到返回信息",
    icon: isError ? "xmark.seal.fill" : PANEL_STYLE.icon,
    "icon-color": isError ? "#FF3B30" : PANEL_STYLE["icon-color"]
  });
}

// 劫持通知接口，收集签到返回文案
const origNotify = $notification.post.bind($notification);
$notification.post = function (title, subtitle, body, opts) {
  const parts = [subtitle, body].filter(Boolean);
  if (parts.length > 0) {
    logs.push(parts.join("\n"));
  } else if (title) {
    logs.push(title);
  }
  // 面板手动点击时依然保留系统通知（如不需要可注释掉下一行）
  origNotify(title, subtitle, body, opts);
};

// 劫持原脚本的 $done，将收集到的结果交给面板渲染
const origDone = $done;
$done = function () {
  renderPanel(logs.join("\n\n"));
};

// 拉取并执行原签到脚本
$httpClient.get(SCRIPT_URL, function (err, resp, data) {
  if (err || !data) {
    return renderPanel(`拉取原脚本失败：${err || "返回为空"}`, true);
  }
  try {
    eval(data);
  } catch (e) {
    renderPanel(`脚本执行异常：${e.message || e}`, true);
  }
});
