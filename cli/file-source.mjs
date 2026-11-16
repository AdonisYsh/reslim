// file-source.mjs — ImageSource over a file on disk. Node only.

import { open, stat } from 'node:fs/promises';
import { basename } from 'node:path';

const CHUNK = 1 << 20;

/**
 * @param {string} path
 * @returns {Promise<import('../engine/types.js').ImageSource>}
 */
export async function fileSource(path) {
  const { size } = await stat(path);
  return {
    size,
    name: basename(path),
    open(start = 0, end = size) {
      const stop = Math.min(end, size);
      let pos = Math.max(0, start);
      let fh = null;
      const close = async () => {
        if (fh) {
          const f = fh;
          fh = null;
          await f.close();
        }
      };
      return new ReadableStream({
        async pull(controller) {
          if (pos >= stop) {
            await close();
            controller.close();
            return;
          }
          fh ??= await open(path, 'r');
          const want = Math.min(CHUNK, stop - pos);
          const buf = new Uint8Array(want);
          const { bytesRead } = await fh.read(buf, 0, want, pos);
          if (bytesRead === 0) {
            await close();
            controller.error(new Error(`${path}: file ended at byte ${pos}, expected ${stop}`));
            return;
          }
          pos += bytesRead;
          controller.enqueue(bytesRead === want ? buf : buf.subarray(0, bytesRead));
        },
        cancel: close,
      }, { highWaterMark: 0 });
    },
  };
}
