// dpkg-status.js — dpkg status bytes → DpkgStatusSummary (CONTRACTS §2.1).
//
// Pure and synchronous. Reads Package, Architecture, Version, Installed-Size
// and Status from each stanza (field names are case-insensitive); every other
// field, and continuation lines, are skipped. A stanza without a Package
// field is dropped. A stanza without Status gets state ''. A truncated file
// yields whatever complete fields precede the cut.

const decoder = new TextDecoder('utf-8');

/**
 * @param {Uint8Array} bytes
 * @param {number} layer
 * @returns {import('./types.js').DpkgStatusSummary}
 */
export function summarizeDpkgStatus(bytes, layer, maxEntries = Infinity) {
  const text = decoder.decode(bytes);
  const entries = [];
  let cur = null;
  const flush = () => {
    if (cur && cur.name !== null && entries.length < maxEntries) entries.push(cur);
    cur = null;
  };

  let pos = 0;
  while (pos <= text.length) {
    let nl = text.indexOf('\n', pos);
    if (nl < 0) nl = text.length;
    let end = nl;
    if (end > pos && text.charCodeAt(end - 1) === 13) end--;
    const first = text.charCodeAt(pos);
    if (end === pos || isBlank(text, pos, end)) {
      flush();
    } else if (first !== 32 && first !== 9) {
      const colon = text.indexOf(':', pos);
      if (colon > pos && colon < end) {
        const field = text.slice(pos, colon).toLowerCase();
        const value = text.slice(colon + 1, end).trim();
        cur ??= { name: null, arch: null, version: null, installedSizeKb: null, state: '' };
        switch (field) {
          case 'package':
            cur.name = value;
            break;
          case 'architecture':
            cur.arch = value || null;
            break;
          case 'version':
            cur.version = value || null;
            break;
          case 'installed-size':
            cur.installedSizeKb = /^\d+$/.test(value) ? Number(value) : null;
            break;
          case 'status':
            cur.state = value.split(/\s+/)[2] ?? '';
            break;
          default:
            break;
        }
      }
    }
    pos = nl + 1;
  }
  flush();
  return { layer, entries };
}

function isBlank(text, from, to) {
  for (let i = from; i < to; i++) {
    const c = text.charCodeAt(i);
    if (c !== 32 && c !== 9) return false;
  }
  return true;
}
