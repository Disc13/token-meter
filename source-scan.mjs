// A failed read is not an empty data set. Retain only complete, successful
// results in memory; replace them normally when a later scan succeeds.
export function createSourceScanner(entries) {
  const previous = new Map();
  function scanSources() {
    const started = performance.now(), records = [], errs = [], sources = {};
    for (const [name, scan] of entries) {
      const last = previous.get(name);
      try {
        const value = scan();
        if (value === null && last?.available) throw new Error('数据文件暂时不可用');
        const recs = value === null ? [] : Array.isArray(value) ? value : value.recs;
        const meta = { records: recs.length, ...(value?.meta || {}), available: value !== null,
          lastSuccessAt: value === null ? null : Date.now(), stale: false };
        previous.set(name, { recs, meta, available: value !== null });
        for (const record of recs) records.push(record);
        sources[name] = meta;
      } catch (error) {
        errs.push(`${name}: ${error.message}`);
        if (last) for (const record of last.recs) records.push(record);
        sources[name] = { ...(last?.meta || { records: 0, lastSuccessAt: null }),
          stale: !!last?.available, error: error.message };
      }
    }
    return { records, errs, sources, ms: Math.round(performance.now() - started) };
  }
  // Codex also has a faster refresh path; its newest successful result must
  // become the fallback used by the next full scan.
  scanSources.remember = (name, recs) => previous.set(name, { recs, available: true,
    meta: { ...(previous.get(name)?.meta || {}), records: recs.length,
      available: true, lastSuccessAt: Date.now(), stale: false } });
  return scanSources;
}
