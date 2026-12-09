import type { ReleaseRecord } from './db.ts';
import { httpError } from './errors.ts';

export function sharePageUrl(release: ReleaseRecord, baseUrl: string): string {
  return `${baseUrl}/s/${release.id}`;
}

export function signedInstallUrl(release: ReleaseRecord, baseUrl: string, token: string): string | null {
  const encodedToken = encodeURIComponent(token);
  if (release.platform === 'android') {
    return `${baseUrl}/releases/${release.id}/download/package.apk?token=${encodedToken}`;
  }
  if (!baseUrl.startsWith('https://')) return null;
  const manifestUrl = `${baseUrl}/install/${release.id}/manifest.plist?token=${encodedToken}`;
  return `itms-services://?action=download-manifest&url=${encodeURIComponent(manifestUrl)}`;
}

export function manifestXml(release: ReleaseRecord, name: string, baseUrl: string, token: string): string {
  if (release.platform !== 'ios' || !release.bundle_id || !release.build_version) {
    throw httpError(400, 'IOS_REQUIRED', 'error.iosMetadataIncomplete');
  }
  if (!baseUrl.startsWith('https://')) {
    throw httpError(400, 'HTTPS_REQUIRED', 'error.iosHttpsRequired');
  }
  if (!token) {
    throw httpError(403, 'DOWNLOAD_TOKEN_REQUIRED', 'error.manifestTokenRequired');
  }
  const xml = (value: string) => value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '\ufffd')
    .replace(/[<>&"']/g, character => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[character]!);
  const ipaUrl = `${baseUrl}/install/${release.id}/package.ipa?token=${encodeURIComponent(token)}`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>items</key><array><dict>
<key>assets</key><array><dict><key>kind</key><string>software-package</string><key>url</key><string>${xml(ipaUrl)}</string></dict></array>
<key>metadata</key><dict><key>bundle-identifier</key><string>${xml(release.bundle_id)}</string><key>bundle-version</key><string>${xml(release.build_version)}</string><key>kind</key><string>software</string><key>title</key><string>${xml(name)}</string></dict>
</dict></array></dict></plist>`;
}
