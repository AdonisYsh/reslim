// dump-format.mjs — the JSON form tools/dump-index.mjs writes under fixtures/index/.

/** ImageIndex with captured bytes replaced by their length (no file contents). */
export function forDump(index) {
  return {
    ...index,
    captured: index.captured.map(({ bytes, ...rest }) => ({ ...rest, byteLength: bytes.length })),
  };
}

/** Top-level keys one per line, array elements one per line. */
export function serializeDump(obj) {
  const keys = Object.keys(obj);
  const lines = ['{'];
  keys.forEach((key, i) => {
    const value = obj[key];
    const comma = i < keys.length - 1 ? ',' : '';
    if (Array.isArray(value) && value.length > 0) {
      lines.push(`  ${JSON.stringify(key)}: [`);
      value.forEach((item, j) => lines.push(`    ${JSON.stringify(item)}${j < value.length - 1 ? ',' : ''}`));
      lines.push(`  ]${comma}`);
    } else {
      lines.push(`  ${JSON.stringify(key)}: ${JSON.stringify(value)}${comma}`);
    }
  });
  lines.push('}');
  return `${lines.join('\n')}\n`;
}
