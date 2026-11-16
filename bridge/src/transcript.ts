export function boundedTranscript(rows: { role: string; text: string }[]) {
  let remaining = 524288;
  return rows
    .slice(-100)
    .reverse()
    .map((row) => {
      const text =
        remaining > 0 ? row.text.slice(-Math.min(remaining, 65536)) : "";
      remaining -= text.length;
      return { ...row, text };
    })
    .filter((r) => r.text)
    .reverse();
}
