import { deflateRawSync } from 'node:zlib';

/**
 * A small Excel (.xlsx) writer for the shop's reports, with no third-party dependency. It only writes: plain
 * cells (text, money, whole numbers, dates) with a bold, frozen header row and set column widths. No formulas,
 * no reading, no styles beyond those. Text goes in as inline strings, which Excel never evaluates as formulas,
 * so a customer name like "=1+1" stays text.
 *
 * An .xlsx file is a zip of a few XML parts; `zip()` below writes the standard zip layout (deflate, UTF-8 names).
 */

export type XlsxType = 'text' | 'money' | 'int' | 'datetime' | 'day';
/** money: integer paise, shown in rupees. datetime: a Date, shown in shop time (IST). day: "YYYY-MM-DD". */
export type XlsxValue = string | number | Date | boolean | null | undefined;
export type XlsxCell = XlsxValue | { value: XlsxValue; type?: XlsxType; bold?: boolean };
export type XlsxColumn = { header: string; type?: XlsxType; width?: number };
export type XlsxSheet = { name: string; columns: XlsxColumn[]; rows: XlsxCell[][] };

export const XLSX_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const SHOP_OFFSET_MS = 330 * 60_000; // IST, as in lib/time.ts
const DAY_MS = 86_400_000;
const EXCEL_EPOCH_DAYS = 25_569; // 1970-01-01 as an Excel serial day

// Style ids, in the order of <cellXfs> in STYLES.
const STYLE = { text: 0, header: 1, money: 2, datetime: 3, int: 4, day: 5, bold: 6, boldMoney: 7, boldInt: 8 } as const;

const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<numFmts count="3"><numFmt numFmtId="164" formatCode="&quot;₹&quot;#,##0.00;-&quot;₹&quot;#,##0.00"/><numFmt numFmtId="165" formatCode="dd-mmm-yyyy hh:mm"/><numFmt numFmtId="166" formatCode="dd-mmm-yyyy"/></numFmts>
<fonts count="2"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font><font><b/><sz val="11"/><name val="Calibri"/><family val="2"/></font></fonts>
<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFEFEFEF"/><bgColor indexed="64"/></patternFill></fill></fills>
<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="9">
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>
<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
<xf numFmtId="3" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
<xf numFmtId="166" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>
<xf numFmtId="164" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/>
<xf numFmtId="3" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/>
</cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;

/** Characters XML 1.0 cannot carry at all (most control characters) are dropped; the rest are escaped. */
function xmlText(text: string) {
  return text
    .replace(/[^\t\n\r -퟿-�\u{10000}-\u{10FFFF}]/gu, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 0 → A, 25 → Z, 26 → AA. */
export function columnName(index: number) {
  let name = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return name;
}

/** Excel sheet names: at most 31 characters, none of : \ / ? * [ ], not blank, unique in the workbook. */
function sheetNames(sheets: XlsxSheet[]) {
  const used = new Set<string>();
  return sheets.map((sheet, index) => {
    const base = sheet.name.replace(/[:\\/?*[\]]/g, ' ').replace(/^'+|'+$/g, '').trim().slice(0, 31) || `Sheet${index + 1}`;
    let name = base;
    for (let n = 2; used.has(name.toLowerCase()); n += 1) name = `${base.slice(0, 31 - String(n).length - 1)} ${n}`;
    used.add(name.toLowerCase());
    return name;
  });
}

function inlineString(ref: string, text: string, style: number) {
  const value = xmlText(text);
  const space = /^\s|\s$|\n/.test(text) ? ' xml:space="preserve"' : '';
  return `<c r="${ref}" t="inlineStr"${style ? ` s="${style}"` : ''}><is><t${space}>${value}</t></is></c>`;
}

function cellXml(ref: string, cell: XlsxCell, columnType: XlsxType) {
  const spec = cell !== null && typeof cell === 'object' && !(cell instanceof Date) ? cell : { value: cell };
  const value = spec.value;
  const type = spec.type ?? columnType;
  const bold = spec.bold === true;
  if (value === null || value === undefined || value === '') return '';
  if (typeof value === 'boolean') return inlineString(ref, value ? 'Yes' : 'No', bold ? STYLE.bold : STYLE.text);
  const number = (text: string, style: number) => `<c r="${ref}" s="${style}"><v>${text}</v></c>`;
  if (type === 'money' && typeof value === 'number' && Number.isFinite(value)) {
    // Paise are whole numbers; two decimals in the file keep rupees exact.
    return number((value / 100).toFixed(2), bold ? STYLE.boldMoney : STYLE.money);
  }
  if (type === 'int' && typeof value === 'number' && Number.isFinite(value)) return number(String(Math.trunc(value)), bold ? STYLE.boldInt : STYLE.int);
  if (type === 'datetime' && value instanceof Date && !Number.isNaN(value.getTime())) {
    return number(((value.getTime() + SHOP_OFFSET_MS) / DAY_MS + EXCEL_EPOCH_DAYS).toFixed(8), STYLE.datetime);
  }
  if (type === 'day' && typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const [year, month, day] = value.split('-').map(Number) as [number, number, number];
    return number(String(Date.UTC(year, month - 1, day) / DAY_MS + EXCEL_EPOCH_DAYS), STYLE.day);
  }
  if (typeof value === 'number' && Number.isFinite(value)) return number(String(value), bold ? STYLE.boldInt : STYLE.text);
  const text = value instanceof Date ? value.toISOString() : String(value);
  return inlineString(ref, text, bold ? STYLE.bold : STYLE.text);
}

function sheetXml(sheet: XlsxSheet) {
  const widths = sheet.columns.map((column, index) => {
    const auto = column.type === 'datetime' ? 18 : column.type === 'money' ? 14 : column.type === 'day' ? 13 : Math.min(40, Math.max(10, column.header.length + 2));
    return `<col min="${index + 1}" max="${index + 1}" width="${column.width ?? auto}" customWidth="1"/>`;
  });
  const header = `<row r="1">${sheet.columns.map((column, index) => inlineString(`${columnName(index)}1`, column.header, STYLE.header)).join('')}</row>`;
  const body = sheet.rows.map((row, rowIndex) => {
    const r = rowIndex + 2;
    const cells = row.map((cell, index) => cellXml(`${columnName(index)}${r}`, cell, sheet.columns[index]?.type ?? 'text')).join('');
    return `<row r="${r}">${cells}</row>`;
  });
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>
<cols>${widths.join('')}</cols>
<sheetData>${header}${body.join('')}</sheetData>
</worksheet>`;
}

/** The workbook as .xlsx bytes. Sheets appear in the order given. */
export function buildXlsx(sheets: XlsxSheet[]): Buffer {
  if (!sheets.length) throw new Error('A workbook needs at least one sheet.');
  const names = sheetNames(sheets);
  const sheetParts = sheets.map((_sheet, index) => `/xl/worksheets/sheet${index + 1}.xml`);
  const files: Array<[string, string]> = [
    ['[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
${sheetParts.map((part) => `<Override PartName="${part}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('\n')}
</Types>`],
    ['_rels/.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ['xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets>${names.map((name, index) => `<sheet name="${xmlText(name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join('')}</sheets>
</workbook>`],
    ['xl/_rels/workbook.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets
      .map((_sheet, index) => `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`)
      .join('')}<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`],
    ['xl/styles.xml', STYLES],
    ...sheets.map((sheet, index): [string, string] => [`xl/worksheets/sheet${index + 1}.xml`, sheetXml(sheet)]),
  ];
  return zip(files.map(([name, text]) => [name, Buffer.from(text, 'utf8')]));
}

// ---- zip ------------------------------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(data: Buffer) {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** A zip archive (deflate, UTF-8 names, fixed 1980-01-01 timestamps so the same input gives the same bytes). */
export function zip(files: Array<[string, Buffer]>): Buffer {
  const DOS_DATE = (0 << 9) | (1 << 5) | 1; // 1980-01-01
  const DOS_TIME = 0;
  const UTF8_NAMES = 0x0800;
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, data] of files) {
    const nameBytes = Buffer.from(name, 'utf8');
    const packed = deflateRawSync(data);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(UTF8_NAMES, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(UTF8_NAMES, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30); // extra
    central.writeUInt16LE(0, 32); // comment
    central.writeUInt16LE(0, 34); // disk
    central.writeUInt16LE(0, 36); // internal attributes
    central.writeUInt32LE(0, 38); // external attributes
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, packed);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + packed.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, directory, end]);
}
