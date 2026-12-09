// 清理没人引用的附件：先删掉指向已删消息 / 不存在消息的文件行，
// 再删磁盘上没有任何行引用的 blob（附件按 sha256 去重，共享 blob 不会误删）。
//
// 用法：
//   node scripts/gc.mjs          真删
//   node scripts/gc.mjs --dry    只看会删什么
//
// 建议挂在 cron 里每月跑一次；备份（scripts/backup.mjs）要排在它之前或之后都行，
// 因为备份是整目录打包。

import fs from 'node:fs';
import path from 'node:path';
import { all, get, run, FILES_DIR } from '../src/db.mjs';

const dry = process.argv.includes('--dry');
const human = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1024).toFixed(1)} KB`);

let rows = 0;
let bytes = 0;

// 1) 文件行：消息没了，或者消息被删了
const orphans = all(`
  SELECT f.id, f.sha256, f.size
    FROM files f LEFT JOIN messages m ON m.id = f.message_id
   WHERE m.id IS NULL OR m.deleted_at IS NOT NULL
`);
for (const f of orphans) {
  rows += 1;
  bytes += f.size;
  if (!dry) run('DELETE FROM files WHERE id = ?', f.id);
}

// 2) 磁盘：没有任何行引用的 blob
const used = new Set(all('SELECT DISTINCT sha256 FROM files').map((r) => r.sha256));
let blobs = 0;
let blobBytes = 0;
if (fs.existsSync(FILES_DIR)) {
  for (const sub of fs.readdirSync(FILES_DIR)) {
    if (!/^[0-9a-f]{2}$/.test(sub)) continue; // 跳过 .tmp-* 之类
    const dir = path.join(FILES_DIR, sub);
    for (const name of fs.readdirSync(dir)) {
      if (used.has(name)) continue;
      const file = path.join(dir, name);
      const size = fs.statSync(file).size;
      blobs += 1;
      blobBytes += size;
      if (!dry) fs.unlinkSync(file);
    }
  }
}

console.log(`${dry ? '[dry-run] ' : ''}文件行 ${rows} 条（${human(bytes)}），磁盘孤儿 ${blobs} 个（${human(blobBytes)}）`);
if (dry) console.log('这是 dry-run，没有改动任何文件。');
