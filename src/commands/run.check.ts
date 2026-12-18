// Run: npx tsx src/commands/run.check.ts
import assert from 'node:assert';

import { shellQuote } from './run.js';

assert.equal(
  shellQuote('--config=src/x/prisma.config.ts', 'win32'),
  '--config=src/x/prisma.config.ts',
);
assert.equal(shellQuote('a b', 'win32'), '"a b"');
assert.equal(shellQuote('say "hi"', 'win32'), '"say \\"hi\\""');
assert.equal(shellQuote('a b', 'linux'), "'a b'");
assert.equal(shellQuote("it's", 'linux'), "'it'\\''s'");
assert.equal(shellQuote('$HOME', 'linux'), "'$HOME'");
console.log('ok');
