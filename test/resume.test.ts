import { spawnSync } from 'child_process';
import * as fs from 'fs';

console.log('🧪 Running Omega workflow test...');

if (fs.existsSync('runs')) {
  fs.rmSync('runs', { recursive: true, force: true });
}

const res = spawnSync('npx', ['tsx', 'src/index.ts'], { encoding: 'utf8', timeout: 30000 });
console.log('Exit code:', res.status);
console.log('Stdout:', res.stdout);
console.log('Stderr:', res.stderr);

if (res.status === 0) {
  console.log('🎉 Omega workflow ran successfully!');
} else {
  console.error('❌ Workflow test failed.');
  process.exit(1);
}
