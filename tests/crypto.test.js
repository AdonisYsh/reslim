import { test, assert } from './runner.js';
import { isNode } from './env.js';

test('crypto: the tool hashes with SHA-256 only, and has no keys, ciphers, signatures or guessable names (SECURITY.md)', async (t) => {
  if (!isNode) t.skip('Node only');
  const { readdir, readFile } = await import('node:fs/promises');
  const { fileURLToPath } = await import('node:url');
  const root = fileURLToPath(new URL('..', import.meta.url));
  const bad = new RegExp(String.raw`\b(?:create(?:Sign|Verify|Cipher|Decipher|Cipheriv|Decipheriv|Hmac|ECDH|DiffieHellman|DiffieHellmanGroup|PrivateKey|PublicKey|SecretKey)|getDiffieHellman|diffieHellman|generateKey(?:Pair)?(?:Sync)?|generatePrime(?:Sync)?|publicEncrypt|publicDecrypt|privateEncrypt|privateDecrypt|scrypt(?:Sync)?|pbkdf2(?:Sync)?|hkdf(?:Sync)?|pseudoRandomBytes|getCiphers|getHashes|KeyObject|X509Certificate|Certificate)\b|\bcrypto\.(?:sign|verify|hash)\b|\bsubtle\.(?!digest\b)\w+|\bsubtle\[|Math\.random\b`);
  const files = [];
  const walk = async (dir) => {
    for (const e of await readdir(`${root}${dir}`, { withFileTypes: true })) {
      if (e.isDirectory()) await walk(`${dir}/${e.name}`);
      else if (/\.[cm]?js$/.test(e.name)) files.push(`${dir}/${e.name}`);
    }
  };
  for (const dir of ['bin', 'cli', 'engine', 'action']) await walk(dir);
  for (const f of files) {
    const text = await readFile(`${root}${f}`, 'utf8');
    assert.equal(bad.exec(text)?.[0], undefined, f);
    // Every hash names its algorithm as the literal 'sha256' / 'SHA-256': none by a variable, none other.
    for (const m of text.matchAll(/\b(?:createHash|digest)\s*\(\s*([^,)]*)/g)) {
      if (/^digest/.test(m[0]) && !/subtle\.digest/.test(text.slice(m.index - 7, m.index + 6))) continue;
      assert.match(m[1].trim(), /^['"`](?:sha256|SHA-256)['"`]$/, `${f}: ${m[0]}`);
    }
  }
  assert.ok(files.length > 30 && files.some((f) => f.startsWith('engine/pkgdb/')), `${files.length} files read`);
});
