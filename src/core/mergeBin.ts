import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

export interface MergeSegmentInfo {
  offset: number;
  file: string;
  size: number;
}

export interface MergeFirmwareOptions {
  projectRoot: string;
  buildDir?: string;
  outputPath?: string;
  /** 显式补齐大小，支持数字或 4MB / 0x400000 这类写法 */
  padToSize?: number | string;
  /** 未显式指定 padToSize 时，按 sdkconfig / flasher_args 的 Flash 大小补齐 */
  padToFlashSize?: boolean;
}

export interface MergeFirmwareResult {
  success: boolean;
  message: string;
  outputPath?: string;
  size?: number;
  sha256?: string;
  padToSize?: number;
  flashSize?: string;
  segments: MergeSegmentInfo[];
  outputTail: string[];
}

const SIZE_UNITS: Record<string, number> = {
  b: 1,
  k: 1024,
  kb: 1024,
  m: 1024 * 1024,
  mb: 1024 * 1024,
};

export function parseSize(value: number | string | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
  }
  const text = value.trim().toLowerCase();
  if (!text) {
    return undefined;
  }
  const hex = /^0x([0-9a-f]+)$/.exec(text);
  if (hex) {
    const parsed = Number.parseInt(hex[1], 16);
    return parsed > 0 ? parsed : undefined;
  }
  const match = /^(\d+(?:\.\d+)?)\s*(b|kb|k|mb|m)?$/.exec(text);
  if (!match) {
    return undefined;
  }
  const numeric = Number(match[1]);
  const unit = match[2] ?? 'b';
  const multiplier = SIZE_UNITS[unit] ?? 1;
  const parsed = Math.floor(numeric * multiplier);
  return parsed > 0 ? parsed : undefined;
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${bytes} B`;
}

interface FlashSpec {
  flashFiles: Record<string, string>;
  flashSize?: string;
  chip?: string;
  source: string;
}

function readFlasherArgs(file: string): FlashSpec | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      flash_files?: Record<string, string>;
      flash_settings?: { flash_size?: string };
      extra_esptool_args?: { chip?: string };
    };
    if (!parsed.flash_files) {
      return undefined;
    }
    return {
      flashFiles: parsed.flash_files,
      flashSize: parsed.flash_settings?.flash_size,
      chip: parsed.extra_esptool_args?.chip,
      source: file,
    };
  } catch {
    return undefined;
  }
}

/** 老版本 IDF 只有 build/flash_args，没有 flasher_args.json 时兜底解析。 */
function readFlashArgs(file: string): FlashSpec | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  const flashFiles: Record<string, string> = {};
  for (const match of text.matchAll(/(0x[0-9a-fA-F]+)\s+([^\s]+\.bin)/g)) {
    flashFiles[match[1]] = match[2];
  }
  if (Object.keys(flashFiles).length === 0) {
    return undefined;
  }
  return {
    flashFiles,
    flashSize: /--flash_size\s+(\S+)/.exec(text)?.[1],
    chip: /--chip\s+(\S+)/.exec(text)?.[1],
    source: file,
  };
}

/** sdkconfig 里的 Flash 大小，flasher_args.json 缺失 flash_size 时使用。 */
function readSdkconfigFlashSize(projectRoot: string): string | undefined {
  for (const name of ['sdkconfig', 'sdkconfig.defaults']) {
    try {
      const text = fs.readFileSync(path.join(projectRoot, name), 'utf8');
      const match = /^CONFIG_ESPTOOLPY_FLASHSIZE="([^"]+)"/m.exec(text);
      if (match) {
        return match[1];
      }
    } catch {
      // ignore
    }
  }
  return undefined;
}

function failure(message: string, outputTail: string[] = []): MergeFirmwareResult {
  return { success: false, message, segments: [], outputTail: [message, ...outputTail] };
}

function hexOffset(offset: number): string {
  return `0x${offset.toString(16)}`;
}

/**
 * 按 flasher_args.json 的偏移把各分段拼成单个固件，等价 idf.py merge-bin。
 * 只做拼接与 0xFF 填充，不修改镜像头，也不改动 IDF 环境。
 */
export function mergeFirmware(options: MergeFirmwareOptions): MergeFirmwareResult {
  const projectRoot = path.resolve(options.projectRoot);
  const buildRoot = path.resolve(projectRoot, options.buildDir || 'build');
  if (!fs.existsSync(buildRoot)) {
    return failure(`构建目录不存在：${buildRoot}。请先编译。`);
  }

  const flasherArgsPath = path.join(buildRoot, 'flasher_args.json');
  const flashArgsPath = path.join(buildRoot, 'flash_args');
  const spec =
    readFlasherArgs(flasherArgsPath) ??
    readFlashArgs(flashArgsPath);
  if (!spec) {
    return failure(
      `未找到 ${flasherArgsPath}，无法确定各分段的烧录偏移。请先编译，再合并。`
    );
  }

  const entries = Object.entries(spec.flashFiles);
  if (entries.length === 0) {
    return failure(`${path.basename(spec.source)} 中没有 flash_files，无法合并。`);
  }

  const segments: Array<MergeSegmentInfo & { absolute: string }> = [];
  const missing: string[] = [];
  for (const [offsetText, file] of entries) {
    const offset = Number.parseInt(offsetText, 16);
    if (!Number.isInteger(offset) || offset < 0) {
      return failure(`无法解析分段偏移：${offsetText}`);
    }
    const absolute = path.isAbsolute(file) ? file : path.resolve(buildRoot, file);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(absolute);
    } catch {
      missing.push(file);
      continue;
    }
    if (!stat.isFile()) {
      missing.push(file);
      continue;
    }
    segments.push({ offset, file, size: stat.size, absolute });
  }
  if (missing.length > 0) {
    return failure(`以下分段不存在，请重新编译：${missing.join(', ')}`);
  }

  segments.sort((left, right) => left.offset - right.offset);
  for (let index = 1; index < segments.length; index += 1) {
    const previous = segments[index - 1];
    const current = segments[index];
    if (current.offset < previous.offset + previous.size) {
      return failure(
        `分段重叠：${previous.file}（${hexOffset(previous.offset)}，${previous.size} 字节）` +
          ` 与 ${current.file}（${hexOffset(current.offset)}）。请检查分区表。`
      );
    }
  }

  const contentEnd = segments.reduce(
    (end, segment) => Math.max(end, segment.offset + segment.size),
    0
  );
  const requested = parseSize(options.padToSize);
  if (requested !== undefined && requested < contentEnd) {
    return failure(
      `指定大小 ${formatBytes(requested)} 小于内容实际大小 ${formatBytes(contentEnd)}，无法补齐。`
    );
  }
  const flashSizeText = spec.flashSize ?? readSdkconfigFlashSize(projectRoot);
  const flashSizeBytes = parseSize(flashSizeText);
  const padTo =
    requested ??
    (options.padToFlashSize && flashSizeBytes !== undefined && flashSizeBytes >= contentEnd
      ? flashSizeBytes
      : undefined);
  if (options.padToFlashSize && padTo === undefined) {
    return failure(
      `未能确定 Flash 大小（flasher_args.json 与 sdkconfig 都没有可用值），请改用 pad_to_size 指定。`
    );
  }

  const total = padTo ?? contentEnd;
  const buffer = Buffer.alloc(total, 0xff);
  for (const segment of segments) {
    let content: Buffer;
    try {
      content = fs.readFileSync(segment.absolute);
    } catch (error) {
      return failure(
        `读取 ${segment.file} 失败：${error instanceof Error ? error.message : String(error)}`
      );
    }
    if (segment.offset + content.length > total) {
      return failure(`${segment.file} 超出输出大小 ${formatBytes(total)}。`);
    }
    content.copy(buffer, segment.offset);
    segment.size = content.length;
  }

  const outputPath = options.outputPath
    ? path.isAbsolute(options.outputPath)
      ? options.outputPath
      : path.resolve(projectRoot, options.outputPath)
    : path.join(buildRoot, 'merged-binary.bin');
  try {
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, buffer);
  } catch (error) {
    return failure(
      `写入 ${outputPath} 失败：${error instanceof Error ? error.message : String(error)}`
    );
  }

  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  const padNote = padTo !== undefined ? '，已用 0xFF 补齐' : '';
  const message =
    `已合并 ${segments.length} 个分段 → ${outputPath}` +
    `（${formatBytes(total)}${padNote}，sha256 ${sha256.slice(0, 16)}…）`;

  return {
    success: true,
    message,
    outputPath,
    size: total,
    sha256,
    padToSize: padTo,
    flashSize: flashSizeText,
    segments: segments.map(({ offset, file, size }) => ({ offset, file, size })),
    outputTail: [
      ...(spec.chip ? [`芯片：${spec.chip}`] : []),
      ...(flashSizeText ? [`Flash 大小：${flashSizeText}`] : []),
      `输出：${outputPath}`,
      `大小：${formatBytes(total)}（${total} 字节）`,
      `SHA256：${sha256}`,
      ...segments.map(
        (segment) => `${hexOffset(segment.offset)}  ${segment.file}  ${formatBytes(segment.size)}`
      ),
    ],
  };
}
