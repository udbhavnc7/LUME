import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  convertRowsToProjects,
  detectColumns,
  parseCSV,
  validateDataset,
  validateImportProvenance,
} from '../src/services/datasetService';
import type { ImportSourceMetadata } from '../src/types';

const validMetadata: ImportSourceMetadata = {
  sourceName: 'TEST FIXTURE source',
  sourceUrl: 'https://example.invalid/export.csv',
  fetchedAt: '2026-01-15',
  extractionMethod: 'manual-csv-export',
  fileSha256: 'c'.repeat(64)
};

describe('import provenance validation', () => {
  it('rejects missing metadata', () => {
    assert.deepEqual(validateImportProvenance(undefined), ['sourceMetadata is required']);
    assert.deepEqual(validateImportProvenance(null), ['sourceMetadata is required']);
  });

  it('accepts complete valid metadata', () => {
    assert.deepEqual(validateImportProvenance(validMetadata), []);
  });

  it('rejects empty source name', () => {
    const errors = validateImportProvenance({ ...validMetadata, sourceName: '  ' });
    assert.ok(errors.includes('sourceName is required'));
  });

  it('rejects invalid source URL', () => {
    const missing = validateImportProvenance({ ...validMetadata, sourceUrl: '' });
    assert.ok(missing.includes('sourceUrl is required'));

    const badProtocol = validateImportProvenance({ ...validMetadata, sourceUrl: 'ftp://example.invalid/x' });
    assert.ok(badProtocol.includes('sourceUrl must be a valid http(s) URL'));
  });

  it('rejects invalid fetchedAt', () => {
    const missing = validateImportProvenance({ ...validMetadata, fetchedAt: '' });
    assert.ok(missing.includes('fetchedAt is required'));

    const malformed = validateImportProvenance({ ...validMetadata, fetchedAt: '15/01/2026' });
    assert.ok(malformed.includes('fetchedAt must be a valid ISO date (YYYY-MM-DD)'));
  });

  it('rejects missing or malformed extraction method', () => {
    const errors = validateImportProvenance({ ...validMetadata, extractionMethod: '' });
    assert.ok(errors.includes('extractionMethod is required'));
  });

  it('rejects missing or malformed file hash', () => {
    const missing = validateImportProvenance({ ...validMetadata, fileSha256: '' });
    assert.ok(missing.includes('fileSha256 is required'));

    const short = validateImportProvenance({ ...validMetadata, fileSha256: 'abc' });
    assert.ok(short.includes('fileSha256 must be a 64-character SHA-256 hex digest'));
  });

  it('collects all field errors at once', () => {
    const errors = validateImportProvenance({
      sourceName: '',
      sourceUrl: '',
      fetchedAt: '',
      extractionMethod: '',
      fileSha256: ''
    });
    assert.equal(errors.length, 5);
  });
});

describe('CSV records', () => {
  it('preserves quoted headers, multiline fields, commas, escaped quotes and empty cells', () => {
    const input = '\uFEFF"project_id","title","Owner, ""local"""\r\n'
      + 'P1,"Road, ""north""\r\nextension",\r\n\r\n'
      + 'P2,"""Bridge""","A\nB"';
    assert.deepEqual(parseCSV(input), {
      headers: ['project_id', 'title', 'Owner, "local"'],
      rows: [['P1', 'Road, "north"\r\nextension', ''], ['P2', '"Bridge"', 'A\nB']],
    });
  });

  it('still escapes formula prefixes in headers and decoded fields', () => {
    assert.deepEqual(parseCSV('"=sum",b,c,d\r"  +1,2", -3,"@x","=a""b"'), {
      headers: ["'=sum", 'b', 'c', 'd'],
      rows: [["'+1,2", "'-3", "'@x", "'=a\"b"]],
    });
  });

  it('identifies the malformed logical record instead of accepting a partial import', () => {
    const start = 'id,title\n1,"one\ntwo"\n';
    assert.throws(() => parseCSV(start + '2,"unfinished'), /record 3.*unterminated/i);
    assert.throws(() => parseCSV(start + '2,in"side'), /record 3.*quote/i);
    assert.throws(() => parseCSV(start + '2,"done"extra'), /record 3.*quote/i);
    assert.throws(() => parseCSV(start + '2'), /record 3.*expected 2.*1/i);
    assert.throws(() => parseCSV(start + '2,title,extra'), /record 3.*expected 2.*3/i);
  });
});

describe('import column mappings', () => {
  it('checks all required fields even when the file contains only IDs', () => {
    const { headers, rows } = parseCSV('project_id\nP1\nP2');
    const report = validateDataset(rows, headers, detectColumns(headers));
    assert.equal(report.validRecords, 0);
    assert.equal(report.rejectedRecords, 2);
    assert.equal(report.coveragePct, 20);
    assert.deepEqual(report.validationErrors.map(e => e.field), ['title', 'district', 'state', 'stage']);
  });

  it('uses source columns, not mapping order or confidence, for coverage and row checks', () => {
    const { headers, rows } = parseCSV('stage,state,project_id,district,title\nAWARD_SEC23,KA,P1,Udupi,Port');
    const mappings = detectColumns(headers).reverse();
    const report = validateDataset(rows, headers, mappings);
    assert.equal(report.coveragePct, 100);
    assert.equal(report.validRecords, 1);
    assert.deepEqual(report.validationErrors, []);
    assert.equal(convertRowsToProjects(rows, headers, mappings)[0].currentStage, 'AWARD_SEC23');
    const blank = validateDataset([['award', 'KA', 'P1', '  ', 'Port']], headers, mappings);
    assert.equal(blank.rejectedRecords, 1);
    assert.equal(blank.validationErrors[0].field, 'district');
  });

  it('revalidates conflicting, skipped and manually corrected mappings', () => {
    const { headers, rows } = parseCSV('id,title,district,state,status,name\n1,A,D,S,award,B');
    const mappings = detectColumns(headers);
    const check = () => validateDataset(rows, headers, mappings);
    assert.equal(check().validRecords, 0);
    assert.equal(check().coveragePct, 80);
    assert.match(check().validationErrors[0].message, /title/);
    mappings[1].lumeField = '';
    assert.equal(check().validRecords, 1);
    mappings[5].lumeField = '';
    assert.equal(check().rejectedRecords, 1);
    mappings[1].lumeField = 'title';
    mappings[1].confidence = 0;
    assert.equal(check().coveragePct, 100);
    assert.equal(check().validRecords, 1);
  });

  it('rejects ambiguous, missing or reused source columns', () => {
    const headers = ['project_id', 'title', 'district', 'state', 'stage'];
    const rows = [['1', 'Port', 'D', 'S', 'award']];
    const mappings = detectColumns(headers);
    for (const sourceColumn of ['project_id', 'missing']) {
      const edited = mappings.map(m => m.lumeField === 'title' ? { ...m, sourceColumn } : m);
      assert.equal(validateDataset(rows, headers, edited).rejectedRecords, 1);
    }
    assert.equal(validateDataset([[...rows[0], 'B']], [...headers, 'title'], mappings).validRecords, 0);
  });
});
