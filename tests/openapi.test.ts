import request from 'supertest';
import { describe, expect, it } from 'vitest';

import { createApp } from '../src/app.js';
import { buildOpenApiDocument, requestExamples } from '../src/docs/openapi.js';

type Doc = { paths: Record<string, Record<string, { responses: Record<string, unknown> }>>; components: { schemas: Record<string, unknown> } };

describe('OpenAPI document', () => {
  const document = buildOpenApiDocument() as unknown as Doc;

  it('every request example is accepted by the schema the route validates with', () => {
    expect(requestExamples.length).toBeGreaterThan(20);
    for (const example of requestExamples) {
      const result = example.schema.safeParse(example.value);
      expect(result.success, `${example.where} → "${example.name}": ${result.success ? '' : result.error.message}`).toBe(true);
    }
  });

  it('every $ref points at something that exists', () => {
    const text = JSON.stringify(document);
    for (const match of text.matchAll(/#\/components\/(schemas|responses)\/(\w+)/g)) {
      const [, kind, name] = match;
      const bucket = (document.components as unknown as Record<string, Record<string, unknown>>)[kind!];
      expect(bucket?.[name!], `${match[0]} is missing`).toBeDefined();
    }
  });

  it('documents each operation with at least one success response', () => {
    for (const [path, methods] of Object.entries(document.paths)) {
      for (const [method, op] of Object.entries(methods)) {
        if (method === 'servers') continue;
        expect(Object.keys(op.responses).some((code) => code.startsWith('2')), `${method} ${path}`).toBe(true);
      }
    }
  });

  it('is served at /openapi.json and Swagger UI at /docs', async () => {
    const app = createApp();
    const json = await request(app).get('/openapi.json');
    expect(json.status).toBe(200);
    expect(json.body.openapi).toBe('3.1.0');
    const ui = await request(app).get('/docs/');
    expect(ui.status).toBe(200);
    expect(ui.text).toContain('swagger-ui');
  });

  it('documents routes that really exist (spot check)', async () => {
    const app = createApp();
    // A documented public route answers (even if the catalogue is empty), not 404 ROUTE_NOT_FOUND.
    const res = await request(app).get('/api/v1/categories');
    expect(res.status).toBe(200);
  });
});
