// Run: npx tsx src/commands/db-backup.check.ts
import assert from 'node:assert';

import { countTuples } from './db-backup.js';
import { splitLines } from './db-client.js';

assert.equal(countTuples("(1,'a'),(2,'b');"), 2);
assert.equal(countTuples("(1,'),(x'),(2,'it\\'s (y)');"), 2);
assert.equal(countTuples("(1,'back\\\\'),(2,NULL);"), 2);
assert.equal(countTuples("(1,'o''k'),(2,0x28);"), 2);

async function* chunks(): AsyncGenerator<Buffer> {
  const bytes = Buffer.from('ab\ncdé\n\nlast', 'utf8');
  for (const byte of bytes) {
    yield Buffer.from([byte]);
  }
}
const lines: string[] = [];
for await (const line of splitLines(chunks())) {
  lines.push(line);
}
assert.deepEqual(lines, ['ab', 'cdé', '', 'last']);
console.log('ok');
