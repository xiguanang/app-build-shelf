const i18n = (() => {
  const defaults = {
    invalidResponse: '服务响应异常，请稍后重试',
    actionFailed: '操作失败，请重试',
    submitting: '正在提交…',
    deleting: '正在删除记录和文件…',
    logoutFailed: '退出失败，请重试',
    show: '显示',
    hide: '隐藏',
    copied: '已复制',
    manualCopy: '请手动复制已选中的内容',
    buildVersionRequiredIpa: '必填（IPA）',
    optional: '选填',
    missingIosBundleId: '此应用未配置 iOS Bundle ID，请在创建需要发布 iOS 的应用时填写。',
    uploadStarting: '开始上传…',
    uploadSaving: '正在保存…',
    uploadProgress: '正在上传 {percent}%',
    uploadUncertain: '连接中断，结果可能已保存。请先查看应用发布记录，再手动重试。',
    uploadSuccess: '发布成功',
    uploadFailed: '上传失败，请检查记录后手动重试',
    iconUploading: '正在上传图标…',
    iconSaved: '应用图标已更新',
    iconRemoved: '已恢复默认图标',
    iconRemoving: '正在移除图标…',
    iconInvalidType: '仅支持 PNG、WebP 或 JPEG 格式图片',
    iconTooLarge: '图标文件不能超过 2 MiB',
    iconSelected: '已选择：{name}',
    iconPasted: '已粘贴剪贴板图片',
    iconUploadFailedAfterCreate: '应用已创建，但图标上传失败：{message}；请在应用设置中重新上传。',
  };
  try {
    const raw = document.querySelector('script[data-i18n]')?.dataset.i18n;
    return raw ? { ...defaults, ...JSON.parse(raw) } : defaults;
  } catch {
    return defaults;
  }
})();

const basePath = document.querySelector('script[data-base-path]')?.dataset.basePath || '';
const withBase = path => (basePath ? `${basePath}${path}` : path);

async function jsonRequest(url, body, method = 'POST') {
  const response = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  let result;
  try { result = await response.json(); } catch { throw new Error(i18n.invalidResponse); }
  if (!response.ok) throw new Error(result.error?.message || i18n.actionFailed);
  return result;
}

function serializeForm(form) {
  const payload = Object.fromEntries(new FormData(form));
  // 显式序列化复选框状态，确保取消勾选也能向服务端提交 false。
  for (const box of form.querySelectorAll('input[type=checkbox][name]')) {
    payload[box.name] = box.checked;
  }
  return payload;
}

// 首次安装向导自动识别并预填当前浏览器访问源，便于零环境变量完成初始化。
for (const input of document.querySelectorAll('input[data-auto-origin]')) {
  if (!input.value.trim() && /^https?:\/\//i.test(window.location.origin)) {
    input.value = window.location.origin;
  }
}

const ALLOWED_ICON_TYPES = new Set(['image/png', 'image/webp', 'image/jpeg']);
const DEFAULT_MAX_ICON_BYTES = 2 * 1024 * 1024;
const iconPickerFiles = new WeakMap();

async function uploadAppIconFile(url, file) {
  const formData = new FormData();
  formData.append('icon', file, file.name || 'icon.png');
  const response = await fetch(url, { method: 'PUT', body: formData });
  let result;
  try { result = await response.json(); } catch { throw new Error(i18n.invalidResponse); }
  if (!response.ok) throw new Error(result.error?.message || i18n.actionFailed);
  return result;
}

async function normalizeClipboardImage(file, maxBytes) {
  if (ALLOWED_ICON_TYPES.has(file.type) && file.size <= maxBytes) return file;
  if (!file.type.startsWith('image/')) throw new Error(i18n.iconInvalidType);
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error(i18n.iconInvalidType));
      el.src = objectUrl;
    });
    const side = Math.min(512, Math.max(img.naturalWidth || 512, img.naturalHeight || 512));
    const canvas = document.createElement('canvas');
    canvas.width = side;
    canvas.height = side;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error(i18n.iconInvalidType);
    const minDim = Math.min(img.naturalWidth, img.naturalHeight);
    const sx = Math.max(0, (img.naturalWidth - minDim) / 2);
    const sy = Math.max(0, (img.naturalHeight - minDim) / 2);
    ctx.drawImage(img, sx, sy, minDim, minDim, 0, 0, side, side);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error(i18n.iconInvalidType);
    if (blob.size > maxBytes) throw new Error(i18n.iconTooLarge);
    return new File([blob], 'pasted-icon.png', { type: 'image/png' });
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

function renderIconPreview(slot, src, fallbackClass, fallbackInitial) {
  const previousUrl = slot.dataset.objectUrl;
  if (previousUrl) {
    URL.revokeObjectURL(previousUrl);
    delete slot.dataset.objectUrl;
  }
  slot.textContent = '';
  const box = document.createElement('div');
  box.setAttribute('aria-hidden', 'true');
  if (src) {
    box.className = `${fallbackClass} is-image`;
    const img = document.createElement('img');
    img.src = src;
    img.alt = '';
    box.appendChild(img);
    if (src.startsWith('blob:')) slot.dataset.objectUrl = src;
  } else {
    box.className = fallbackClass;
    box.textContent = fallbackInitial;
  }
  slot.appendChild(box);
}

const iconPickers = Array.from(document.querySelectorAll('[data-icon-picker]'));
for (const picker of iconPickers) {
  const mode = picker.dataset.iconMode || 'deferred';
  const maxBytes = Number(picker.dataset.maxBytes) || DEFAULT_MAX_ICON_BYTES;
  const preview = picker.querySelector('[data-icon-preview]');
  const dropzone = picker.querySelector('[data-icon-dropzone]');
  const input = picker.querySelector('[data-icon-input]');
  const status = picker.querySelector('[data-icon-status]');
  const clearButton = picker.querySelector('[data-icon-clear]');
  const removeButton = picker.querySelector('[data-icon-remove]');
  const form = picker.closest('form');
  const nameInput = form?.querySelector('input[name="name"]');
  const isImmediate = mode === 'immediate';
  const fallbackBaseClass = isImmediate
    ? `install-avatar icon-manager-avatar avatar-tone-${picker.dataset.appTone || '0'}`
    : 'app-avatar app-avatar--picker avatar-tone-0';
  const getInitial = () => {
    if (isImmediate) return picker.dataset.appInitial || 'A';
    return Array.from((nameInput?.value || '').trim())[0] || 'A';
  };

  if (!isImmediate && nameInput && preview) {
    nameInput.addEventListener('input', () => {
      if (!iconPickerFiles.get(picker)) {
        renderIconPreview(preview, null, fallbackBaseClass, getInitial());
      }
    });
  }

  const setStatus = (message, ok = false) => {
    if (!status) return;
    status.classList.toggle('feedback--ok', ok);
    status.textContent = message;
  };

  const handleCandidate = async (rawFile, fromClipboard = false) => {
    if (!rawFile) return;
    let file;
    try {
      if (fromClipboard) {
        file = await normalizeClipboardImage(rawFile, maxBytes);
      } else {
        if (!ALLOWED_ICON_TYPES.has(rawFile.type)) throw new Error(i18n.iconInvalidType);
        if (rawFile.size > maxBytes) throw new Error(i18n.iconTooLarge);
        file = rawFile;
      }
    } catch (error) {
      if (input) input.value = '';
      setStatus(error.message, false);
      return;
    }

    if (!isImmediate) {
      iconPickerFiles.set(picker, file);
      if (preview) renderIconPreview(preview, URL.createObjectURL(file), 'app-avatar app-avatar--picker', getInitial());
      if (clearButton) clearButton.hidden = false;
      setStatus(fromClipboard ? i18n.iconPasted : i18n.iconSelected.replace('{name}', file.name || 'icon'), true);
      return;
    }

    const uploadUrl = picker.dataset.uploadUrl;
    if (!uploadUrl) return;
    if (removeButton) removeButton.disabled = true;
    if (input) input.disabled = true;
    setStatus(i18n.iconUploading, false);
    try {
      const result = await uploadAppIconFile(uploadUrl, file);
      const version = result.app?.icon_updated_at ? `?v=${encodeURIComponent(result.app.icon_updated_at)}` : `?v=${Date.now()}`;
      if (preview) renderIconPreview(preview, `${picker.dataset.iconUrl}${version}`, 'install-avatar icon-manager-avatar', getInitial());
      if (removeButton) removeButton.hidden = false;
      setStatus(i18n.iconSaved, true);
    } catch (error) {
      setStatus(error.message, false);
    } finally {
      if (input) { input.value = ''; input.disabled = false; }
      if (removeButton) removeButton.disabled = false;
    }
  };

  picker._handleIconFile = handleCandidate;

  input?.addEventListener('change', () => {
    const file = input.files?.[0];
    if (file) handleCandidate(file, false);
  });

  clearButton?.addEventListener('click', () => {
    iconPickerFiles.delete(picker);
    if (input) input.value = '';
    if (preview) renderIconPreview(preview, null, fallbackBaseClass, getInitial());
    clearButton.hidden = true;
    setStatus('', false);
  });

  removeButton?.addEventListener('click', async () => {
    const uploadUrl = picker.dataset.uploadUrl;
    if (!uploadUrl || removeButton.disabled) return;
    if (picker.dataset.removeConfirm && !window.confirm(picker.dataset.removeConfirm)) return;
    removeButton.disabled = true;
    if (input) input.disabled = true;
    setStatus(i18n.iconRemoving, false);
    try {
      await jsonRequest(uploadUrl, {}, 'DELETE');
      if (preview) renderIconPreview(preview, null, fallbackBaseClass, getInitial());
      removeButton.hidden = true;
      setStatus(i18n.iconRemoved, true);
    } catch (error) {
      setStatus(error.message, false);
    } finally {
      removeButton.disabled = false;
      if (input) input.disabled = false;
    }
  });

  const dragTarget = dropzone || picker;
  for (const eventName of ['dragenter', 'dragover']) {
    dragTarget.addEventListener(eventName, event => {
      event.preventDefault();
      picker.classList.add('is-dragover');
    });
  }
  for (const eventName of ['dragleave', 'drop']) {
    dragTarget.addEventListener(eventName, event => {
      event.preventDefault();
      picker.classList.remove('is-dragover');
    });
  }
  dragTarget.addEventListener('drop', event => {
    const file = event.dataTransfer?.files?.[0];
    if (file) handleCandidate(file, false);
  });
}

// 在包含单个图标选择器的页面支持直接 Ctrl+V / Cmd+V 粘贴剪贴板图片，不干扰文本粘贴。
if (iconPickers.length === 1) {
  document.addEventListener('paste', event => {
    const items = event.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) {
          event.preventDefault();
          iconPickers[0]._handleIconFile?.(file, true);
          return;
        }
      }
    }
  });
}

for (const form of document.querySelectorAll('form[data-json]')) {
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const button = form.querySelector('button[type=submit]');
    const feedback = form.querySelector('.feedback');
    if (button.disabled) return;
    button.disabled = true;
    feedback.classList.remove('feedback--ok');
    feedback.textContent = i18n.submitting;
    try {
      const result = await jsonRequest(form.action, serializeForm(form), form.dataset.method);
      if (form.hasAttribute('data-edit')) {
        window.location.reload();
        return;
      }
      if (form.hasAttribute('data-create-app')) {
        const picker = form.querySelector('[data-icon-picker]');
        const pendingIcon = picker ? iconPickerFiles.get(picker) : null;
        if (pendingIcon && result.app?.id) {
          feedback.textContent = i18n.iconUploading;
          try {
            await uploadAppIconFile(withBase(`/api/apps/${result.app.id}/icon`), pendingIcon);
          } catch (iconError) {
            feedback.textContent = i18n.iconUploadFailedAfterCreate.replace('{message}', iconError.message);
            window.setTimeout(() => { window.location.assign(withBase(`/apps/${result.app.id}/settings`)); }, 1600);
            return;
          }
        }
        window.location.assign(withBase(`/apps/${result.app.id}`));
        return;
      }
      window.location.assign(result.returnTo);
    } catch (error) { feedback.textContent = error.message; button.disabled = false; }
  });
}

for (const form of document.querySelectorAll('form[data-delete]')) {
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const button = form.querySelector('button[type=submit]');
    const feedback = form.querySelector('.feedback');
    if (button.disabled || !window.confirm(form.dataset.confirm)) return;
    button.disabled = true;
    feedback.textContent = i18n.deleting;
    try { const result = await jsonRequest(form.action, {}, 'DELETE'); window.location.assign(result.returnTo); }
    catch (error) { feedback.textContent = error.message; button.disabled = false; }
  });
}

document.querySelector('#logout')?.addEventListener('click', async event => {
  event.target.disabled = true;
  try { await jsonRequest(withBase('/api/auth/logout'), {}); window.location.assign(withBase('/login')); }
  catch { event.target.disabled = false; window.alert(i18n.logoutFailed); }
});

for (const toggle of document.querySelectorAll('[data-toggle-password]')) {
  toggle.addEventListener('click', () => {
    const input = toggle.closest('.password-wrap')?.querySelector('input');
    if (!input) return;
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    toggle.textContent = show ? i18n.hide : i18n.show;
  });
}

// 动态切换应用安装方式（公开 / 密码安装 / 回答问题安装）的对应输入框显隐与必填约束。
for (const form of document.querySelectorAll('form[data-auth-form]')) {
  const select = form.querySelector('[data-auth-switch]');
  if (!select) continue;
  const syncAuthFields = () => {
    const mode = select.value;
    for (const group of form.querySelectorAll('[data-auth-group]')) {
      const active = group.dataset.authGroup === mode;
      group.hidden = !active;
      for (const input of group.querySelectorAll('input')) {
        input.required = active;
      }
    }
  };
  select.addEventListener('change', syncAuthFields);
  syncAuthFields();
}

// 通用一键复制（支持通过 data-copy-target 复制输入框值，或 data-copy-value 复制拼接文案）。
for (const button of document.querySelectorAll('[data-copy-target], [data-copy-value]')) {
  button.addEventListener('click', async () => {
    const target = button.dataset.copyTarget ? document.querySelector(button.dataset.copyTarget) : null;
    const textValue = button.dataset.copyValue ?? target?.value ?? '';
    const feedback = button.dataset.copyStatus
      ? document.querySelector(button.dataset.copyStatus)
      : button.closest('form')?.querySelector('.feedback');
    const okLabel = button.dataset.copyLabel || i18n.copied;
    try {
      await navigator.clipboard.writeText(textValue);
      if (feedback) {
        feedback.classList.add('feedback--ok');
        feedback.textContent = okLabel;
      } else {
        const previous = button.textContent;
        button.textContent = i18n.copied;
        setTimeout(() => { button.textContent = previous; }, 1500);
      }
    } catch {
      if (target) { target.focus(); target.select(); }
      if (feedback) {
        feedback.classList.remove('feedback--ok');
        feedback.textContent = i18n.manualCopy;
      }
    }
  });
}

// 检测微信、企微、钉钉、QQ、飞书等内置 WebView，在对外安装页展示跳转系统浏览器提示。
const inAppBanner = document.querySelector('[data-inapp-banner]');
if (inAppBanner && /MicroMessenger|wxwork|DingTalk|QQ\/|Lark|Feishu|Weibo/i.test(navigator.userAgent)) {
  inAppBanner.hidden = false;
}

const uploadForm = document.querySelector('#upload');
uploadForm?.querySelector('input[type=file]').addEventListener('change', event => {
  const ios = /\.ipa$/i.test(event.target.files[0]?.name || '');
  uploadForm.querySelector('[name=build_version]').required = ios;
  uploadForm.querySelector('#build-version-rule').textContent = ios ? i18n.buildVersionRequiredIpa : i18n.optional;
  uploadForm.querySelector('.feedback').textContent = ios && !uploadForm.dataset.iosBundleId ? i18n.missingIosBundleId : '';
});

uploadForm?.addEventListener('submit', event => {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('button[type=submit]');
  if (button.disabled) return;
  const feedback = form.querySelector('.feedback');
  if (/\.ipa$/i.test(form.querySelector('input[type=file]').files[0]?.name || '') && !form.dataset.iosBundleId) {
    feedback.textContent = i18n.missingIosBundleId;
    return;
  }
  const progress = form.querySelector('progress');
  button.disabled = true;
  progress.hidden = false;
  progress.value = 0;
  feedback.classList.remove('feedback--ok');
  feedback.textContent = i18n.uploadStarting;
  const xhr = new XMLHttpRequest();
  xhr.open('POST', form.action);
  xhr.upload.addEventListener('progress', value => {
    if (value.lengthComputable) {
      const percent = Math.round(value.loaded / value.total * 100);
      progress.value = percent;
      feedback.textContent = percent === 100
        ? i18n.uploadSaving
        : i18n.uploadProgress.replace('{percent}', String(percent));
    }
  });
  const uncertain = () => { feedback.textContent = i18n.uploadUncertain; button.disabled = false; };
  xhr.addEventListener('error', uncertain);
  xhr.addEventListener('abort', uncertain);
  xhr.addEventListener('timeout', uncertain);
  xhr.addEventListener('load', () => {
    let result;
    try { result = JSON.parse(xhr.responseText); } catch { uncertain(); return; }
    if (xhr.status === 201) { feedback.classList.add('feedback--ok'); feedback.textContent = i18n.uploadSuccess; window.location.assign(withBase(`/releases/${result.release.id}`)); }
    else { feedback.textContent = result.error?.message || i18n.uploadFailed; button.disabled = false; }
  });
  xhr.send(new FormData(form));
});
