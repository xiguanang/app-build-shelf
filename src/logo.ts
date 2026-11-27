import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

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
  if (buffer[0] !== 0x89 || buffer[1] !== 0x50 || buffer[2] !== 0x4e || buffer[3] !== 0x47) return null;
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
