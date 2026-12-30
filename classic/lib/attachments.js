/*
 * 岸附件发送
 *
 * 选中的文件先只存在浏览器内存里，用户确认后才上传。上传使用 XHR，
 * 因为移动端需要看到进度并且可以在连接慢时主动取消。成功上传后仍然
 * 通过 outbox 的 deliver() 递交给 World，发件箱拒绝时保留文件路径和重试。
 *
 * This file is injected into page.html's single IIFE. It intentionally uses
 * the surrounding page helpers (toast, withWorld, deliver, appendDraft).
 */
(function () {
  'use strict';

  var MAX_FILE_BYTES = 20 * 1024 * 1024;
  var MAX_PHOTO_BYTES = 48 * 1024 * 1024;
  var MAX_EDGE = 1600;
  var current = null;
  var queuedPhotos = [];

  function humanBytes(size) {
    var n = Number(size) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
    if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(n < 10 * 1024 * 1024 ? 1 : 0) + ' MB';
    return (n / (1024 * 1024 * 1024)).toFixed(1) + ' GB';
  }

  function imageFile(file) {
    return Boolean(file && ((file.type && file.type.indexOf('image/') === 0) ||
      /.(jpe?g|png|gif|webp|bmp|heic|heif)$/i.test(file.name || '')));
  }

  function setBusy(on) {
    ['photo-btn', 'camera-btn', 'file-btn'].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) el.classList.toggle('busy', Boolean(on));
    });
  }

  function create(tag, className, text) {
    var el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  function safeError(error, fallback) {
    var text = error && (error.message || error.name);
    return String(text || fallback || '上传失败').slice(0, 180);
  }

  function canceledError() {
    var error = new Error('已取消上传');
    error.canceled = true;
    return error;
  }

  function makeReview(file, kind, triggerId) {
    var isPhoto = kind === 'photo';
    var task = {
      file: file,
      kind: kind,
      phase: 'review',
      canceled: false,
      objectUrl: null,
      xhr: null,
      path: '',
      sentText: '',
      resultName: file.name || (isPhoto ? '照片.jpg' : '文件'),
      retryUpload: false,
      uploadStarted: false,
      draftSaved: false,
      dom: {}
    };

    var overlay = create('div', 'attachment-review');
    overlay.id = 'attachment-review';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'attachment-review-title');
    var card = create('div', 'attachment-card');
    var head = create('div', 'attachment-head');
    var title = create('h2', '', isPhoto ? '发送照片' : '发送文件');
    title.id = 'attachment-review-title';
    var close = create('button', 'attachment-x', '×');
    close.type = 'button';
    close.setAttribute('aria-label', '关闭附件预览');
    head.appendChild(title);
    head.appendChild(close);
    var preview = create('div', 'attachment-preview');
    var meta = create('div', 'attachment-meta');
    var name = create('div', 'attachment-name', file.name || (isPhoto ? '相机照片' : '未命名文件'));
    name.title = file.name || '';
    var detail = create('div', 'attachment-detail',
      humanBytes(file.size) + (file.type ? ' · ' + file.type : '') + (isPhoto ? ' · 将压缩为 JPEG' : ''));
    meta.appendChild(name);
    meta.appendChild(detail);
    var status = create('div', 'attachment-status');
    status.setAttribute('aria-live', 'polite');
    var progress = document.createElement('progress');
    progress.className = 'attachment-progress';
    progress.max = 100;
    progress.value = 0;
    progress.hidden = true;
    var actions = create('div', 'attachment-actions');
    var cancel = create('button', 'attachment-cancel', '取消');
    cancel.type = 'button';
    var confirm = create('button', 'attachment-confirm', isPhoto ? '上传并发送' : '上传并发送');
    confirm.type = 'button';
    actions.appendChild(cancel);
    actions.appendChild(confirm);
    card.appendChild(head);
    card.appendChild(preview);
    card.appendChild(meta);
    card.appendChild(status);
    card.appendChild(progress);
    card.appendChild(actions);
    overlay.appendChild(card);
    document.body.appendChild(overlay);

    task.dom.overlay = overlay;
    task.dom.preview = preview;
    task.dom.status = status;
    task.dom.progress = progress;
    task.dom.cancel = cancel;
    task.dom.confirm = confirm;
    task.objectUrl = URL.createObjectURL(file);

    if (isPhoto) {
      var image = create('img', '', '');
      image.src = task.objectUrl;
      image.alt = '待发送的照片预览';
      image.addEventListener('error', function () {
        image.hidden = true;
        preview.appendChild(create('div', 'attachment-file-icon', '🖼️'));
        setStatus(task, '照片预览不可用，确认后仍会尝试处理');
      });
      preview.appendChild(image);
      task.dom.image = image;
    } else {
      preview.appendChild(create('div', 'attachment-file-icon', '📎'));
    }

    function onClose() {
      if (task.phase === 'uploading' || task.phase === 'preparing') {
        cancelUpload(task);
        return;
      }
      closeTask(task);
    }
    close.addEventListener('click', onClose);
    overlay.addEventListener('click', function (event) {
      if (event.target === overlay) onClose();
    });
    function onKey(event) {
      if (event.key === 'Escape') onClose();
    }
    document.addEventListener('keydown', onKey);
    task.dom.onKey = onKey;

    cancel.addEventListener('click', function () {
      if (task.phase === 'review') {
        closeTask(task);
      } else if (task.phase === 'uploading' || task.phase === 'preparing') {
        cancelUpload(task);
      } else {
        closeTask(task);
      }
    });
    confirm.addEventListener('click', function () {
      if (task.phase === 'review' || task.phase === 'failed' || task.phase === 'canceled') {
        startUpload(task);
      } else if (task.phase === 'uploaded') {
        deliverUploaded(task);
      } else if (task.phase === 'not-delivered') {
        deliverUploaded(task);
      }
    });

    task.dom.previewImage = task.dom.image;
    task.dom.trigger = document.getElementById(triggerId || (kind === 'photo' ? 'photo-btn' : 'file-btn'));
    current = task;
    setBusy(true);
    setStatus(task, isPhoto ? '确认后才会上传照片' : '确认后才会上传文件');
    confirm.focus();
    return task;
  }

  function setStatus(task, text) {
    if (!task || !task.dom.status) return;
    task.dom.status.textContent = text || '';
  }

  function closeTask(task) {
    if (!task || task.phase === 'closed') return;
    if (task.phase === 'not-delivered' && task.sentText && !task.draftSaved) {
      try {
        appendDraft(task.sentText);
        task.draftSaved = true;
        toast('未发送的附件消息已保留到草稿');
      } catch (error) {
        setStatus(task, '消息还没发送，也没能保存进草稿：' + safeError(error));
        return;
      }
    }
    task.phase = 'closed';
    task.canceled = true;
    if (task.xhr) {
      try { task.xhr.abort(); } catch (e) {}
      task.xhr = null;
    }
    if (task.objectUrl) {
      try { URL.revokeObjectURL(task.objectUrl); } catch (e) {}
      task.objectUrl = null;
    }
    if (task.dom && task.dom.onKey) document.removeEventListener('keydown', task.dom.onKey);
    if (task.dom && task.dom.overlay && task.dom.overlay.parentNode) task.dom.overlay.parentNode.removeChild(task.dom.overlay);
    setBusy(false);
    if (current === task) current = null;
    if (queuedPhotos.length) {
      var nxt = queuedPhotos.shift();
      setTimeout(function () { choose(nxt.file, nxt.kind, nxt.triggerId); }, 60);
      return;
    }
    var returnFocus = task.draftSaved ? document.getElementById('input') : task.dom && task.dom.trigger;
    if (returnFocus && typeof returnFocus.focus === 'function') returnFocus.focus();
  }

  function cancelUpload(task) {
    if (!task || task.phase === 'closed') return;
    task.canceled = true;
    if (task.xhr) {
      task.phase = 'canceling';
      try { task.xhr.abort(); } catch (e) {}
    } else {
      task.phase = 'canceled';
      setStatus(task, '已取消，文件没有上传');
      task.dom.confirm.disabled = false;
      task.dom.confirm.textContent = '重新上传';
      task.dom.cancel.textContent = '关闭';
    }
  }

  function failTask(task, error) {
    if (!task || task.phase === 'closed') return;
    if (error && error.canceled) {
      task.phase = 'canceled';
      setStatus(task, task.uploadStarted
        ? '已取消等待。服务器可能已保存文件，但消息没有自动递交；重试可能产生重复文件'
        : '已取消，文件没有上传');
      task.dom.progress.hidden = true;
      task.dom.confirm.disabled = false;
      task.dom.confirm.textContent = '重新上传';
      task.dom.cancel.textContent = '关闭';
      return;
    }
    task.phase = 'failed';
    task.dom.progress.hidden = true;
    task.dom.confirm.disabled = false;
    task.dom.confirm.textContent = '重试上传';
    task.dom.cancel.textContent = '关闭';
    setStatus(task, (error && error.uncertain ? '上传状态未知：服务器可能已保存文件，消息没有递交。' : '上传失败：')
      + safeError(error, '暂时无法连接') + (error && error.uncertain ? '。重试可能产生重复文件' : '。可以重试'));
  }

  function compressPhoto(file, task) {
    return new Promise(function (resolve, reject) {
      if (task.canceled) return reject(canceledError());
      var source = task.objectUrl || URL.createObjectURL(file);
      var ownUrl = !task.objectUrl;
      var image = new Image();
      var finished = false;
      function done(error, value) {
        if (finished) return;
        finished = true;
        if (ownUrl) {
          try { URL.revokeObjectURL(source); } catch (e) {}
        }
        if (error) reject(error); else resolve(value);
      }
      image.onload = function () {
        if (task.canceled) return done(canceledError());
        var width = Number(image.naturalWidth || image.width) || 1;
        var height = Number(image.naturalHeight || image.height) || 1;
        var scale = Math.min(1, MAX_EDGE / Math.max(width, height));
        var canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(width * scale));
        canvas.height = Math.max(1, Math.round(height * scale));
        var context = canvas.getContext('2d');
        if (!context) return done(new Error('手机不支持图片处理'));
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        canvas.toBlob(function (blob) {
          if (!blob) return done(new Error('照片处理失败'));
          if (task.canceled) return done(canceledError());
          done(null, blob);
        }, 'image/jpeg', 0.82);
      };
      image.onerror = function () { done(new Error('这张照片无法读取')); };
      image.src = source;
    });
  }

  function parseResponse(xhr) {
    var text = xhr.responseText || '';
    var value;
    try { value = text ? JSON.parse(text) : {}; } catch (error) { throw new Error('服务器回包不是 JSON'); }
    if (xhr.status < 200 || xhr.status >= 300) {
      throw new Error((value && value.error) || ('HTTP ' + xhr.status));
    }
    if (!value || !value.path) throw new Error((value && value.error) || '服务器没有返回文件位置');
    return value;
  }

  function upload(task, body, path, contentType) {
    return new Promise(function (resolve, reject) {
      if (task.canceled) return reject(canceledError());
      var xhr = new XMLHttpRequest();
      task.xhr = xhr;
      xhr.open('POST', withWorld(path), true);
      xhr.setRequestHeader('content-type', contentType || 'application/octet-stream');
      xhr.upload.onprogress = function (event) {
        if (!event.lengthComputable || task.canceled) return;
        var percent = Math.max(1, Math.min(99, Math.round(event.loaded / event.total * 100)));
        task.dom.progress.hidden = false;
        task.dom.progress.value = percent;
        setStatus(task, '正在上传 ' + percent + '%');
      };
      xhr.onload = function () {
        task.xhr = null;
        if (task.canceled) return reject(canceledError());
        try { resolve(parseResponse(xhr)); } catch (error) { reject(error); }
      };
      xhr.onerror = function () {
        task.xhr = null;
        var error = new Error('网络连接中断'); error.uncertain = true;
        reject(error);
      };
      xhr.ontimeout = function () {
        task.xhr = null;
        var error = new Error('上传超时'); error.uncertain = true;
        reject(error);
      };
      xhr.onabort = function () {
        task.xhr = null;
        var error = canceledError(); error.uncertain = Boolean(task.uploadStarted);
        reject(error);
      };
      try {
        xhr.send(body);
      } catch (error) {
        task.xhr = null;
        reject(error);
      }
    });
  }

  function deliveryText(task, response) {
    if (task.kind === 'photo') return '[[img:' + response.path + ']]';
    return '[文件] ' + (response.name || task.resultName || task.file.name || '文件') + '，在 ' + response.path;
  }

  function deliverUploaded(task) {
    if (!task || !task.sentText) return false;
    var accepted = false;
    try { accepted = deliver(task.sentText); } catch (error) {
      setStatus(task, '消息未递进：' + safeError(error, '发件箱暂时不可用'));
      return false;
    }
    if (!accepted) {
      task.phase = 'not-delivered';
      task.dom.confirm.disabled = false;
      task.dom.confirm.textContent = '再试一次';
      task.dom.cancel.textContent = '关闭';
      setStatus(task, '文件已上传，但消息尚未放进发件箱。稍后可再试');
      showDraftButton(task);
      return false;
    }
    task.phase = 'sent';
    task.dom.confirm.disabled = true;
    task.dom.confirm.textContent = '已放入发件箱';
    task.dom.cancel.textContent = '完成';
    setStatus(task, '已放入发件箱，正在等待 World 回执');
    return true;
  }

  function showDraftButton(task) {
    if (!task || task.dom.draft) return;
    var button = create('button', 'attachment-draft', '放进草稿');
    button.type = 'button';
    button.addEventListener('click', function () {
      if (!task.sentText) return;
      try {
        appendDraft(task.sentText);
        task.draftSaved = true;
        setStatus(task, '已放进草稿，可回聊天页编辑后发送');
        button.disabled = true;
      } catch (error) {
        setStatus(task, '放草稿失败：' + safeError(error, '本机存储不可用'));
      }
    });
    task.dom.draft = button;
    task.dom.actions = task.dom.actions || task.dom.confirm.parentNode;
    task.dom.actions.insertBefore(button, task.dom.cancel);
  }

  function startUpload(task) {
    if (!task || task.phase === 'uploading' || task.phase === 'preparing' || task.phase === 'closed') return;
    task.canceled = false;
    task.phase = 'preparing';
    task.dom.confirm.disabled = true;
    task.dom.cancel.disabled = false;
    task.dom.confirm.textContent = '准备中…';
    task.dom.progress.hidden = false;
    task.dom.progress.value = 0;
    setStatus(task, task.kind === 'photo' ? '正在处理照片…' : '正在准备上传…');
    var bodyPromise = task.kind === 'photo' ? compressPhoto(task.file, task) : Promise.resolve(task.file);
    bodyPromise.then(function (body) {
      if (task.canceled) throw canceledError();
      task.phase = 'uploading';
      task.uploadStarted = true;
      task.dom.confirm.textContent = '上传中…';
      setStatus(task, '正在上传 0%');
      var path = task.kind === 'photo' ? 'photo' : 'upload?name=' + encodeURIComponent(task.file.name || 'file.bin');
      return upload(task, body, path, task.kind === 'photo' ? 'image/jpeg' : (task.file.type || 'application/octet-stream'));
    }).then(function (response) {
      if (task.canceled) throw canceledError();
      task.path = response.path;
      task.resultName = response.name || task.resultName;
      task.sentText = deliveryText(task, response);
      task.phase = 'uploaded';
      task.dom.progress.hidden = true;
      task.dom.confirm.disabled = false;
      task.dom.confirm.textContent = '递进消息';
      task.dom.cancel.textContent = '关闭';
      setStatus(task, '上传完成，准备把文件递进 World');
      deliverUploaded(task);
    }).catch(function (error) {
      failTask(task, error);
    });
  }

  function choose(file, kind, triggerId) {
    if (!file) return;
    if (kind === 'file' && file.size > MAX_FILE_BYTES) {
      toast('这个太大了（上限 20 MB）');
      return;
    }
    if (kind === 'photo' && file.size > MAX_PHOTO_BYTES) {
      toast('原照片太大了（上限 48 MB）');
      return;
    }
    if (current && current.phase !== 'closed') {
      toast('先处理当前附件');
      return;
    }
    makeReview(file, kind, triggerId);
  }

  // 与旧页面保持兼容，表情之外的图片入口统一走预览确认。
  window.sendPhoto = function (file) { choose(file, 'photo', 'photo-btn'); };

  function bindInput(buttonId, inputId, kind) {
    var button = document.getElementById(buttonId);
    var picker = document.getElementById(inputId);
    if (!button || !picker) return;
    button.addEventListener('click', function () {
      if (current && current.phase !== 'closed') {
        toast('先处理当前附件');
        return;
      }
      picker.value = '';
      picker.click();
    });
    picker.addEventListener('change', function () {
      var files = picker.files ? Array.prototype.slice.call(picker.files) : [];
      picker.value = '';
      if (!files.length) return;
      // 多选照片（或文件）：第一张先走原来的确认流程，其余拍在队里，等这张关掉自动接上
      for (var qi = 1; qi < files.length; qi++) queuedPhotos.push({ file: files[qi], kind: kind, triggerId: buttonId });
      choose(files[0], kind, buttonId);
    });
  }

  bindInput('photo-btn', 'photo-file', 'photo');
  bindInput('camera-btn', 'camera-file', 'photo');
  bindInput('file-btn', 'any-file', 'file');
}());

/*
 * 微信 / QQ 分享给岸的文件（新版岸 APK 才有 anNative.sharedFile / sendShared / sharedDone）
 * 在微信/QQ 里点文件的「用其他应用打开」或「分享」，选「岸·潮生」；
 * 页面轮询到待发文件后问一声，确认后由原生把 content:// 的字节 POST 到 upload，再照常 deliver 给她。
 */
(function () {
  'use strict';
  var nat = window.anNative;
  if (!nat || typeof nat.sharedFile !== 'function' || typeof nat.sendShared !== 'function') return;
  var dismissed = '';
  var active = false;
  var overlay = null;

  function fmtSize(bytes) {
    var n = Number(bytes);
    if (!(n >= 0)) return '';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
    return (n / (1024 * 1024)).toFixed(1) + ' MB';
  }
  function parse(raw) { try { return JSON.parse(raw); } catch (e) { return null; } }
  function el(tag, style, text) {
    var e = document.createElement(tag);
    if (style) e.style.cssText = style;
    if (text != null) e.textContent = text;
    return e;
  }
  function close() {
    if (overlay && overlay.parentNode) overlay.parentNode.removeChild(overlay);
    overlay = null;
    active = false;
  }
  function tellNativeDone() { try { if (nat.sharedDone) nat.sharedDone(); } catch (e) { } }

  function ask(info) {
    active = true;
    overlay = el('div', 'position:fixed;inset:0;z-index:99999;background:rgba(10,20,30,.45);display:flex;align-items:center;justify-content:center;padding:20px');
    var card = el('div', 'background:#fff;color:#12171c;border-radius:16px;max-width:340px;width:100%;padding:18px 18px 14px;box-shadow:0 12px 40px rgba(0,0,0,.25);font:15px/1.5 system-ui,sans-serif;text-align:left');
    card.appendChild(el('div', 'font-weight:600;font-size:17px;margin-bottom:8px', '收到文件，要发给鲸鲸吗'));
    card.appendChild(el('div', 'word-break:break-all', info.name || '文件'));
    var meta = fmtSize(info.size);
    card.appendChild(el('div', 'color:#78868f;font-size:12px;margin-top:2px', (meta ? meta + ' · ' : '') + '先传到电脑上的岸，再递给她'));
    var status = el('div', 'color:#78868f;font-size:13px;margin-top:10px;min-height:18px', '');
    card.appendChild(status);
    var row = el('div', 'display:flex;gap:10px;justify-content:flex-end;margin-top:14px');
    var cancel = el('button', 'border:0;background:#eef3f6;color:#12171c;border-radius:10px;padding:10px 16px;font:inherit', '取消');
    var ok = el('button', 'border:0;background:#b9542f;color:#fff;border-radius:10px;padding:10px 16px;font:inherit', '发送');
    cancel.type = 'button';
    ok.type = 'button';
    row.appendChild(cancel);
    row.appendChild(ok);
    card.appendChild(row);
    overlay.appendChild(card);
    document.body.appendChild(overlay);

    cancel.addEventListener('click', function () {
      if (ok.disabled) return;
      dismissed = info.uri || '';
      tellNativeDone();
      close();
    });
    ok.addEventListener('click', function () {
      if (ok.disabled) return;
      ok.disabled = true;
      cancel.disabled = true;
      var url;
      try {
        url = new URL('upload?name=' + encodeURIComponent(info.name || 'file.bin'), location.href).href;
      } catch (e) {
        status.textContent = '这个页面地址不对，传不了';
        ok.disabled = false;
        cancel.disabled = false;
        return;
      }
      status.textContent = '正在上传…';
      setTimeout(function () {
        var res = parse(String(nat.sendShared(url) || ''));
        if (res && res.path) {
          var accepted = false;
          try {
            accepted = deliver('[文件] ' + (res.name || info.name || '文件') + '，在 ' + res.path);
          } catch (e) { accepted = false; }
          if (accepted === false) {
            status.textContent = '传上去了，但消息没放进发件箱，稍后再试';
            ok.disabled = false;
            cancel.disabled = false;
            return;
          }
          tellNativeDone();
          close();
          try { toast('文件已递给她'); } catch (e) { }
        } else {
          status.textContent = '没发出去：' + ((res && res.error) || '上传失败');
          ok.disabled = false;
          cancel.disabled = false;
        }
      }, 30);
    });
  }

  setInterval(function () {
    if (active) return;
    var raw = '';
    try { raw = String(nat.sharedFile() || ''); } catch (e) { return; }
    if (!raw) { dismissed = ''; return; }
    var info = parse(raw);
    if (!info || !info.uri || info.uri === dismissed) return;
    ask(info);
  }, 1500);
})();

/*
 * 微信 / QQ 分享进来的文字或链接：不用确认，直接放进输入框（可再改）。
 * 需要 0.10.9+ 的岸 APK（anNative.sharedText）。
 */
(function () {
  'use strict';
  var nat = window.anNative;
  if (!nat || typeof nat.sharedText !== 'function') return;
  setInterval(function () {
    var t = '';
    try { t = String(nat.sharedText() || ''); } catch (e) { return; }
    if (!t) return;
    if (t.length > 2000) t = t.slice(0, 2000);
    try {
      input.value = input.value ? (input.value + ' ' + t) : t;
      input.dispatchEvent(new Event('input'));
      input.focus();
      toast('分享的内容已放进输入框');
    } catch (e) { }
  }, 1500);
})();

/*
 * 电脑浏览器：把文件/图片拖进窗口，或者 Ctrl+V 贴一张图，直接走「发文件 / 发照片」。
 */
(function () {
  'use strict';
  function sendPicked(file) {
    if (!file) return;
    var picker = document.getElementById('any-file');
    if (!picker) return;
    try {
      var dt = new DataTransfer();
      dt.items.add(file);
      picker.files = dt.files;
      picker.dispatchEvent(new Event('change'));
    } catch (e) { toast('这个浏览器拖不进来，请用 📎'); }
  }
  document.addEventListener('dragover', function (e) { e.preventDefault(); });
  document.addEventListener('drop', function (e) {
    if (!e.dataTransfer || !e.dataTransfer.files || !e.dataTransfer.files.length) return;
    e.preventDefault();
    sendPicked(e.dataTransfer.files[0]);
  });
  document.addEventListener('paste', function (e) {
    var items = (e.clipboardData && e.clipboardData.items) || [];
    for (var i = 0; i < items.length; i++) {
      if (items[i].kind === 'file') {
        var f = items[i].getAsFile();
        if (f) { e.preventDefault(); sendPicked(f); return; }
      }
    }
  });
})();

/*
 * 连接体检：向电脑上的「岸桥主机」状态口（:18890）问一句；
 * 直连时安静（角落提示 4 秒后收起），有问题或中继时显示状态条 + 「重连」。
 * 电脑可能有多个地址（局域网 / Tailscale / 虚拟网），逐个试，哪个通记哪个。
 */
(function () {
  'use strict';
  var hostIps = [];
  var hostIp = '';
  var bar = null;
  var lastKind = '', lastText = '', okTimer = 0;

  function makeBar() {
    if (bar) return bar;
    bar = document.createElement('div');
    bar.id = 'link-bar';
    bar.style.cssText = 'position:fixed;left:50%;top:calc(env(safe-area-inset-top,0px) + 8px);transform:translateX(-50%);z-index:9996;display:none;align-items:center;gap:8px;max-width:92%;padding:7px 12px;border-radius:999px;font:12.5px/1.4 system-ui,sans-serif;box-shadow:0 4px 18px rgba(0,0,0,.18);white-space:nowrap';
    document.body.appendChild(bar);
    return bar;
  }
  function show(kind, text, withBtn) {
    if (kind === lastKind && text === lastText) return;
    lastKind = kind; lastText = text;
    var b = makeBar();
    b.style.display = 'flex';
    b.style.background = kind === 'ok' ? '#e6f4ec' : kind === 'warn' ? '#fff4dc' : '#fdecec';
    b.style.color = kind === 'ok' ? '#135f3f' : kind === 'warn' ? '#7a5312' : '#8c2e22';
    b.textContent = '';
    var dot = document.createElement('span');
    dot.style.cssText = 'width:8px;height:8px;border-radius:50%;flex:none;background:' + (kind === 'ok' ? '#1f9d63' : kind === 'warn' ? '#d9921e' : '#d04a37');
    var tx = document.createElement('span');
    tx.textContent = text;
    tx.style.overflow = 'hidden'; tx.style.textOverflow = 'ellipsis';
    b.appendChild(dot); b.appendChild(tx);
    if (withBtn) {
      var btn = document.createElement('button');
      btn.type = 'button'; btn.textContent = '重连';
      btn.style.cssText = 'border:0;border-radius:999px;padding:4px 10px;font:inherit;background:rgba(0,0,0,.08);color:inherit';
      btn.onclick = function (ev) { ev.stopPropagation(); reconnect(); };
      b.appendChild(btn);
    }
    clearTimeout(okTimer);
    if (kind === 'ok') okTimer = setTimeout(function () { if (bar) bar.style.display = 'none'; }, 4000);
  }
  function probeLan() {
    return fetch('settings', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (j) {
      var urls = (j && j.urls) || [];
      // 先试手机本机的 18890：新版 APK 把它转发到电脑上的岸桥主机状态口（走 127.0.0.1 隧道的端口转发，
      // 跨网也能到；旧写法直连电脑 IP:18890 在无 TUN 模式下根本走不出手机）。旧 APK 没有这条转发，会立刻被拒再试后面的。
      var seen = { '127.0.0.1': 1 };
      hostIps = ['127.0.0.1'];
      for (var i = 0; i < urls.length; i++) {
        try {
          var u = new URL(urls[i], location.href);
          var h = u.hostname;
          if (h && h !== '127.0.0.1' && h !== 'localhost' && !seen[h]) { seen[h] = 1; hostIps.push(h); }
        } catch (e) { }
      }
      return hostIps;
    });
  }
  function fetchStatus(ip, ms) {
    return new Promise(function (resolve, reject) {
      var ctl = new AbortController();
      var to = setTimeout(function () { ctl.abort(); }, ms || 3500);
      fetch('http://' + ip + ':18890/status', { signal: ctl.signal, cache: 'no-store' })
        .then(function (r) { return r.json(); })
        .then(function (j) { clearTimeout(to); resolve(j); }, function (e) { clearTimeout(to); reject(e); });
    });
  }
  function poll() {
    if (!hostIps.length) { probeLan().then(poll).catch(function () { }); return; }
    var list = hostIps.slice();
    var i = 0;
    function next() {
      if (i >= list.length) {
        lastKind = '';
        show('bad', '连不上电脑上的岸桥主机（电脑/主机没开，或没在同一个岸网络）', true);
        return;
      }
      var ip = list[i++];
      fetchStatus(ip).then(function (j) {
        hostIp = ip;
        if (j && j.p2p) {
          var s = String(j.status || '');
          var m = s.match(/[0-9.]+\s*ms/);
          var t = s.match(/(udp6?|tcp6?|wss?|[a-z0-9]+)\s*·/i);
          show('ok', '已直连电脑' + (t ? ' · ' + t[1] : '') + (m ? ' · ' + m[0].replace(/\s+/g, '') : ''), false);
        } else if (j && j.core) {
          show('warn', '电脑端在等连接：' + (j.status || '中继/等待') + '（中继时不快）', true);
        } else {
          show('bad', '岸桥主机的连接核心没在跑（电脑上打开岸桥主机）', true);
        }
      }, function () { next(); });
    }
    next();
  }
  function reconnect() {
    if (!hostIp) { poll(); return; }
    lastKind = ''; show('warn', '正在请岸桥主机重连…', false);
    var ctl = new AbortController();
    var to = setTimeout(function () { ctl.abort(); }, 5000);
    fetch('http://' + hostIp + ':18890/reconnect', { method: 'POST', signal: ctl.signal })
      .then(function () { clearTimeout(to); lastKind = ''; show('warn', '重连已发出，等几秒…', false); setTimeout(poll, 3000); })
      .catch(function () { clearTimeout(to); lastKind = ''; show('bad', '重连请求没送到岸桥主机（主机没开？）', true); });
  }
  probeLan().then(poll).catch(function () { });
  setInterval(function () { if (!hostIps.length) probeLan().then(poll).catch(function () { }); else poll(); }, 8000);
})();
