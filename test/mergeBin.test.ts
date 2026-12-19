import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { formatBytes, mergeFirmware, parseSize } from '../src/core/mergeBin';

function createProject(flashFiles: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'esmith-merge-'));
  const build = path.join(root, 'build');
  fs.mkdirSync(path.join(build, 'bootloader'), { recursive: true });
  fs.mkdirSync(path.join(build, 'partition_table'), { recursive: true });
  fs.writeFileSync(path.join(build, 'bootloader', 'bootloader.bin'), Buffer.from([1, 2, 3, 4]));
  fs.writeFileSync(
    path.join(build, 'partition_table', 'partition-table.bin'),
    Buffer.from([9, 9])
  );
  fs.writeFileSync(path.join(build, 'app.bin'), Buffer.from([7, 7, 7]));
  fs.writeFileSync(
    path.join(build, 'flasher_args.json'),
    JSON.stringify({
      flash_files: flashFiles,
      flash_settings: { flash_mode: 'dio', flash_freq: '40m', flash_size: '2MB' },
      extra_esptool_args: { chip: 'esp32' },
    })
  );
  return root;
}

const DEFAULT_FILES = {
  '0x0': 'bootloader/bootloader.bin',
  '0x8000': 'partition_table/partition-table.bin',
  '0x10000': 'app.bin',
};

test('按偏移合并分段，空隙用 0xFF 填充', () => {
  const root = createProject(DEFAULT_FILES);
  try {
    const result = mergeFirmware({ projectRoot: root });
    assert.equal(result.success, true, result.message);
    assert.equal(result.segments.length, 3);
    assert.equal(result.size, 0x10003);
    const buffer = fs.readFileSync(result.outputPath!);
    assert.equal(buffer.length, 0x10003);
    assert.deepEqual([...buffer.subarray(0, 4)], [1, 2, 3, 4]);
    assert.deepEqual([...buffer.subarray(0x8000, 0x8002)], [9, 9]);
    assert.deepEqual([...buffer.subarray(0x10000, 0x10003)], [7, 7, 7]);
    // 第一个分段之后到分区表之前必须补 0xFF，而不是 0x00。
    assert.equal(buffer[4], 0xff);
    assert.equal(buffer[0x7fff], 0xff);
    assert.ok(result.sha256 && result.sha256.length === 64);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('padToFlashSize 按 flasher_args 的 Flash 大小补齐', () => {
  const root = createProject(DEFAULT_FILES);
  try {
    const result = mergeFirmware({ projectRoot: root, padToFlashSize: true });
    assert.equal(result.success, true, result.message);
    assert.equal(result.padToSize, 2 * 1024 * 1024);
    assert.equal(fs.statSync(result.outputPath!).size, 2 * 1024 * 1024);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('padToSize 支持单位写法，且小于内容时失败', () => {
  const root = createProject(DEFAULT_FILES);
  try {
    const padded = mergeFirmware({ projectRoot: root, padToSize: '128KB' });
    assert.equal(padded.success, true, padded.message);
    assert.equal(padded.size, 128 * 1024);

    const tooSmall = mergeFirmware({ projectRoot: root, padToSize: '16KB' });
    assert.equal(tooSmall.success, false);
    assert.match(tooSmall.message, /小于内容实际大小/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('分段重叠时给出明确失败信息', () => {
  const root = createProject({
    '0x0': 'bootloader/bootloader.bin',
    '0x2': 'partition_table/partition-table.bin',
  });
  try {
    const result = mergeFirmware({ projectRoot: root });
    assert.equal(result.success, false);
    assert.match(result.message, /分段重叠/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('缺少 flasher_args.json 时提示先编译', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'esmith-merge-'));
  try {
    fs.mkdirSync(path.join(root, 'build'), { recursive: true });
    const result = mergeFirmware({ projectRoot: root });
    assert.equal(result.success, false);
    assert.match(result.message, /请先编译/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('没有 flasher_args.json 时回退解析 flash_args', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'esmith-merge-'));
  try {
    const build = path.join(root, 'build');
    fs.mkdirSync(build, { recursive: true });
    fs.writeFileSync(path.join(build, 'bootloader.bin'), Buffer.from([5]));
    fs.writeFileSync(path.join(build, 'app.bin'), Buffer.from([6, 6]));
    fs.writeFileSync(
      path.join(build, 'flash_args'),
      '--flash_mode dio --flash_freq 40m --flash_size 4MB\n0x1000 bootloader.bin\n0x10000 app.bin\n'
    );
    const result = mergeFirmware({ projectRoot: root, padToFlashSize: true });
    assert.equal(result.success, true, result.message);
    assert.equal(result.size, 4 * 1024 * 1024);
    const buffer = fs.readFileSync(result.outputPath!);
    assert.deepEqual([...buffer.subarray(0x1000, 0x1001)], [5]);
    assert.deepEqual([...buffer.subarray(0x10000, 0x10002)], [6, 6]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('parseSize 支持数字、十六进制与单位', () => {
  assert.equal(parseSize(4096), 4096);
  assert.equal(parseSize('0x1000'), 4096);
  assert.equal(parseSize('4MB'), 4 * 1024 * 1024);
  assert.equal(parseSize('256kb'), 256 * 1024);
  assert.equal(parseSize('1.5MB'), 1024 * 1024 * 1.5);
  assert.equal(parseSize(''), undefined);
  assert.equal(parseSize('abc'), undefined);
  assert.equal(formatBytes(0x100000), '1.00 MB');
});
