// 备份：一份一致的 SQLite 快照 + 附件目录，打成一个 tar.gz，保留最近 N 份。
//
// 用法：
//   node scripts/backup.mjs
//   环境变量：WETALK_BACKUP_DIR（默认 ./backups）、WETALK_BACKUP_KEEP（默认 7）
//
// 数据库用 VACUUM INTO 取快照，WAL 模式下不需要停服务。

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { db, DATA_DIR } from '../src/db.mjs';

const BACKUP_DIR = path.resolve(process.env.WETALK_BACKUP_DIR ?? 'backups');
const KEEP = Math.max(1, Number(process.env.WETALK_BACKUP_KEEP ?? 7));
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
const out = path.join(BACKUP_DIR, `wetalk-${stamp}.tar.gz`);
const stage = path.join(BACKUP_DIR, `.stage-${stamp}`);

fs.mkdirSync(BACKUP_DIR, { recursive: true });
fs.mkdirSync(stage, { recursive: true });

try {
  // 1) 数据库快照（VACUUM INTO 要求目标文件不存在）
  const snapshot = path.join(stage, 'wetalk.db');
  db.exec(`VACUUM INTO '${snapshot.replace(/'/g, "''")}'`);

  // 2) 附件和头像
  const args = ['-czf', out, '-C', stage, 'wetalk.db'];
  for (const dir of ['files', 'avatars']) {
    const full = path.join(DATA_DIR, dir);
    if (fs.existsSync(full)) args.push('-C', DATA_DIR, dir);
  }

  const res = spawnSync('tar', args, { stdio: 'inherit' });
  if (res.status !== 0) throw new Error(`tar 失败（退出码 ${res.status}）`);

  const size = fs.statSync(out).size;
  console.log(`已备份 → ${out}（${(size / 1048576).toFixed(1)} MB）`);

  // 3) 只留最近 KEEP 份
  const old = fs
    .readdirSync(BACKUP_DIR)
    .filter((f) => /^wetalk-\d{8}-\d{6}\.tar\.gz$/.test(f))
    .sort()
    .reverse()
    .slice(KEEP);
  for (const f of old) {
    fs.rmSync(path.join(BACKUP_DIR, f), { force: true });
    console.log(`删掉旧备份 ${f}`);
  }
} finally {
  fs.rmSync(stage, { recursive: true, force: true });
}
