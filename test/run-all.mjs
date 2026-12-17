// 依次跑全部离线测试；任一失败则整体失败。运行：node test/run-all.mjs
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const files = readdirSync(HERE)
  .filter((f) => f.endsWith('.mjs') && f !== 'run-all.mjs')
  .sort();

let failed = 0;
for (const file of files) {
  const started = Date.now();
  const res = spawnSync(process.execPath, [path.join(HERE, file)], { stdio: 'inherit' });
  const ms = Date.now() - started;
  if (res.status === 0) {
    console.log(`PASS ${file} (${ms} ms)`);
  } else {
    failed += 1;
    console.log(`FAIL ${file} (exit ${res.status})`);
  }
}
console.log(`\n${files.length - failed}/${files.length} 通过`);
process.exit(failed === 0 ? 0 : 1);
