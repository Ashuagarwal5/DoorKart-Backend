import { Router } from 'express';
import swaggerUi from 'swagger-ui-express';

import { buildOpenApiDocument } from './openapi.js';

/**
 * Swagger UI at /docs and the raw OpenAPI document at /openapi.json. Mounted only when
 * `API_DOCS_ENABLED` allows it (see env.ts): the document describes admin endpoints, so it
 * is off in production unless deliberately switched on.
 */
export const docsRouter = Router();

const document = buildOpenApiDocument();

docsRouter.get('/openapi.json', (_req, res) => {
  res.json(document);
});

docsRouter.use(
  '/docs',
  swaggerUi.serve,
  swaggerUi.setup(document, {
    customSiteTitle: 'DoorKart API',
    swaggerOptions: { persistAuthorization: true, displayRequestDuration: true, tryItOutEnabled: true },
  })
);
