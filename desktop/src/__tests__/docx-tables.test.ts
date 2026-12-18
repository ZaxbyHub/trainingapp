import { expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { extractDocumentFromFile } from '../../main/backend/ingest/extractors.js';
import { TextChunker } from '../../main/backend/ingest/text-chunker.js';

it('extracts distinct matrices, marked headers, blanks and headerless data through the worker', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tables-'));
  try {
    const zip = new JSZip();
    const row = (cells: string[], header = false) => '<w:tr>' +
      (header ? '<w:trPr><w:tblHeader/></w:trPr>' : '') +
      cells.map(v => '<w:tc>' + (cells.length === 1 ? '<w:tcPr><w:gridSpan w:val="3"/></w:tcPr>' : '') +
        '<w:p><w:r><w:t>' + v + '</w:t></w:r></w:p></w:tc>').join('') + '</w:tr>';
    const matrix = '<w:tbl>' + row(['', 'East', 'West']) + row(['Locations']) +
      row(['Room A. Annex', '', 'X']) + row(['Hall', 'X', '']) + '</w:tbl>';
    zip.file('word/document.xml',
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
      matrix + matrix + '<w:tbl>' + row(['Building']) + row(['Room', 'Level'], true) +
      row(['Lobby', '1']) + '</w:tbl><w:tbl>' + row(['Red', '10']) + row(['Blue', '20']) +
      '</w:tbl></w:body></w:document>');
    const file = path.join(root, 'tables.docx');
    fs.writeFileSync(file, await zip.generateAsync({type: 'nodebuffer'}));
    const {text} = await extractDocumentFromFile(file);
    const chunks = new TextChunker(13, 0).chunkText(text, file);
    expect(chunks.some(c => c.text.includes('(matrix 1) Row: Room A. Annex | East: — | West: X'))).toBe(true);
    expect(chunks.some(c => c.text.includes('(matrix 2) Row: Hall | East: X | West: —'))).toBe(true);
    expect(text).not.toContain('Row: Locations');
    expect(text).toContain('Room: Lobby | Level: 1');
    expect(text).toContain('Red | 10\n\nBlue | 20');
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
}, 30_000);

it('retains newlines between table rows and drops overlap that would overflow', () => {
  const text = 'Red | 10\n\nBlue | 20\n\nOrange | 15';
  expect(new TextChunker().chunkText(text, 'test')[0]!.text).toBe('Red | 10\nBlue | 20\nOrange | 15');
  const chunks = new TextChunker(10, 4).chunkText('A four word intro.\n\nRow name | A: X | B: X', 'test');
  const reversed = new TextChunker(10, 4).chunkText('Color | Deep blue\n\nHere are exactly eight words in this sentence.', 'test');
  expect(reversed[1]!.text).toBe('Here are exactly eight words in this sentence.');
  expect(chunks.every(c => c.text.split(/\s+/).length <= 10)).toBe(true);
});
