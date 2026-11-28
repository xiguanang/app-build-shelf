import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export type AppIconMime = 'image/png' | 'image/webp' | 'image/jpeg';
export type AppIconExt = 'png' | 'webp' | 'jpg';

export const APP_ICON_EXT: Record<AppIconMime, AppIconExt> = {
  'image/png': 'png',
  'image/webp': 'webp',
  'image/jpeg': 'jpg',
};

export const APP_ICON_EXTENSIONS: readonly AppIconExt[] = ['png', 'webp', 'jpg'];

export interface RasterIconInfo {
  mime: AppIconMime;
  ext: AppIconExt;
  width: number;
  height: number;
}

export interface BrandLogoBase {
  src: string;
  loginSrc: string;
  isWide: boolean;
  loginPlate: boolean;
}

export interface BrandLogo extends BrandLogoBase {
  showSiteName: boolean;
}

const PRIMARY_CANDIDATES = ['logo.png', 'logo.webp', 'logo.svg'] as const;
const LIGHT_CANDIDATES = ['logo-light.png', 'logo-light.webp', 'logo-light.svg'] as const;
const WIDE_RATIO_THRESHOLD = 1.8;

function parsePngSize(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length < 24) return null;
  if (
    buffer[0] !== 0x89 || buffer[1] !== 0x50 || buffer[2] !== 0x4e || buffer[3] !== 0x47
    || buffer[4] !== 0x0d || buffer[5] !== 0x0a || buffer[6] !== 0x1a || buffer[7] !== 0x0a
  ) return null;
  if (buffer.toString('ascii', 12, 16) !== 'IHDR') return null;
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  return width > 0 && height > 0 ? { width, height } : null;
}

function parseWebpSize(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length < 30) return null;
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WEBP') return null;
  const chunk = buffer.toString('ascii', 12, 16);
  if (chunk === 'VP8X') {
    const width = 1 + buffer.readUIntLE(24, 3);
    const height = 1 + buffer.readUIntLE(27, 3);
    return { width, height };
  }
  if (chunk === 'VP8 ' && buffer[23] === 0x9d && buffer[24] === 0x01 && buffer[25] === 0x2a) {
    const width = buffer.readUInt16LE(26) & 0x3fff;
    const height = buffer.readUInt16LE(28) & 0x3fff;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunk === 'VP8L' && buffer[20] === 0x2f) {
    const bits = buffer.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    return { width, height };
  }
  return null;
}

function parseJpegSize(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 1 < buffer.length) {
    if (buffer[offset] !== 0xff) return null;
    while (offset < buffer.length && buffer[offset] === 0xff) offset++;
    if (offset >= buffer.length) return null;
    const marker = buffer[offset++];
    // 独立无长度段（SOI/EOI/RSTn/TEM）
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    // SOS 进入熵编码扫描区，未读到 SOF 视为无效 JPEG 帧头
    if (marker === 0xda) return null;
    if (offset + 2 > buffer.length) return null;
    const segmentLength = buffer.readUInt16BE(offset);
    if (segmentLength < 2 || offset + segmentLength > buffer.length) return null;
    const isSof = (marker >= 0xc0 && marker <= 0xc3)
      || (marker >= 0xc5 && marker <= 0xc7)
      || (marker >= 0xc9 && marker <= 0xcb)
      || (marker >= 0xcd && marker <= 0xcf);
    if (isSof) {
      if (segmentLength < 7) return null;
      const height = buffer.readUInt16BE(offset + 3);
      const width = buffer.readUInt16BE(offset + 5);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    offset += segmentLength;
  }
  return null;
}

/**
 * 依据二进制魔数与图像帧头识别受支持的光栅应用图标（PNG / WebP / JPEG），显式拒绝 SVG 与伪造文件。
 */
export function detectRasterIcon(buffer: Buffer): RasterIconInfo | null {
  const png = parsePngSize(buffer);
  if (png) return { mime: 'image/png', ext: 'png', ...png };
  const webp = parseWebpSize(buffer);
  if (webp) return { mime: 'image/webp', ext: 'webp', ...webp };
  const jpeg = parseJpegSize(buffer);
  if (jpeg) return { mime: 'image/jpeg', ext: 'jpg', ...jpeg };
  return null;
}

function parseSvgSize(buffer: Buffer): { width: number; height: number } | null {
  const head = buffer.subarray(0, 4096).toString('utf8');
  const tag = head.match(/<svg\b[^>]*>/i)?.[0];
  if (!tag) return null;
  const viewBox = tag.match(/\bviewBox\s*=\s*["']([^"']+)["']/i)?.[1];
  if (viewBox) {
    const parts = viewBox.trim().split(/[\s,]+/).map(Number);
    if (parts.length === 4 && Number.isFinite(parts[2]) && Number.isFinite(parts[3]) && parts[2] > 0 && parts[3] > 0) {
      return { width: parts[2], height: parts[3] };
    }
  }
  const widthMatch = tag.match(/\bwidth\s*=\s*["']\s*([0-9]+(?:\.[0-9]+)?)(?:px)?\s*["']/i);
  const heightMatch = tag.match(/\bheight\s*=\s*["']\s*([0-9]+(?:\.[0-9]+)?)(?:px)?\s*["']/i);
  if (widthMatch && heightMatch) {
    const width = Number(widthMatch[1]);
    const height = Number(heightMatch[1]);
    if (width > 0 && height > 0) return { width, height };
  }
  return null;
}

export function readImageSize(filePath: string): { width: number; height: number } | null {
  try {
    const buffer = readFileSync(filePath);
    if (filePath.endsWith('.png')) return parsePngSize(buffer);
    if (filePath.endsWith('.webp')) return parseWebpSize(buffer);
    if (filePath.endsWith('.svg')) return parseSvgSize(buffer);
    return null;
  } catch {
    return null;
  }
}

/**
 * 启动时探测一次 public/ 中的品牌 Logo（优先 png / webp，兜底 svg）并缓存尺寸特征。
 * - 横版宽图（宽高比 >= 1.8）默认隐藏旁侧站点名文本，避免图文重复；
 * - 若额外提供 logo-light.*，深底登录页自动使用反白版；否则为宽图或位图加浅白底托保底对比度。
 */
export function detectBrandLogoFiles(publicDir: string): BrandLogoBase {
  const primary = PRIMARY_CANDIDATES.find(name => existsSync(join(publicDir, name))) ?? 'logo.svg';
  const light = LIGHT_CANDIDATES.find(name => existsSync(join(publicDir, name))) ?? null;
  const size = readImageSize(join(publicDir, primary));
  const isWide = Boolean(size && size.width / size.height >= WIDE_RATIO_THRESHOLD);
  const loginPlate = !light && (isWide || !primary.endsWith('.svg'));
  return {
    src: `/assets/${primary}`,
    loginSrc: `/assets/${light ?? primary}`,
    isWide,
    loginPlate,
  };
}

export function resolveBrandLogo(base: BrandLogoBase, showSiteNameOverride: boolean | null = null): BrandLogo {
  return {
    ...base,
    showSiteName: showSiteNameOverride ?? !base.isWide,
  };
}

export function detectBrandLogo(publicDir: string, showSiteNameOverride: boolean | null = null): BrandLogo {
  return resolveBrandLogo(detectBrandLogoFiles(publicDir), showSiteNameOverride);
}
