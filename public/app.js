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
  };
  try {
    const raw = document.querySelector('script[data-i18n]')?.dataset.i18n;
    return raw ? { ...defaults, ...JSON.parse(raw) } : defaults;
  } catch {
    return defaults;
  }
})();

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
      if (form.hasAttribute('data-edit')) window.location.reload();
      else window.location.assign(form.hasAttribute('data-create-app') ? `/apps/${result.app.id}` : result.returnTo);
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
  try { await jsonRequest('/api/auth/logout', {}); window.location.assign('/login'); }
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
    if (xhr.status === 201) { feedback.classList.add('feedback--ok'); feedback.textContent = i18n.uploadSuccess; window.location.assign(`/releases/${result.release.id}`); }
    else { feedback.textContent = result.error?.message || i18n.uploadFailed; button.disabled = false; }
  });
  xhr.send(new FormData(form));
});
