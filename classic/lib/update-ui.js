/* 岸 · 手机页面更新提示（A 方案：不用重装 App，刷新/回到页面就能看到新版提示）。
 * 新 APK 带有原生更新器（anNative.updateInfo -> installUpdate）时，本脚本自动让位，避免双重弹窗。
 * 口令在页面地址里；本脚本只按相对路径请求 update.json，不打印、不转发地址。
 */
(function () {
  if (window.__shoreUpdateLoaded) return
  window.__shoreUpdateLoaded = true
  var state = { data: null, url: '', timer: null }
  // 「稍后」只在本次页面打开期间记住：刷新/重开岸，有新版本就还会提醒。
  // 旧版脚本把 dismissal 写进 localStorage 导致提醒永久消失，这里不再读取它并顺手清掉旧键。
  var snoozedCode = 0
  try { localStorage.removeItem('shoreUpdateDismissed') } catch (e) { /* 无痕模式忽略 */ }
  function nativeUpdater() {
    return !!(window.anNative && typeof window.anNative.updateInfo === 'function')
  }
  function isPhone() {
    var ua = navigator.userAgent || ''
    return /Android|Mobile|HarmonyOS|HUAWEI/i.test(ua) || (window.screen && Math.min(screen.width || 9999, screen.height || 9999) <= 820)
  }
  function manifestUrl() {
    try {
      var u = new URL(location.href)
      var path = u.pathname.replace(/\/+$/, '')
      if (/\/chat$/.test(path)) path = path.slice(0, -4) + 'update.json'
      else path = path.slice(0, path.lastIndexOf('/') + 1) + 'update.json'
      u.pathname = path
      u.search = ''
      u.hash = ''
      return u.href
    } catch (e) { return '' }
  }
  function downloadUrl(data) {
    var rel = (data && typeof data.download === 'string' && data.download) ? data.download : 'update.apk'
    try { return new URL(rel, state.url || manifestUrl()).href } catch (e) { return '' }
  }
  function dismissed() {
    return snoozedCode ? String(snoozedCode) : ''
  }
  function remember(code) {
    snoozedCode = Number(code) || 0
  }
  function removeBanner() {
    var old = document.getElementById('shore-update-banner')
    if (old && old.parentNode) old.parentNode.removeChild(old)
  }
  function removeSheet() {
    var old = document.getElementById('shore-update-sheet')
    if (old && old.parentNode) old.parentNode.removeChild(old)
  }
  function attemptOpen(url) {
    if (window.anNative && typeof window.anNative.openUrl === 'function') {
      try { window.anNative.openUrl(url); return 'bridge' } catch (e) { /* 退回下面 */ }
    }
    try { location.href = url; return 'location' } catch (e) { return 'none' }
  }
  // 点了「更新」后马上给一个可操作的兜底层：即使系统浏览器没被拉起，也能复制链接或长按链接打开。
  function showSheet(data, url) {
    removeSheet()
    var sheet = document.createElement('div')
    sheet.id = 'shore-update-sheet'
    sheet.style.cssText = [
      'position:fixed', 'inset:0', 'z-index:2147483001', 'box-sizing:border-box',
      'display:flex', 'align-items:center', 'justify-content:center', 'padding:18px',
      'background:rgba(0,0,0,.55)', 'font:15px/1.65 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif'
    ].join(';')
    var card = document.createElement('div')
    card.style.cssText = 'width:100%;max-width:430px;background:#fff;color:#10343a;border-radius:18px;padding:18px;box-sizing:border-box;box-shadow:0 18px 60px rgba(0,0,0,.35)'
    var title = document.createElement('div')
    title.textContent = '更新到 v' + (data.versionName || '')
    title.style.cssText = 'font-size:19px;font-weight:700;margin-bottom:6px'
    var tip = document.createElement('div')
    tip.style.cssText = 'color:#48646a;font-size:14px;margin-bottom:12px'
    tip.textContent = '正在尝试用系统浏览器打开下载。若没有弹出浏览器，请用下面的链接：在手机系统浏览器打开，或长按链接选「在浏览器中打开」。'
    var link = document.createElement('a')
    link.href = url
    link.target = '_blank'
    link.rel = 'noopener'
    link.textContent = url
    link.style.cssText = 'display:block;box-sizing:border-box;width:100%;padding:10px 12px;border:1px solid #b9d4d8;border-radius:12px;background:#f3f9fa;color:#0b5a66;font:13px/1.5 ui-monospace,Consolas,monospace;word-break:break-all;margin-bottom:12px;user-select:all;-webkit-user-select:all'
    var openBtn = document.createElement('button')
    openBtn.type = 'button'
    openBtn.textContent = '用系统浏览器下载'
    openBtn.style.cssText = 'display:block;width:100%;box-sizing:border-box;min-height:46px;padding:10px 14px;border:0;border-radius:12px;background:#0b6669;color:#fff;font-family:inherit;font-size:16px;line-height:1.4;font-weight:600;margin-bottom:10px;cursor:pointer;touch-action:manipulation;pointer-events:auto'
    openBtn.onclick = function () { attemptOpen(url) }
    var copyBtn = document.createElement('button')
    copyBtn.type = 'button'
    copyBtn.textContent = '复制下载链接'
    copyBtn.style.cssText = 'display:block;width:100%;box-sizing:border-box;min-height:46px;padding:10px 14px;border:1px solid #b9d4d8;border-radius:12px;background:#fff;color:#0b5a66;font-family:inherit;font-size:16px;line-height:1.4;font-weight:600;margin-bottom:10px;cursor:pointer;touch-action:manipulation;pointer-events:auto'
    copyBtn.onclick = function () {
      var ok = false
      try {
        var range = document.createRange && document.createRange()
        if (range && window.getSelection) { range.selectNodeContents(link); var sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range) }
        else { var input = document.createElement('input'); input.value = url; document.body.appendChild(input); input.select(); ok = document.execCommand('copy'); input.remove() }
      } catch (e) { ok = false }
      try { if (!ok && document.execCommand) ok = document.execCommand('copy') } catch (e) { ok = false }
      copyBtn.textContent = ok ? '已复制，去系统浏览器粘贴打开' : '请长按上面的链接手动复制'
    }
    var closeBtn = document.createElement('button')
    closeBtn.type = 'button'
    closeBtn.textContent = '关闭'
    closeBtn.style.cssText = 'display:block;width:100%;box-sizing:border-box;min-height:42px;padding:8px 14px;border:0;border-radius:12px;background:transparent;color:#6f858a;font-family:inherit;font-size:15px;line-height:1.4;cursor:pointer;touch-action:manipulation;pointer-events:auto'
    closeBtn.onclick = removeSheet
    var bridgeNote = document.createElement('div')
    var hasBridge = !!(window.anNative && typeof window.anNative.openUrl === 'function')
    bridgeNote.textContent = '当前壳：' + (hasBridge ? '有原生桥（anNative.openUrl）' : '没有原生桥，使用页面打开')
    bridgeNote.style.cssText = 'color:#8a9b9e;font-size:12px;margin:0 0 8px'
    card.appendChild(title)
    card.appendChild(tip)
    card.appendChild(link)
    card.appendChild(openBtn)
    card.appendChild(copyBtn)
    card.appendChild(closeBtn)
    card.appendChild(bridgeNote)
    sheet.appendChild(card)
    ;(document.body || document.documentElement).appendChild(sheet)
  }
  function showBanner(data) {
    removeBanner()
    var bar = document.createElement('div')
    bar.id = 'shore-update-banner'
    bar.setAttribute('role', 'status')
    bar.style.cssText = [
      'position:fixed', 'left:0', 'right:0', 'top:0', 'z-index:2147483000',
      'box-sizing:border-box', 'display:flex', 'align-items:center', 'gap:10px',
      'padding:calc(env(safe-area-inset-top, 0px) + 10px) 12px 10px',
      'background:#0b6669', 'color:#fff', 'font:14px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif',
      'box-shadow:0 3px 14px rgba(0,0,0,.22)'
    ].join(';')
    var text = document.createElement('div')
    text.style.cssText = 'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap'
    text.textContent = '发现新版本 v' + (data.versionName || '') + (data.notes ? ' · ' + data.notes : '')
    var later = document.createElement('button')
    later.type = 'button'
    later.textContent = '稍后'
    later.style.cssText = 'border:0;background:rgba(255,255,255,.16);color:#fff;border-radius:10px;padding:8px 10px;font:inherit;flex-shrink:0'
    later.onclick = function () { remember(data.versionCode); bar.remove() }
    var go = document.createElement('button')
    go.type = 'button'
    go.textContent = '更新'
    go.style.cssText = 'border:0;background:#fff;color:#0b4f52;border-radius:10px;padding:8px 14px;font:inherit;font-weight:600;flex-shrink:0'
    go.onclick = function () {
      var url = downloadUrl(data)
      if (!url) return
      showSheet(data, url)
      attemptOpen(url)
    }
    bar.appendChild(text)
    bar.appendChild(later)
    bar.appendChild(go)
    ;(document.body || document.documentElement).appendChild(bar)
  }
  function eligible(data) {
    if (!data || typeof data !== 'object') return false
    var code = Number(data.versionCode)
    if (!isFinite(code) || code <= 0) return false
    if (dismissed() === String(code)) return false
    return true
  }
  function check() {
    if (nativeUpdater()) { removeBanner(); return }
    if (!isPhone()) return
    var url = manifestUrl()
    if (!url) return
    state.url = url
    try {
      fetch(url, { cache: 'no-store', headers: { 'Accept': 'application/json' } })
        .then(function (r) { return r.ok ? r.json() : null })
        .then(function (data) {
          if (!data || nativeUpdater()) return
          state.data = data
          if (eligible(data)) showBanner(data)
        })
        .catch(function () { /* 离线/没有更新接口：安静地什么都不做 */ })
    } catch (e) { /* 老 WebView 没有 fetch：不启用提示 */ }
  }
  function start() {
    check()
    if (state.timer) clearInterval(state.timer)
    state.timer = setInterval(check, 5 * 60 * 1000)
  }
  window.__shoreUpdate = { check: check, manifestUrl: manifestUrl, downloadUrl: downloadUrl, eligible: eligible, showSheet: showSheet }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start)
  else start()
  document.addEventListener('visibilitychange', function () { if (!document.hidden) check() })
  window.addEventListener('online', check)
})();
