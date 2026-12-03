import { test, assert } from './runner.js';
import { isNode } from './env.js';

test('crypto: the tool hashes with SHA-256 only, and has no keys, ciphers, signatures or guessable names (SECURITY.md)', async (t) => {
  if (!isNode) t.skip('Node only');
  const { readdir, readFile } = await import('node:fs/promises');
  const { fileURLToPath } = await import('node:url');
  const root = fileURLToPath(new URL('..', import.meta.url));
  const bad = /\b(?:createSign|createVerify|createCipheriv|createDecipheriv|createHmac|createECDH|createDiffieHellman|diffieHellman|generateKey(?:Pair)?(?:Sync)?|publicEncrypt|privateDecrypt|createPrivateKey|createPublicKey|pseudoRandomBytes)\b|\bsubtle\.(?!digest\b)\w+|Math\.random\b/;
  let files = 0;
  for (const dir of ['bin', 'cli', 'engine', 'action']) {
    for (const name of await readdir(`${root}${dir}`)) {
      if (!/\.m?js$/.test(name)) continue;
      const text = await readFile(`${root}${dir}/${name}`, 'utf8');
      files++;
      assert.equal(bad.exec(text)?.[0], undefined, `${dir}/${name}`);
      for (const m of text.matchAll(/(?:createHash|subtle\.digest)\(\s*['"`]([^'"`]+)/g)) assert.ok(/^sha-?256$/i.test(m[1]), `${dir}/${name}: ${m[1]}`);
    }
  }
  assert.ok(files > 20, `${files} files read`);
});
