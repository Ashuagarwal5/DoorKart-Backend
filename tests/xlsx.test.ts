import { crc32 as nodeCrc32 } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { buildXlsx, columnName, crc32 } from '../src/lib/xlsx.js';
import { unzip } from './unzip.js';

describe('xlsx writer', () => {
  it('writes a valid zip with every part an Excel workbook needs', () => {
    const files = unzip(buildXlsx([{ name: 'One', columns: [{ header: 'A' }], rows: [['x']] }, { name: 'Two', columns: [{ header: 'B' }], rows: [] }]));
    expect([...files.keys()].sort()).toEqual([
      '[Content_Types].xml', '_rels/.rels', 'xl/_rels/workbook.xml.rels', 'xl/styles.xml', 'xl/workbook.xml', 'xl/worksheets/sheet1.xml', 'xl/worksheets/sheet2.xml',
    ]);
    expect(files.get('xl/workbook.xml')).toContain('<sheet name="One" sheetId="1" r:id="rId1"/><sheet name="Two" sheetId="2" r:id="rId2"/>');
    expect(files.get('xl/_rels/workbook.xml.rels')).toContain('Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles"');
    expect(files.get('[Content_Types].xml')).toContain('PartName="/xl/worksheets/sheet2.xml"');
  });

  it('writes money in rupees, dates in shop time, whole numbers and text', () => {
    const files = unzip(buildXlsx([{
      name: 'Cells',
      columns: [{ header: 'Money', type: 'money' }, { header: 'When', type: 'datetime' }, { header: 'Day', type: 'day' }, { header: 'Count', type: 'int' }, { header: 'Text' }],
      // 2026-12-17 18:30 UTC is midnight on the 18th in India.
      rows: [[12345, new Date('2026-12-17T18:30:00Z'), '2026-12-17', 7, 'Ravi'], [-50, null, undefined, 0, true]],
    }]));
    const sheet = files.get('xl/worksheets/sheet1.xml')!;
    expect(sheet).toContain('<c r="A2" s="2"><v>123.45</v></c>');
    expect(sheet).toContain('<c r="B2" s="3"><v>46374.00000000</v></c>');
    expect(sheet).toContain('<c r="C2" s="5"><v>46373</v></c>');
    expect(sheet).toContain('<c r="D2" s="4"><v>7</v></c>');
    expect(sheet).toContain('<c r="E2" t="inlineStr"><is><t>Ravi</t></is></c>');
    expect(sheet).toContain('<c r="A3" s="2"><v>-0.50</v></c>');
    expect(sheet).toContain('<c r="D3" s="4"><v>0</v></c>');
    expect(sheet).toContain('<c r="E3" t="inlineStr"><is><t>Yes</t></is></c>');
    expect(sheet).not.toContain('r="B3"');
    // Bold header row, frozen.
    expect(sheet).toContain('<c r="A1" t="inlineStr" s="1"><is><t>Money</t></is></c>');
    expect(sheet).toContain('state="frozen"');
  });

  it('keeps formula-looking and markup text as plain, escaped text and drops characters XML cannot hold', () => {
    const files = unzip(buildXlsx([{ name: 'Text', columns: [{ header: 'Name' }], rows: [['=HYPERLINK("http://x")'], ['<b>Tom & "Jerry"</b>'], ['bell\u0007 here'], [' padded ']] }]));
    const sheet = files.get('xl/worksheets/sheet1.xml')!;
    expect(sheet).not.toContain('<f>');
    expect(sheet).toContain('<t>=HYPERLINK(&quot;http://x&quot;)</t>');
    expect(sheet).toContain('<t>&lt;b&gt;Tom &amp; &quot;Jerry&quot;&lt;/b&gt;</t>');
    expect(sheet).toContain('<t>bell here</t>');
    expect(sheet).toContain('<t xml:space="preserve"> padded </t>');
  });

  it('makes sheet names Excel accepts: short, without forbidden characters, unique', () => {
    const files = unzip(buildXlsx([
      { name: 'Cash: 17/12 [day]?', columns: [{ header: 'A' }], rows: [] },
      { name: 'A very long sheet name that goes past the limit', columns: [{ header: 'A' }], rows: [] },
      { name: 'a very long sheet name that goes past the limit', columns: [{ header: 'A' }], rows: [] },
      { name: '   ', columns: [{ header: 'A' }], rows: [] },
    ]));
    const names = [...files.get('xl/workbook.xml')!.matchAll(/<sheet name="([^"]*)"/g)].map((match) => match[1]!);
    expect(names[0]).toBe('Cash  17 12  day');
    expect(names[1]).toBe('A very long sheet name that goe');
    expect(names[2]).toBe('a very long sheet name that g 2');
    expect(names[3]).toBe('Sheet4');
    for (const name of names) expect(name.length).toBeLessThanOrEqual(31);
  });

  it('names columns past Z and matches the standard CRC-32', () => {
    expect([0, 25, 26, 51, 701, 702].map(columnName)).toEqual(['A', 'Z', 'AA', 'AZ', 'ZZ', 'AAA']);
    const sample = Buffer.from('DoorKart ₹ 123', 'utf8');
    expect(crc32(sample)).toBe(nodeCrc32(sample));
    expect(crc32(Buffer.alloc(0))).toBe(0);
  });

  it('gives the same bytes for the same input', () => {
    const sheet = [{ name: 'S', columns: [{ header: 'A' }], rows: [['x']] }];
    expect(buildXlsx(sheet).equals(buildXlsx(sheet))).toBe(true);
  });

  it('refuses an empty workbook', () => {
    expect(() => buildXlsx([])).toThrow(/at least one sheet/);
  });
});

