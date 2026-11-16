// source.js — in-memory ImageSource and stream helpers for tests.

/**
 * @param {Uint8Array} bytes
 * @param {{ name?: string, chunkSize?: number }} [opts]
 * @returns {import('../../engine/types.js').ImageSource & { opened: Array<{ start: number, end: number, pulled: number }> }}
 *   `opened` records every open(start, end) and how many bytes were pulled from it.
 */
export function bytesToSource(bytes, opts = {}) {
  const chunkSize = opts.chunkSize ?? 64 * 1024;
  const source = {
    size: bytes.length,
    name: opts.name ?? 'memory.tar',
    opened: [],
    open(start = 0, end = bytes.length) {
      const stop = Math.min(end, bytes.length);
      let pos = Math.max(0, start);
      const record = { start: pos, end: stop, pulled: 0 };
      source.opened.push(record);
      return new ReadableStream({
        pull(controller) {
          if (pos >= stop) {
            controller.close();
            return;
          }
          const n = Math.min(chunkSize, stop - pos);
          controller.enqueue(bytes.slice(pos, pos + n));
          record.pulled += n;
          pos += n;
        },
      }, { highWaterMark: 0 });
    },
  };
  return source;
}

/** A ReadableStream over `bytes` in chunks of `chunkSize`. */
export function streamOf(bytes, chunkSize = 64 * 1024) {
  return bytesToSource(bytes, { chunkSize }).open();
}

export async function collect(stream) {
  const parts = [];
  let n = 0;
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    n += value.length;
  }
  const out = new Uint8Array(n);
  let off = 0;
  for (const c of parts) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}
