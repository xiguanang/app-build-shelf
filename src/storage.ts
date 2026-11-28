import busboy from 'busboy';
import { randomUUID } from 'node:crypto';
import { createWriteStream, constants } from 'node:fs';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Request } from 'express';
import type { Config } from './config.ts';
import type { AppAdminRecord, AppRecord, ReleaseRecord, Store } from './db.ts';
import { HttpError, httpError, text } from './errors.ts';
import { APP_ICON_EXT, APP_ICON_EXTENSIONS, detectRasterIcon } from './logo.ts';

export const MAX_APP_ICON_BYTES = 2 * 1024 * 1024;

export type StorageStage = 'write' | 'move' | 'commit' | 'committed' | 'delete-move' | 'delete-commit' | 'delete-cleanup';
export type StorageHook = (stage: StorageStage) => void | Promise<void>;

async function syncDirectory(path: string) {
  const handle = await open(path, constants.O_RDONLY);
  try { await handle.sync(); } finally { await handle.close(); }
}

export class Storage {
  private uploading = new Map<string, number>();
  private deleting = new Set<string>();
  readonly config: Config;
  readonly store: Store;
  readonly hook?: StorageHook;
  constructor(config: Config, store: Store, hook?: StorageHook) {
    this.config = config;
    this.store = store;
    this.hook = hook;
  }

  path(row: ReleaseRecord) {
    return join(this.config.dataDir, 'packages', row.app_id, row.id, row.platform === 'android' ? 'package.apk' : 'package.ipa');
  }

  iconPath(app: Pick<AppRecord, 'id' | 'icon_mime'>): string | null {
    if (!app.icon_mime) return null;
    return join(this.config.dataDir, 'packages', app.id, `icon.${APP_ICON_EXT[app.icon_mime]}`);
  }

  async iconAvailable(app: Pick<AppRecord, 'id' | 'icon_mime'>): Promise<boolean> {
    const filePath = this.iconPath(app);
    if (!filePath) return false;
    let handle;
    try {
      handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
      const stat = await handle.stat();
      return stat.isFile() && stat.size > 0;
    } catch { return false; } finally { await handle?.close(); }
  }

  async available(row: ReleaseRecord) {
    let handle;
    try {
      handle = await open(this.path(row), constants.O_RDONLY | constants.O_NOFOLLOW);
      const stat = await handle.stat();
      return stat.isFile() && stat.size === row.size_bytes;
    } catch { return false; } finally { await handle?.close(); }
  }

  assertEditable(appId: string) {
    if (this.deleting.has(appId)) throw httpError(409, 'APP_BUSY', 'error.appBusyDeleting');
  }

  async remove(appId: string, releaseId?: string) {
    this.store.app(appId);
    this.assertEditable(appId);
    if (this.uploading.has(appId)) throw httpError(409, 'APP_BUSY', 'error.appBusyUploading');
    if (releaseId && this.store.release(releaseId).app_id !== appId) throw httpError(404, 'RELEASE_NOT_FOUND', 'error.releaseNotFound');
    this.deleting.add(appId);
    const source = join(this.config.dataDir, 'packages', appId, ...(releaseId ? [releaseId] : []));
    const trash = join(this.config.dataDir, 'trash', `${appId}.${releaseId ?? 'app'}.${randomUUID()}`);
    let moved = false;
    try {
      await mkdir(join(this.config.dataDir, 'trash'), { recursive: true, mode: 0o700 });
      await this.hook?.('delete-move');
      try { await rename(source, trash); moved = true; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      try {
        await this.hook?.('delete-commit');
        if (releaseId) this.store.deleteRelease(releaseId); else this.store.deleteApp(appId);
      } catch (error) {
        // 数据库未提交时归还整个目录，禁止先逐个删文件再尝试回滚记录。
        if (moved) {
          try { await rename(trash, source); } catch { throw httpError(500, 'DELETE_RESTORE_FAILED', 'error.deleteRestoreFailed'); }
        }
        throw error;
      }
      if (moved) {
        try { await this.hook?.('delete-cleanup'); await rm(trash, { recursive: true, force: true }); }
        catch { throw httpError(500, 'DELETE_CLEANUP_FAILED', 'error.deleteCleanupFailed'); }
      }
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw httpError(500, 'DELETE_FAILED', 'error.deleteFailed');
    } finally { this.deleting.delete(appId); }
  }

  async upload(req: Request, appId: string): Promise<ReleaseRecord> {
    this.assertEditable(appId);
    this.uploading.set(appId, (this.uploading.get(appId) ?? 0) + 1);
    try { return await this.receive(req, appId); }
    finally {
      const count = this.uploading.get(appId)! - 1;
      if (count) this.uploading.set(appId, count); else this.uploading.delete(appId);
    }
  }

  async saveIcon(req: Request, appId: string): Promise<AppAdminRecord> {
    this.assertEditable(appId);
    this.uploading.set(appId, (this.uploading.get(appId) ?? 0) + 1);
    try { return await this.receiveIcon(req, appId); }
    finally {
      const count = this.uploading.get(appId)! - 1;
      if (count) this.uploading.set(appId, count); else this.uploading.delete(appId);
    }
  }

  async removeIcon(appId: string): Promise<AppAdminRecord> {
    this.assertEditable(appId);
    this.store.app(appId);
    this.uploading.set(appId, (this.uploading.get(appId) ?? 0) + 1);
    try {
      const updated = this.store.updateAppIcon(appId, null, null);
      const appDirectory = join(this.config.dataDir, 'packages', appId);
      for (const ext of APP_ICON_EXTENSIONS) {
        await rm(join(appDirectory, `icon.${ext}`), { force: true });
      }
      return updated;
    } finally {
      const count = this.uploading.get(appId)! - 1;
      if (count) this.uploading.set(appId, count); else this.uploading.delete(appId);
    }
  }

  private async receiveIcon(req: Request, appId: string): Promise<AppAdminRecord> {
    const application = this.store.app(appId);
    const uploadId = randomUUID();
    const uploads = join(this.config.dataDir, 'uploads');
    const packages = join(this.config.dataDir, 'packages');
    await mkdir(uploads, { recursive: true, mode: 0o700 });
    await mkdir(packages, { recursive: true, mode: 0o700 });
    const temporary = join(uploads, uploadId);
    const appDirectory = join(packages, appId);
    await mkdir(temporary, { mode: 0o700 });
    const source = join(temporary, 'icon.part');
    const backup = join(temporary, 'previous.bak');
    let targetPath: string | null = null;
    let backedUp = false;
    let committed = false;
    try {
      let size = 0;
      let files = 0;
      let failure: Error | undefined;
      const fail = (error: Error) => { failure ??= error; };
      const writes: Promise<void>[] = [];
      const controller = new AbortController();
      let parser;
      try {
        parser = busboy({
          headers: req.headers,
          defParamCharset: 'utf8',
          limits: { files: 1, fields: 1, parts: 2, fileSize: MAX_APP_ICON_BYTES + 1 },
        });
      } catch { throw httpError(400, 'INVALID_MULTIPART', 'error.invalidMultipartForm'); }
      const stop = (error: Error) => {
        fail(error);
        req.unpipe(parser);
        controller.abort();
        parser.destroy(error);
        req.resume();
      };
      const abort = () => stop(httpError(400, 'UPLOAD_ABORTED', 'error.uploadAborted'));
      req.once('aborted', abort);
      parser.on('field', () => fail(httpError(400, 'INVALID_FIELD', 'error.invalidField')));
      parser.on('file', (name, file) => {
        files++;
        file.on('error', error => {
          if (/^Unexpected end of (form|file)$/.test(error.message)) fail(httpError(400, 'INVALID_MULTIPART', 'error.uploadIncomplete'));
        });
        if (name !== 'icon') {
          fail(httpError(400, 'ICON_REQUIRED', 'error.iconRequired'));
          file.resume();
          return;
        }
        file.on('limit', () => fail(httpError(413, 'ICON_TOO_LARGE', 'error.iconTooLarge')));
        const counter = new Transform({
          transform: (chunk, _encoding, callback) => {
            size += chunk.length;
            if (size > MAX_APP_ICON_BYTES) fail(httpError(413, 'ICON_TOO_LARGE', 'error.iconTooLarge'));
            callback(null, chunk);
          },
        });
        const writing = (async () => {
          await pipeline(file, counter, createWriteStream(source, { flags: 'wx', mode: 0o600 }), { signal: controller.signal });
          if (file.truncated) fail(httpError(413, 'ICON_TOO_LARGE', 'error.iconTooLarge'));
        })().catch(error => { stop(error); file.resume(); });
        writes.push(writing);
      });
      for (const event of ['filesLimit', 'fieldsLimit', 'partsLimit'] as const) {
        parser.on(event, () => fail(httpError(400, 'MULTIPART_LIMIT', 'error.multipartLimit')));
      }
      try {
        await new Promise<void>((resolve, reject) => {
          parser.once('close', resolve);
          parser.once('error', reject);
          req.once('error', reject);
          if (req.aborted) abort(); else req.pipe(parser);
        });
      } catch (error) {
        fail(error instanceof HttpError ? error : httpError(400, 'INVALID_MULTIPART', 'error.uploadIncompleteMalformed'));
        controller.abort();
      } finally {
        req.off('aborted', abort);
        req.unpipe(parser);
        await Promise.all(writes);
      }
      if (failure) throw failure;
      if (files !== 1 || !size) throw httpError(400, 'ICON_REQUIRED', 'error.iconRequired');
      // 图标上限 2 MiB，读取整文件头做二进制魔数与尺寸帧校验，不信任后缀或 MIME。
      const detected = detectRasterIcon(await readFile(source));
      if (!detected) throw httpError(400, 'INVALID_ICON_FILE', 'error.invalidIconFile');
      const handle = await open(source, 'r+');
      try { await handle.sync(); } finally { await handle.close(); }
      await mkdir(appDirectory, { recursive: true, mode: 0o700 });
      targetPath = join(appDirectory, `icon.${detected.ext}`);
      const previousPath = this.iconPath(application);
      if (previousPath && previousPath === targetPath) {
        try { await rename(targetPath, backup); backedUp = true; } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
      await rename(source, targetPath);
      await syncDirectory(appDirectory);
      if (req.aborted || req.res?.destroyed) throw httpError(400, 'UPLOAD_ABORTED', 'error.uploadAborted');
      const updated = this.store.updateAppIcon(appId, detected.mime);
      committed = true;
      for (const ext of APP_ICON_EXTENSIONS) {
        if (ext !== detected.ext) await rm(join(appDirectory, `icon.${ext}`), { force: true });
      }
      return updated;
    } finally {
      try {
        if (!committed && targetPath) {
          if (backedUp) await rename(backup, targetPath).catch(() => undefined);
          else await rm(targetPath, { force: true });
        }
        await rm(temporary, { recursive: true, force: true });
      } catch { console.error('Icon upload cleanup failed; operator inspection required'); }
    }
  }

  private async receive(req: Request, appId: string): Promise<ReleaseRecord> {
    const started = Date.now();
    const maxPackageBytes = this.store.system().max_package_bytes;
    const application = this.store.app(appId);
    const uploadId = randomUUID();
    const releaseId = randomUUID();
    const uploads = join(this.config.dataDir, 'uploads');
    const packages = join(this.config.dataDir, 'packages');
    await mkdir(uploads, { recursive: true, mode: 0o700 });
    await mkdir(packages, { recursive: true, mode: 0o700 });
    const temporary = join(uploads, uploadId);
    const appDirectory = join(packages, appId);
    const finalDirectory = join(appDirectory, releaseId);
    await mkdir(temporary, { mode: 0o700 });
    let finalOwned = false;
    let committed = false;
    const source = join(temporary, 'package.part');
    try {
      const fields: Record<string, string> = Object.create(null);
      let filename = '';
      let size = 0;
      let files = 0;
      let failure: Error | undefined;
      const fail = (error: Error) => { failure ??= error; };
      const writes: Promise<void>[] = [];
      const controller = new AbortController();
      let parser;
      try {
        parser = busboy({ headers: req.headers, preservePath: true, defParamCharset: 'utf8', limits: {
          files: 1, fields: 8, parts: 9, fileSize: maxPackageBytes + 1,
          fieldSize: 65536, fieldNameSize: 100,
        } });
      } catch { throw httpError(400, 'INVALID_MULTIPART', 'error.invalidMultipartForm'); }
      const stop = (error: Error) => {
        fail(error);
        req.unpipe(parser);
        controller.abort();
        parser.destroy(error);
        req.resume();
      };
      const abort = () => stop(httpError(400, 'UPLOAD_ABORTED', 'error.uploadAbortedRetry'));
      const timer = setTimeout(() => stop(httpError(408, 'UPLOAD_TIMEOUT', 'error.uploadTimeout')), this.config.uploadTimeout);
      timer.unref();
      req.once('aborted', abort);
      parser.on('field', (name, value, info) => {
        if (info.nameTruncated || info.valueTruncated || Object.hasOwn(fields, name) || !['environment', 'build_tag', 'display_version', 'build_version', 'release_notes'].includes(name)) {
          fail(httpError(400, 'INVALID_FIELD', 'error.invalidField'));
        } else fields[name] = value;
      });
      parser.on('file', (name, file, info) => {
        files++;
        file.on('error', error => {
          if (/^Unexpected end of (form|file)$/.test(error.message)) fail(httpError(400, 'INVALID_MULTIPART', 'error.uploadIncomplete'));
        });
        filename = basename((info.filename ?? '').replaceAll('\\', '/'));
        const extension = extname(filename).toLowerCase();
        if (name !== 'package' || !['.apk', '.ipa'].includes(extension)) {
          fail(httpError(400, 'PACKAGE_TYPE_REQUIRED', 'error.packageTypeRequired'));
          file.resume();
          return;
        }
        file.on('limit', () => fail(httpError(413, 'PACKAGE_TOO_LARGE', 'error.packageTooLarge')));
        const counter = new Transform({ transform: (chunk, _encoding, callback) => {
          size += chunk.length;
          if (size > maxPackageBytes) fail(httpError(413, 'PACKAGE_TOO_LARGE', 'error.packageTooLarge'));
          callback(null, chunk);
        } });
        // 写流受背压控制；故障注入只用于隔离集成测试，不由请求参数或环境开启。
        const writing = (async () => {
          await this.hook?.('write');
          await pipeline(file, counter, createWriteStream(source, { flags: 'wx', mode: 0o600 }), { signal: controller.signal });
          if (file.truncated) fail(httpError(413, 'PACKAGE_TOO_LARGE', 'error.packageTooLarge'));
        })().catch(error => { stop(error); file.resume(); });
        writes.push(writing);
      });
      for (const event of ['filesLimit', 'fieldsLimit', 'partsLimit'] as const) {
        parser.on(event, () => fail(httpError(400, 'MULTIPART_LIMIT', 'error.multipartLimit')));
      }
      try {
        await new Promise<void>((resolve, reject) => {
          parser.once('close', resolve);
          parser.once('error', reject);
          req.once('error', reject);
          // 初始化目录期间可能已断连，aborted 事件不会补发。
          if (req.aborted) abort(); else req.pipe(parser);
        });
      } catch (error) {
        fail(error instanceof HttpError ? error : httpError(400, 'INVALID_MULTIPART', 'error.uploadIncompleteMalformed'));
        controller.abort();
      } finally {
        clearTimeout(timer);
        req.off('aborted', abort);
        req.unpipe(parser);
        await Promise.all(writes);
      }
      if (failure) throw failure;
      if (files !== 1 || !size) throw httpError(400, 'PACKAGE_REQUIRED', 'error.packageRequired');
      const sys = this.store.system();
      const platform = extname(filename).toLowerCase() === '.ipa' ? 'ios' : 'android';
      const environment = text(fields.environment);
      const buildTag = text(fields.build_tag);
      if ((environment && !sys.environments.includes(environment)) || (buildTag && !sys.build_tags.includes(buildTag))) {
        throw httpError(400, 'INVALID_TAG', 'error.invalidTag');
      }
      const buildVersion = text(fields.build_version);
      if (platform === 'ios' && !application.ios_bundle_id) throw httpError(400, 'APP_BUNDLE_ID_REQUIRED', 'error.appBundleIdRequired');
      if (platform === 'ios' && !buildVersion) throw httpError(400, 'BUILD_VERSION_REQUIRED', 'error.buildVersionRequiredUpload');
      const row: ReleaseRecord = {
        id: releaseId, app_id: appId, platform, environment, build_tag: buildTag,
        display_version: text(fields.display_version), build_version: buildVersion, bundle_id: platform === 'ios' ? application.ios_bundle_id : null,
        release_notes: text(fields.release_notes), original_filename: filename, size_bytes: size, published_at: '',
      };
      const handle = await open(source, 'r+');
      try { await handle.sync(); } finally { await handle.close(); }
      await mkdir(appDirectory, { recursive: true, mode: 0o700 });
      await mkdir(finalDirectory, { mode: 0o700 });
      finalOwned = true;
      await this.hook?.('move');
      await rename(source, this.path(row));
      await syncDirectory(finalDirectory);
      await syncDirectory(appDirectory);
      await syncDirectory(packages);
      await syncDirectory(this.config.dataDir);
      await this.hook?.('commit');
      if (req.aborted || req.res?.destroyed) throw httpError(400, 'UPLOAD_ABORTED', 'error.uploadAborted');
      if (Date.now() - started >= this.config.uploadTimeout) throw httpError(408, 'UPLOAD_TIMEOUT', 'error.uploadTimeout');
      row.published_at = new Date().toISOString();
      this.store.publish(row);
      // 提交成功是清理边界。之后的断连或响应失败都不能回删已发布文件。
      committed = true;
      await this.hook?.('committed');
      return row;
    } finally {
      try {
        await rm(temporary, { recursive: true, force: true });
        if (finalOwned && !committed) await rm(finalDirectory, { recursive: true, force: true });
      } catch { console.error('Upload cleanup failed; operator inspection required'); }
    }
  }
}
