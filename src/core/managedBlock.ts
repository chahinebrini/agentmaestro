/**
 * A block AgentMaestro owns inside a file it does not own. Works on bytes: whatever
 * is outside the markers stays exactly as it was, including encoding and newlines.
 */
export interface BlockMarkers { start: string; end: string }

export const HTML_MARKERS: BlockMarkers = { start: '<!-- agentmaestro:start -->', end: '<!-- agentmaestro:end -->' };
export const HASH_MARKERS: BlockMarkers = { start: '# agentmaestro:start', end: '# agentmaestro:end' };

/** All positions of a marker standing alone on its line. */
function markerLines(text: string, marker: string): number[] {
  const found: number[] = [];
  for (let at = text.indexOf(marker); at !== -1; at = text.indexOf(marker, at + marker.length)) {
    const lineStart = text.lastIndexOf('\n', at - 1) + 1;
    const lineEnd = text.indexOf('\n', at);
    if (text.slice(lineStart, lineEnd === -1 ? undefined : lineEnd).trim() === marker) found.push(at);
  }
  return found;
}

/** Insert or replace the block. Throws when the markers are damaged. */
export function upsertBlock(before: Buffer | undefined, body: string, markers: BlockMarkers): Buffer {
  const text = before?.toString('latin1') ?? '';
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const block = Buffer.from(
    [markers.start, ...body.trimEnd().split('\n'), markers.end].join(eol),
    'utf-8',
  ).toString('latin1');

  const starts = markerLines(text, markers.start);
  const ends = markerLines(text, markers.end);
  let next: string;
  if (starts.length === 0 && ends.length === 0) {
    const gap = text === '' ? '' : text.endsWith('\n') ? eol : eol + eol;
    next = text + gap + block + eol;
  } else if (starts.length === 1 && ends.length === 1 && starts[0]! < ends[0]!) {
    next = text.slice(0, starts[0]) + block + text.slice(ends[0]! + markers.end.length);
  } else {
    throw new Error(`the ${markers.start} / ${markers.end} markers are incomplete or repeated; fix them by hand`);
  }
  return Buffer.from(next, 'latin1');
}
