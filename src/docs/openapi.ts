/**
 * The OpenAPI (Swagger) description of the DoorKart API.
 *
 * Request bodies and query strings are NOT written out by hand: they are generated from the
 * same zod schemas the routes validate with, so the documented limits (lengths, patterns,
 * enums, required fields, unknown keys rejected) cannot drift from what the server enforces.
 * Responses are described by hand because the services build them without a schema.
 *
 * Every request example is recorded in `requestExamples` so a test can parse each one with
 * the real schema: an example that the API would reject fails the build.
 */

import { z } from 'zod';

import { listProductsQuerySchema, mostBoughtQuerySchema } from '../modules/catalog/catalog.schemas.js';
import {
  accountAddressBodySchema,
} from '../modules/accounts/account-addresses.schemas.js';
import {
  googleBody,
  profileBody,
  requestOtpBody,
  verifyOtpBody,
} from '../modules/accounts/accounts.routes.js';
import { registrationBodySchema } from '../modules/accounts/accounts.schemas.js';
import { changePasswordBodySchema, loginBodySchema } from '../modules/admin/auth/admin-auth.routes.js';
import { createCategoryBodySchema, updateCategoryBodySchema } from '../modules/admin/categories/admin-categories.schemas.js';
import {
  createBodySchema as createDeliveryAreaBodySchema,
  updateBodySchema as updateDeliveryAreaBodySchema,
} from '../modules/admin/delivery-areas/admin-delivery-areas.module.js';
import {
  changeOrderStatusBodySchema,
  listOrdersQuerySchema,
  recordPaymentBodySchema,
  correctionReasonBodySchema,
  locationCheckBodySchema,
  reopenDeliveryBodySchema,
} from '../modules/admin/orders/admin-orders.schemas.js';
import {
  createProductBodySchema,
  inventoryAdjustmentBodySchema,
  listProductsQuerySchema as adminListProductsQuerySchema,
  updateProductBodySchema,
} from '../modules/admin/products/admin-products.schemas.js';
import { createOrderBodySchema, deliveryCheckBodySchema, quoteBodySchema, TRACKING_TOKEN_HEADER } from '../modules/orders/orders.schemas.js';
import { receivePaymentBody, refundAdvanceBody, reversePaymentBody } from '../modules/admin/payments/payments.schemas.js';
import { createReturnBody, pickupsQuery, reconciliationQuery, returnActionBody, returnListQuery } from '../modules/admin/returns/returns.schemas.js';
import { createCustomerReturnBody, quoteCustomerReturnBody, withdrawCustomerReturnBody } from '../modules/returns/customer-returns.schemas.js';
import {
  appDeliveredBody,
  appFailedBody,
  appMissedBody,
  appPickedUpBody,
  appStartBody,
  assignBody,
  bulkAssignBody,
  correctionBody,
  dayQuery,
  handoverBody,
  ledgerQuery,
  periodQuery,
  reportBody,
  riderHistoryQuery,
  settleBody,
  settlementsQuery,
} from '../modules/admin/riders/riders.schemas.js';
import { paginationQuery } from '../lib/pagination.js';
import { mergeBody } from '../modules/wishlist/wishlist.service.js';
import { createCouponBodySchema, updateCouponBodySchema } from '../modules/coupons/coupons.schemas.js';
import { HOME_SECTIONS, saveHomePageBodySchema } from '../modules/home-page/home-page.schemas.js';

type Json = Record<string, unknown>;

/** Every request example, with the schema it must satisfy. Used by tests/openapi.test.ts. */
export const requestExamples: { where: string; schema: z.ZodType; name: string; value: unknown }[] = [];

// ---------------------------------------------------------------- helpers

/** zod schema -> JSON Schema of what a client SENDS (before transforms such as trimming). */
function jsonSchemaOf(schema: z.ZodType): Json {
  const rest = { ...(z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as Json) };
  delete rest["$schema"];
  return rest;
}

type Example = { summary: string; value: unknown };

function jsonBody(where: string, schema: z.ZodType, examples: Record<string, Example>) {
  for (const [name, example] of Object.entries(examples)) {
    requestExamples.push({ where, schema, name, value: example.value });
  }
  return {
    required: true,
    content: { 'application/json': { schema: jsonSchemaOf(schema), examples } },
  };
}

/** A zod query-string object -> OpenAPI `in: query` parameters. */
function queryParameters(schema: z.ZodType, examples: Record<string, unknown> = {}): Json[] {
  const json = jsonSchemaOf(schema) as { properties?: Record<string, Json>; required?: string[] };
  return Object.entries(json.properties ?? {}).map(([name, property]) => {
    const { description, ...rest } = property as { description?: string } & Json;
    return {
      name,
      in: 'query',
      required: json.required?.includes(name) ?? false,
      ...(description ? { description } : {}),
      schema: rest,
      ...(name in examples ? { example: examples[name] } : {}),
    };
  });
}

const pathParam = (name: string, description: string, example: string): Json => ({
  name,
  in: 'path',
  required: true,
  description,
  schema: { type: 'string' },
  example,
});

const ref = (name: string): Json => ({ $ref: `#/components/schemas/${name}` });
const envelope = (data: Json): Json => ({
  type: 'object',
  required: ['success', 'data'],
  properties: { success: { type: 'boolean', const: true }, data },
});
const page = (item: Json): Json => ({
  type: 'object',
  required: ['items', 'pagination'],
  properties: { items: { type: 'array', items: item }, pagination: ref('Pagination') },
});

const SHARED_ERRORS: Record<number, string> = {
  400: 'ValidationError',
  401: 'Unauthenticated',
  403: 'Forbidden',
  404: 'NotFound',
  409: 'Conflict',
  422: 'Unprocessable',
  429: 'TooManyRequests',
};

type ErrorSpec = number | [status: number, code: string, message: string];

type Operation = {
  tag: string;
  summary: string;
  description?: string;
  security?: 'account' | 'admin' | 'tracking' | 'rider' | 'none';
  parameters?: Json[];
  body?: ReturnType<typeof jsonBody>;
  /** Status of the success response. Defaults to 200. */
  status?: number;
  okDescription?: string;
  /** Schema of `data` in `{ success: true, data }`. */
  data: Json;
  example: unknown;
  errors?: ErrorSpec[];
  extraHeaders?: Json;
};

function operation(o: Operation): Json {
  const security =
    o.security === 'account' ? [{ accountBearer: [] }]
    : o.security === 'admin' ? [{ adminCookie: [] }]
    : o.security === 'tracking' ? [{ trackingToken: [] }]
    : o.security === 'rider' ? [{ riderBearer: [] }]
    : [];

  const responses: Record<string, Json> = {
    [String(o.status ?? 200)]: {
      description: o.okDescription ?? 'Success',
      ...(o.extraHeaders ? { headers: o.extraHeaders } : {}),
      content: {
        'application/json': { schema: envelope(o.data), example: { success: true, data: o.example } },
      },
    },
  };
  for (const spec of o.errors ?? []) {
    if (typeof spec === 'number') {
      responses[String(spec)] = { $ref: `#/components/responses/${SHARED_ERRORS[spec] ?? 'Unprocessable'}` };
    } else {
      const [status, code, message] = spec;
      responses[String(status)] = {
        description: code,
        content: {
          'application/json': {
            schema: ref('ErrorResponse'),
            example: { success: false, error: { code, message } },
          },
        },
      };
    }
  }

  return {
    tags: [o.tag],
    summary: o.summary,
    ...(o.description ? { description: o.description } : {}),
    ...(o.parameters?.length ? { parameters: o.parameters } : {}),
    ...(o.body ? { requestBody: o.body } : {}),
    security,
    responses,
  };
}

/** An Excel download (admin cookie): the file itself on success, the usual JSON error otherwise. */
function download(o: { tag: string; summary: string; parameters: Json[]; filename: string; sheets: string }): Json {
  return {
    tags: [o.tag],
    summary: o.summary,
    description: `Answers with an .xlsx file (\`Content-Disposition: attachment; filename="${o.filename}"\`). Sheets: ${o.sheets}. Built from the same figures as the JSON report.`,
    parameters: o.parameters,
    security: [{ adminCookie: [] }],
    responses: {
      '200': {
        description: 'The Excel file',
        content: { 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': { schema: { type: 'string', format: 'binary' } } },
      },
      '400': { $ref: '#/components/responses/ValidationError' },
      '401': { $ref: '#/components/responses/Unauthenticated' },
      '403': { $ref: '#/components/responses/Forbidden' },
    },
  };
}

// ---------------------------------------------------------------- example data

const ORDER_NUMBER = 'DK-20261104-0001';
const TRACKING_TOKEN = 'k3Jx9vQ2mW7nB5tR8yD1fH4pL6sZ0aCe';
const TRACKING_LIMIT_NOTE =
  'Failed attempts (unknown order number or wrong token) are limited to 30 per 15 minutes per address, counted across restarts and servers; then `429 TOO_MANY_REQUESTS`. Successful requests are not counted.';
const PRODUCT_ID = 'clx9p2k4a0001abcd1234product';
const CATEGORY_ID = 'clx9c2k4a0001abcd1234categ';
const AREA_ID = 'clx9a2k4a0001abcd1234area0';
const ORDER_ID = 'clx9o2k4a0001abcd1234order0';
const NOW = '2026-11-04T09:30:00.000Z';

const exampleProduct = {
  id: PRODUCT_ID,
  name: 'Classmate Notebook A4 (180 pages)',
  slug: 'classmate-notebook-a4-180-pages',
  description: 'Ruled A4 notebook with a hard cover.',
  sku: 'STN-NB-A4-180',
  brand: 'Classmate',
  kind: 'STANDARD',
  mrpPaise: 12000,
  sellingPricePaise: 10500,
  isFeatured: true,
  isNew: false,
  availableQuantity: 42,
  readyQuantity: 42,
  minOrderQuantity: 1,
  inStock: true,
  policy: { delivery: { mode: 'DEFAULT', chargePaise: null }, returnable: true, returnDays: 7 },
  isBackorder: false,
  rating: { average: 4.5, count: 12 },
  variants: [],
  comboComponents: [],
  category: { id: CATEGORY_ID, name: 'Stationery', slug: 'stationery', parent: null },
  images: [{ url: '/uploads/7f3c1a9e-2b4d-4e6f-8a1c-5d9e0b3f7a21.jpg', altText: 'Notebook cover', mediaType: 'IMAGE' }],
};

const exampleHomeSections = HOME_SECTIONS.map((key) => ({ key, visible: true }));
const exampleHomeContent = {
  banner: {
    heading: 'Rakhi gifts are here', text: 'Pay in cash when your order arrives.',
    primaryButton: { label: 'Shop rakhi gifts', target: 'CATEGORY', categoryId: CATEGORY_ID },
    secondaryButton: { label: 'See everything', target: 'SHOP', categoryId: null },
    image: null,
  },
  collections: { title: 'Shop by occasion', text: '', items: [{ categoryId: CATEGORY_ID, title: 'Rakhi', text: 'For brothers and sisters.', imageUrl: null }] },
  rows: [{ categoryId: CATEGORY_ID, title: 'Gift corner', text: '' }],
  sections: exampleHomeSections,
};
const exampleAdminHomePage = { version: 1, content: exampleHomeContent, standard: exampleHomeContent, updatedAt: '2026-12-23T09:00:00.000Z', updatedBy: 'Asha' };
const exampleCoupon = { id: 'cmcoupon0000000000000001', code: 'WELCOME50', type: 'AMOUNT', amountPaise: 5000, percent: null, maxDiscountPaise: null, minimumOrderPaise: 49900, startsOn: '2027-01-01', endsOn: '2027-01-31', maxUses: 100, usesPerCustomer: 1, firstOrderOnly: true, isPublic: true, isActive: true, status: 'ACTIVE', usedCount: 12, discountGivenPaise: 60000, salesPaise: 780000, termsLocked: true, createdAt: '2026-12-23T09:00:00.000Z', updatedAt: '2026-12-23T09:00:00.000Z' };
const wishlistSchema = { type: 'object', properties: { productIds: { type: 'array', items: { type: 'string' } }, limit: { type: 'integer' } } };
const exampleWishlist = { productIds: [PRODUCT_ID], limit: 100 };
const stockAlertsSchema = {
  type: 'object',
  properties: {
    enabled: { type: 'boolean', description: 'False while the shop has back-in-stock messages switched off.' },
    byEmail: { type: 'boolean', description: 'Whether an email comes as well as the inbox message.' },
    days: { type: 'integer', description: 'A request ends after this many days.' }, limit: { type: 'integer' },
    productIds: { type: 'array', items: { type: 'string' } },
  },
};
const exampleStockAlerts = { enabled: true, byEmail: true, days: 90, limit: 50, productIds: [PRODUCT_ID] };

const exampleDeliveryAddress = {
  addressLine1: '12, Gandhi Nagar',
  addressLine2: 'Near Shiv Mandir',
  landmark: 'Opposite the post office',
  area: 'Gandhi Nagar',
  city: 'Pune',
  pincode: '411001',
};

const exampleOrderItem = {
  id: 'clx9i2k4a0001abcd1234item00',
  variantId: null,
  packLabel: null,
  components: [],
  productId: PRODUCT_ID,
  productName: 'Classmate Notebook A4 (180 pages)',
  sku: 'STN-NB-A4-180',
  productImage: '/uploads/7f3c1a9e-2b4d-4e6f-8a1c-5d9e0b3f7a21.jpg',
  unitPricePaise: 10500,
  quantity: 2,
  lineTotalPaise: 21000,
};

const examplePublicOrder = {
  orderNumber: ORDER_NUMBER,
  orderStatus: 'PLACED',
  paymentMethod: 'COD',
  paymentStatus: 'PENDING',
  customerName: 'Asha Sharma',
  customerPhone: '9876543210',
  deliveryAddress: exampleDeliveryAddress,
  deliveryAreaId: AREA_ID,
  items: [exampleOrderItem],
  subtotalPaise: 21000,
  deliveryChargePaise: 2000,
  discountPaise: 0,
  grandTotalPaise: 23000,
  statusHistory: [{ status: 'PLACED', note: null, createdAt: NOW }],
  createdAt: NOW,
  updatedAt: NOW,
  cancelledAt: null,
};

const examplePagination = { page: 1, limit: 20, total: 1, totalPages: 1 };

const DAILY_CODE_LIMIT_NOTE =
  'At most 20 wrong codes per email in any 24 hours, counted across all codes (asking for a new one does not reset it). ' +
  'Past that, asking for and checking codes both answer 429 with `details.reason` = `DAILY_CODE_LIMIT`.';

const exampleProfile = {
  id: 'clx9u2k4a0001abcd1234accnt',
  email: 'asha@example.com',
  fullName: 'Asha Sharma',
  mobile: '+919876543210',
  emailVerified: true,
  mobileVerified: false,
  googleLinked: false,
  isActive: true,
};

const exampleSavedAddress = {
  id: 'clx9d2k4a0001abcd1234addr00',
  label: 'Home',
  isDefault: true,
  fullName: 'Asha Sharma',
  phone: '9876543210',
  addressLine1: '12, Gandhi Nagar',
  addressLine2: 'Near Shiv Mandir',
  landmark: 'Opposite the post office',
  city: 'Pune',
  pincode: '411001',
  deliveryAreaId: AREA_ID,
};

const exampleDeliveryArea = {
  id: AREA_ID,
  name: 'Gandhi Nagar',
  pincode: '411001',
  pincodes: ['411001', '411002'],
  maxDeliveryRadiusKm: null,
  deliveryChargePaise: 2000,
  minimumOrderPaise: 10000,
  freeDeliveryThresholdPaise: 50000,
};

const exampleAdmin = { id: 'clx9m2k4a0001abcd1234admin0', name: 'Shop Owner', email: 'owner@doorkart.in', role: 'SUPER_ADMIN' };

const exampleAdminOrderItem = {
  id: ORDER_ID,
  orderNumber: ORDER_NUMBER,
  customerName: 'Asha Sharma',
  customerPhone: '9876543210',
  addressLine1: '12 MG Road',
  area: 'Gandhi Nagar',
  city: 'Jaipur',
  pincode: '302015',
  subtotalPaise: 21000,
  deliveryChargePaise: 2000,
  discountPaise: 0,
  grandTotalPaise: 23000,
  paymentMethod: 'COD',
  paymentStatus: 'PENDING',
  orderStatus: 'PLACED',
  createdAt: NOW,
  deliveredAt: null,
  itemCount: 2,
  statusHistory: [{ status: 'PLACED', createdAt: NOW, byCustomer: true }],
  allowedNextStatuses: ['CONFIRMED', 'CANCELLED'],
  canCollectPayment: false,
};

const exampleAdminOrderDetail = {
  ...examplePublicOrder,
  id: ORDER_ID,
  customerId: null,
  allowedNextStatuses: ['CONFIRMED', 'CANCELLED'],
  canCollectPayment: false,
  statusHistory: [{ status: 'PLACED', note: null, createdAt: NOW, changedBy: null }],
  paymentHistory: [],
};

const exampleAdminCategory = {
  id: CATEGORY_ID,
  name: 'Stationery',
  slug: 'stationery',
  description: 'Notebooks, pens and office supplies',
  imageUrl: null,
  displayOrder: 1,
  isActive: true,
  parentId: null,
  parentName: null,
  childCount: 0,
  productCount: 12,
  createdAt: NOW,
  updatedAt: NOW,
};

const exampleAdminProduct = {
  ...exampleProduct,
  categoryId: CATEGORY_ID,
  stockQuantity: 50,
  reservedQuantity: 8,
  availableQuantity: 42,
  lowStockThreshold: 5,
  isLowStock: false,
  waitingCount: 4,
  isActive: true,
  allowBackorder: false,
  procurementCostPaise: 8000,
  gstRatePercent: 12,
  hsnCode: '4820',
  weightGrams: 350,
  lengthMm: 297,
  widthMm: 210,
  heightMm: 12,
  images: [{ id: 'clx9g2k4a0001abcd1234image0', url: '/uploads/7f3c1a9e-2b4d-4e6f-8a1c-5d9e0b3f7a21.jpg', mediaType: 'IMAGE', altText: 'Notebook cover', displayOrder: 0 }],
  createdAt: NOW,
  updatedAt: NOW,
};

const exampleAdminArea = { ...exampleDeliveryArea, isActive: true, createdAt: NOW, updatedAt: NOW };

// ---------------------------------------------------------------- component schemas

const money = (description: string): Json => ({ type: 'integer', minimum: 0, description: `${description} in paise (₹1 = 100 paise).` });
const str = (extra: Json = {}): Json => ({ type: 'string', ...extra });
const nullableStr = (extra: Json = {}): Json => ({ type: ['string', 'null'], ...extra });
const dateTime: Json = { type: 'string', format: 'date-time' };
const ORDER_STATUSES = ['PLACED', 'CONFIRMED', 'PACKED', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED', 'DELIVERY_FAILED'];
const PAYMENT_STATUSES = ['PENDING', 'COLLECTED', 'REFUNDED'];

const schemas: Record<string, Json> = {
  ErrorResponse: {
    type: 'object',
    required: ['success', 'error'],
    properties: {
      success: { type: 'boolean', const: false },
      error: {
        type: 'object',
        required: ['code', 'message'],
        properties: {
          code: str({ description: 'Stable machine-readable code. Clients switch on this, not on the message.', example: 'OUT_OF_STOCK' }),
          message: str({ description: 'Human-readable explanation, safe to show to the customer.' }),
          details: { description: 'Optional extra context. For VALIDATION_ERROR: a list of { field, message }.' },
        },
      },
    },
  },
  Pagination: {
    type: 'object',
    required: ['page', 'limit', 'total', 'totalPages'],
    properties: {
      page: { type: 'integer', minimum: 1 },
      limit: { type: 'integer', minimum: 1 },
      total: { type: 'integer', minimum: 0 },
      totalPages: { type: 'integer', minimum: 0 },
    },
  },
  Category: {
    type: 'object',
    properties: {
      id: str(), name: str(), slug: str(), description: nullableStr(), imageUrl: nullableStr(),
      displayOrder: { type: 'integer' }, parentId: nullableStr(),
    },
  },
  DeliveryArea: {
    type: 'object',
    properties: {
      id: str(), name: str(), pincode: nullableStr({ description: 'The first of pincodes, kept for older apps.' }),
      pincodes: { type: 'array', items: str(), description: 'Every 6-digit pincode this area serves. One pincode belongs to at most one active area.' },
      maxDeliveryRadiusKm: { type: ['integer', 'null'], description: 'Optional straight-line limit from the shop in km; addresses then need a map pin, or the order waits for a phone check.' },
      deliveryChargePaise: money('Delivery charge'),
      minimumOrderPaise: { ...money('Minimum order value'), type: ['integer', 'null'], description: 'Minimum order value in paise; null = no minimum.' },
      freeDeliveryThresholdPaise: { ...money('Free-delivery threshold'), type: ['integer', 'null'], description: 'Order value in paise from which delivery is free; null = never free.' },
    },
  },
  Product: {
    type: 'object',
    description: 'What a customer sees. Stock is shown as availability, never as raw stock/reserved numbers.',
    properties: {
      id: str(), name: str(), slug: str(), description: str(), sku: str(), brand: nullableStr(),
      kind: { type: 'string', enum: ['STANDARD', 'COMBO'] },
      mrpPaise: money('MRP'), sellingPricePaise: money('Selling price right now: the sale price while a timed sale runs, otherwise the regular price'),
      regularPricePaise: money('Regular selling price, without any sale'),
      salePricePaise: { type: ['integer', 'null'], description: 'The sale price, only while a timed sale is running (otherwise null).' },
      saleEndsAt: { ...dateTime, type: ['string', 'null'], description: 'When the running sale ends, for a countdown (otherwise null).' },
      isFeatured: { type: 'boolean' }, isNew: { type: 'boolean' },
      availableQuantity: { type: 'integer', minimum: 0 },
      readyQuantity: { type: 'integer', minimum: 0, description: 'Units that can ship now. Lower than availableQuantity while backorders wait for stock.' },
      minOrderQuantity: { type: 'integer', minimum: 1, maximum: 100, description: 'The fewest pieces one order may contain (1 = no minimum), counted across all lines of this product: a pack line counts quantity x unitsPerPack. For a combo it counts combo units. Placing an order below it answers 422 BELOW_MINIMUM_QUANTITY with details { productId, minimumQuantity, orderedPieces, shortfalls }.' },
      inStock: { type: 'boolean', description: 'True when at least minOrderQuantity can be ordered now.' },
      policy: {
        type: 'object',
        description: 'What the customer is promised for this product today. Each order line keeps its own copy at purchase.',
        properties: {
          delivery: { type: 'object', properties: { mode: str({ enum: ['DEFAULT', 'FREE', 'CUSTOM'] }), chargePaise: { type: ['integer', 'null'], description: 'CUSTOM only: this item\'s own delivery charge.' } } },
          returnable: { type: 'boolean' },
          returnDays: { type: ['integer', 'null'], description: 'Days after delivery a return can be asked for; null when not returnable.' },
        },
      },
      isBackorder: { type: 'boolean' },
      rating: { type: ['object', 'null'], description: 'Average of the reviews shown on the product page; null when there are none or reviews are switched off.', properties: { average: { type: 'number' }, count: { type: 'integer' } } },
      variants: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'Pack sizes, if the product has any.' },
      comboComponents: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'Contents, for COMBO products.' },
      category: { type: 'object', additionalProperties: true },
      images: { type: 'array', items: { type: 'object', properties: { url: str(), altText: nullableStr(), mediaType: { type: 'string', enum: ['IMAGE', 'VIDEO'] } } } },
    },
  },
  OrderItem: {
    type: 'object',
    description: 'A snapshot taken when the order was placed. Later product edits never change it.',
    properties: {
      id: str(), variantId: nullableStr(), packLabel: nullableStr(),
      components: { type: 'array', items: { type: 'object', additionalProperties: true } },
      productId: str(), productName: str(), sku: str(), productImage: nullableStr(),
      unitPricePaise: money('Unit price'), quantity: { type: 'integer', minimum: 1 }, lineTotalPaise: money('Line total'),
    },
  },
  Order: {
    type: 'object',
    description: 'The customer-facing order. The tracking token is only returned by order creation.',
    properties: {
      orderNumber: str({ pattern: '^(DK|BN)-\\d{8}-\\d{4,}$' }),
      orderStatus: { type: 'string', enum: ORDER_STATUSES },
      paymentMethod: { type: 'string', enum: ['COD'] },
      paymentStatus: { type: 'string', enum: PAYMENT_STATUSES, description: 'Independent from orderStatus: DELIVERED does not mean paid.' },
      customerName: str(), customerPhone: str(),
      deliveryAddress: { type: 'object', additionalProperties: true },
      deliveryAreaId: nullableStr(),
      items: { type: 'array', items: ref('OrderItem') },
      subtotalPaise: money('Subtotal'), deliveryChargePaise: money('Delivery charge'),
      discountPaise: money('Discount'), couponCode: nullableStr({ description: 'The coupon used, if any.' }), grandTotalPaise: money('Grand total'),
      statusHistory: { type: 'array', items: { type: 'object', properties: { status: { type: 'string', enum: ORDER_STATUSES }, note: nullableStr(), createdAt: dateTime } } },
      createdAt: dateTime, updatedAt: dateTime, cancelledAt: { ...dateTime, type: ['string', 'null'] },
    },
  },
  PlacedOrder: {
    allOf: [ref('Order'), { type: 'object', required: ['trackingToken'], properties: { trackingToken: str({ description: `Shown once; the server keeps only its hash. Send it in the ${TRACKING_TOKEN_HEADER} header to read or cancel this order without signing in.` }) } }],
  },
  AccountProfile: {
    type: 'object',
    properties: {
      id: str(), email: str({ format: 'email' }), fullName: nullableStr(), mobile: nullableStr({ description: 'E.164, e.g. +919876543210' }),
      emailVerified: { type: 'boolean' }, mobileVerified: { type: 'boolean' }, googleLinked: { type: 'boolean' }, isActive: { type: 'boolean' },
    },
  },
  AccountSession: {
    type: 'object',
    properties: {
      token: str({ description: 'Bearer token. Shown once; send as `Authorization: Bearer <token>`. Valid for 30 days.' }),
      expiresAt: dateTime,
      account: ref('AccountProfile'),
    },
  },
  SavedAddress: {
    type: 'object',
    properties: {
      id: str(), label: { type: 'string', enum: ['Home', 'Work', 'Other'] }, isDefault: { type: 'boolean' },
      fullName: str(), phone: str(), addressLine1: str(), addressLine2: str(), landmark: str(), city: str(),
      pincode: str(), deliveryAreaId: nullableStr(),
    },
  },
  AdminUser: {
    type: 'object',
    properties: { id: str(), name: str(), email: str({ format: 'email' }), role: { type: 'string', enum: ['SUPER_ADMIN', 'ADMIN'] } },
  },
  AdminOrderListItem: {
    type: 'object',
    properties: {
      id: str(), orderNumber: str(), customerName: str(), customerPhone: str(), addressLine1: str(), area: str(), city: str(), pincode: str(),
      subtotalPaise: money('Subtotal'), deliveryChargePaise: money('Delivery charge'), discountPaise: money('Discount'), grandTotalPaise: money('Grand total'),
      paymentMethod: { type: 'string', enum: ['COD'] }, paymentStatus: { type: 'string', enum: PAYMENT_STATUSES },
      orderStatus: { type: 'string', enum: ORDER_STATUSES }, createdAt: dateTime, deliveredAt: { ...dateTime, type: ['string', 'null'] },
      itemCount: { type: 'integer' },
      statusHistory: { type: 'array', items: { type: 'object', properties: { status: { type: 'string', enum: ORDER_STATUSES }, createdAt: dateTime, byCustomer: { type: 'boolean' } } }, description: 'When the order reached each status, oldest first.' },
      allowedNextStatuses: { type: 'array', items: { type: 'string', enum: ORDER_STATUSES }, description: 'The status changes the server will accept right now.' },
      canCollectPayment: { type: 'boolean' },
    },
  },
  ReturnCase: {
    type: 'object',
    description: 'A return or refund case. The full case also carries its items, the order and every action (`events`).',
    additionalProperties: true,
    properties: {
      id: { type: 'string' }, orderId: { type: 'string' },
      kind: { type: 'string', enum: ['RETURN_ONLY', 'REFUND_ONLY', 'RETURN_REFUND'] },
      status: { type: 'string', enum: ['REQUESTED', 'APPROVED', 'REJECTED', 'COMPLETED', 'WITHDRAWN'] },
      goodsStage: { type: 'string', enum: ['NOT_NEEDED', 'WAITING', 'PICKUP_SCHEDULED', 'PICKED_UP', 'RECEIVED', 'WITH_CUSTOMER'] },
      refundTiming: { type: 'string', enum: ['AT_PICKUP', 'AFTER_INSPECTION'] },
      requestedAmountPaise: { type: 'integer' }, approvedAmountPaise: { type: ['integer', 'null'] },
      refundMethod: { type: 'string', enum: ['CASH', 'UPI', 'BANK_TRANSFER', 'CARD', 'OTHER'] },
      pickupRider: { type: ['object', 'null'], properties: { id: { type: 'string' }, name: { type: 'string' } } },
      refundPaidAt: { type: ['string', 'null'], format: 'date-time' }, payoutReference: { type: ['string', 'null'] },
      requestedBy: { type: 'string', enum: ['SHOP', 'CUSTOMER'], description: 'CUSTOMER: sent by the customer from the app.' },
      customerReason: { type: ['string', 'null'], enum: ['DAMAGED', 'WRONG_ITEM', 'NOT_AS_DESCRIBED', 'NO_LONGER_NEEDED', 'OTHER', null] },
      customerDetails: { type: ['string', 'null'], description: 'The customer\'s own words, for customer requests.' },
      customerRejectionReason: { type: ['string', 'null'], description: 'What the customer was told when the case was rejected. The staff note stays private.' },
      withdrawnAt: { type: ['string', 'null'], format: 'date-time' },
      deliveryRefundPaise: { type: 'integer', description: 'Part of the requested amount that is the order\'s delivery charge (refunded at most once per order).' },
    },
  },
  CustomerReturnCase: {
    type: 'object',
    description: 'A return case as the customer sees it. Never carries staff names, staff notes, payout references or rider details.',
    properties: {
      id: { type: 'string' }, reference: { type: 'string', example: 'RT-4F2A9C' },
      status: { type: 'string', enum: ['REQUESTED', 'APPROVED', 'REJECTED', 'COMPLETED', 'WITHDRAWN'] },
      kind: { type: 'string', enum: ['RETURN_ONLY', 'REFUND_ONLY', 'RETURN_REFUND'] },
      requestedBy: { type: 'string', enum: ['SHOP', 'CUSTOMER'], description: 'SHOP: opened by the shop for the customer.' },
      reason: { type: ['string', 'null'], enum: ['DAMAGED', 'WRONG_ITEM', 'NOT_AS_DESCRIBED', 'NO_LONGER_NEEDED', 'OTHER', null] },
      details: { type: ['string', 'null'] },
      requestedAmountPaise: money('Refund asked for (worked out by the server)'),
      approvedAmountPaise: { type: ['integer', 'null'], description: 'Refund the shop approved, in paise; null until approved.' },
      refundTiming: { type: ['string', 'null'], enum: ['AT_PICKUP', 'AFTER_INSPECTION', null] },
      refundPaidPaise: { type: ['integer', 'null'] }, refundPaidAt: { type: ['string', 'null'], format: 'date-time' },
      goodsStage: { type: 'string', enum: ['NOT_NEEDED', 'WAITING', 'PICKUP_SCHEDULED', 'PICKED_UP', 'RECEIVED'] },
      pickupDate: { type: ['string', 'null'], description: 'Shop day (YYYY-MM-DD) of the planned pickup.' }, pickupSlot: { type: ['string', 'null'] },
      rejectionReason: { type: ['string', 'null'], description: 'Why the shop said no, as written for the customer.' },
      canWithdraw: { type: 'boolean' },
      items: { type: 'array', items: { type: 'object', properties: { orderItemId: { type: 'string' }, productName: { type: 'string' }, packLabel: { type: ['string', 'null'] }, productImage: { type: ['string', 'null'] }, quantity: { type: 'integer' }, receivedQuantity: { type: ['integer', 'null'] } } } },
      createdAt: { type: 'string', format: 'date-time' }, withdrawnAt: { type: ['string', 'null'], format: 'date-time' },
    },
  },
  RiderSummary: {
    type: 'object',
    properties: {
      id: { type: 'string' }, name: { type: 'string' }, email: { type: 'string' }, isActive: { type: 'boolean' },
      openDeliveries: { type: 'integer' }, openPickups: { type: 'integer' },
      cashInHandPaise: { type: 'integer', description: 'Cash collected and not yet handed to the shop. Negative means the shop owes the rider.' },
    },
  },
  RiderCashEntry: {
    type: 'object',
    description: 'A permanent ledger entry (the database refuses edits and deletes).',
    properties: {
      id: { type: 'string' },
      type: { type: 'string', enum: ['COD_COLLECTED', 'REFUND_PAID', 'HANDOVER', 'CORRECTION'] },
      amountPaise: { type: 'integer', description: 'Signed: positive adds to the cash the rider holds, negative takes from it.' },
      note: { type: ['string', 'null'] }, recordedByName: { type: 'string' },
      happenedAt: { type: 'string', format: 'date-time' }, createdAt: { type: 'string', format: 'date-time' },
      order: { type: ['object', 'null'], properties: { id: { type: 'string' }, orderNumber: { type: 'string' } } },
      returnReference: { type: ['string', 'null'] },
    },
  },
  RiderActionResult: {
    type: 'object',
    description: 'The answer to a rider order action. REPLAYED means this request key had already done it (the header `Idempotent-Replayed: true` says the same); `appliedAt` is when it was done, and `order` is the order as it is now, not a second result.',
    properties: {
      result: { type: 'string', enum: ['APPLIED', 'REPLAYED'] },
      appliedAt: { type: 'string', format: 'date-time' },
      order: {
        type: ['object', 'null'],
        description: 'Null only for a replay after the order moved to another rider.',
        properties: {
          id: { type: 'string' }, orderNumber: { type: 'string' }, orderStatus: { type: 'string' }, paymentStatus: { type: 'string' },
          grandTotalPaise: { type: 'integer' }, amountPaidPaise: { type: 'integer' }, amountDuePaise: { type: 'integer' },
        },
      },
      attemptKey: { type: ['string', 'null'], description: 'The order\'s attempt key now: send it with the next action on this order.' },
      cashInHandPaise: { type: 'integer' },
    },
  },
  RiderPickupResult: {
    type: 'object',
    description: 'The answer to a rider pickup step; REPLAYED as for order actions.',
    properties: {
      result: { type: 'string', enum: ['APPLIED', 'REPLAYED'] },
      appliedAt: { type: 'string', format: 'date-time' },
      pickup: {
        type: ['object', 'null'],
        properties: { id: { type: 'string' }, reference: { type: 'string' }, goodsStage: { type: 'string' }, refundPaid: { type: 'boolean' } },
      },
      attemptKey: { type: ['string', 'null'] },
      cashInHandPaise: { type: 'integer' },
    },
  },
  RiderHistoryEvent: {
    type: 'object',
    description: 'One piece of the rider\'s finished work. Never carries phone numbers, addresses, staff or other riders\' names, why a task was moved, staff notes or customer flags.',
    properties: {
      type: { type: 'string', enum: ['DELIVERED', 'DELIVERY_FAILED', 'PICKED_UP', 'PICKUP_MISSED', 'MOVED_AWAY'] },
      at: { type: 'string', format: 'date-time' },
      orderNumber: { type: 'string' }, returnReference: { type: ['string', 'null'] },
      customerName: { type: 'string' }, area: { type: 'string' },
      cashPaise: { type: ['integer', 'null'], description: 'Cash this rider took (delivered) or handed back (picked up) for this task in the period.' },
      reason: { type: ['string', 'null'], description: 'The rider\'s own reason for a failed delivery or a missed pickup.' },
      recordedBy: { type: 'string', enum: ['YOU', 'SHOP'] },
    },
  },
  AdminOrder: {
    allOf: [ref('Order'), {
      type: 'object',
      properties: {
        id: str(), customerId: nullableStr(),
        allowedNextStatuses: { type: 'array', items: { type: 'string', enum: ORDER_STATUSES }, description: 'The status changes the server will accept right now.' },
        canCollectPayment: { type: 'boolean' },
        paymentHistory: { type: 'array', items: { type: 'object', additionalProperties: true } },
      },
    }],
  },
  AdminCategory: {
    type: 'object',
    properties: {
      id: str(), name: str(), slug: str(), description: nullableStr(), imageUrl: nullableStr(), displayOrder: { type: 'integer' },
      isActive: { type: 'boolean' }, parentId: nullableStr(), parentName: nullableStr(),
      childCount: { type: 'integer' }, productCount: { type: 'integer' },
      depth: { type: 'integer', description: '1 for a top-level category, 2 for its child, and so on.' },
      path: { type: 'array', items: str(), description: 'Names from the top level down to this category.' },
      createdAt: dateTime, updatedAt: dateTime,
    },
  },
  AdminProduct: {
    allOf: [ref('Product'), {
      type: 'object',
      description: 'Adds the real stock numbers and cost data that customers never see.',
      properties: {
        categoryId: str(), stockQuantity: { type: 'integer' }, reservedQuantity: { type: 'integer' },
        lowStockThreshold: { type: 'integer' }, isLowStock: { type: 'boolean' }, waitingCount: { type: 'integer', description: 'Customers who asked to be told when it is back in stock.' }, isActive: { type: 'boolean' }, allowBackorder: { type: 'boolean' },
        salePricePaise: { type: ['integer', 'null'], description: 'Timed sale price. Set with saleStartsAt and saleEndsAt, or all three null.' },
        saleStartsAt: { ...dateTime, type: ['string', 'null'] }, saleEndsAt: { ...dateTime, type: ['string', 'null'] },
        saleStatus: { type: 'string', enum: ['NONE', 'SCHEDULED', 'ACTIVE', 'ENDED'] },
        procurementCostPaise: { type: ['integer', 'null'] }, gstRatePercent: { type: ['integer', 'null'], enum: [0, 5, 12, 18, 28, null] },
        hsnCode: nullableStr(), weightGrams: { type: ['integer', 'null'] }, lengthMm: { type: ['integer', 'null'] },
        widthMm: { type: ['integer', 'null'] }, heightMm: { type: ['integer', 'null'] },
        createdAt: dateTime, updatedAt: dateTime,
      },
    }],
  },
  AdminDeliveryArea: {
    allOf: [ref('DeliveryArea'), { type: 'object', properties: { isActive: { type: 'boolean' }, createdAt: dateTime, updatedAt: dateTime } }],
  },
  Dashboard: {
    type: 'object',
    properties: {
      today: { type: 'object', properties: { start: dateTime, end: dateTime } },
      todayOrders: { type: 'integer' }, pendingOrders: { type: 'integer', description: 'PLACED + CONFIRMED + PACKED' },
      outForDeliveryOrders: { type: 'integer' }, deliveredToday: { type: 'integer' },
      todayRevenuePaise: money('Revenue'), cashCollectedTodayPaise: money('Cash collected today'), cashPendingPaise: money('Cash still to collect'),
      deliveredUnpaidOrders: { type: 'integer' }, lowStockCount: { type: 'integer' },
      ordersByStatus: { type: 'object', additionalProperties: { type: 'integer' } },
      recentOrders: { type: 'array', items: { type: 'object', additionalProperties: true } },
      lowStockProducts: { type: 'array', items: { type: 'object', additionalProperties: true } },
      dailySales: {
        type: 'array', description: 'The last 30 shop days, oldest first',
        items: { type: 'object', properties: { day: { type: 'string', format: 'date' }, orders: { type: 'integer' }, delivered: { type: 'integer' }, revenuePaise: money('Delivered that day'), collectedPaise: money('Collected that day') } },
      },
      topProducts: {
        type: 'array', description: 'Most ordered in the last 30 days, cancelled and failed orders left out',
        items: { type: 'object', properties: { productId: { type: 'string' }, name: { type: 'string' }, sku: { type: 'string' }, quantity: { type: 'integer' }, salesPaise: money('Line totals') } },
      },
    },
  },
};

const errorResponse = (description: string, code: string, message: string, details?: unknown): Json => ({
  description,
  content: {
    'application/json': {
      schema: ref('ErrorResponse'),
      example: { success: false, error: { code, message, ...(details === undefined ? {} : { details }) } },
    },
  },
});

const responses: Record<string, Json> = {
  ValidationError: errorResponse('The request is not valid. `details` lists each bad field.', 'VALIDATION_ERROR', 'The request is not valid.', [
    { field: 'customer.mobile', message: 'Enter a valid 10-digit Indian mobile number' },
  ]),
  Unauthenticated: errorResponse('Missing, expired or invalid sign-in.', 'UNAUTHENTICATED', 'Please sign in to continue.'),
  Forbidden: errorResponse('Signed in, but not allowed to do this.', 'FORBIDDEN', 'You do not have permission to do this.'),
  NotFound: errorResponse('The thing asked for does not exist.', 'ORDER_NOT_FOUND', 'This order does not exist.'),
  Conflict: errorResponse('Valid request that conflicts with current state.', 'OUT_OF_STOCK', 'Classmate Notebook A4 only has 1 left.'),
  Unprocessable: errorResponse('Well-formed request that breaks a business rule.', 'MINIMUM_ORDER_NOT_MET', 'The minimum order for this area is ₹100.'),
  TooManyRequests: errorResponse('Rate limit reached. Wait and retry.', 'TOO_MANY_REQUESTS', 'Too many attempts. Please wait a few minutes and try again.'),
};

// ---------------------------------------------------------------- operations

const REQUEST_ID = '3f2b8c1e-7a4d-4e9b-9c2a-1d5e8f7a6b40';
/** An attempt key as /rider/today gives it (opaque to clients). */
const ATTEMPT_KEY = 'a1.5f0c2e9a7b6d4c3e2f1a0b9c8d7e6f5a';
const RIDER_ID = 'clx9r2k4a0001abcd1234rider0';
const PAYMENT_ID = 'clx9y2k4a0001abcd1234paymnt';
const RETURN_ID = 'clx9t2k4a0001abcd1234return';
const exampleRiderRef = { id: RIDER_ID, name: 'Ravi Kumar', isActive: true };
const examplePayment = {
  id: PAYMENT_ID, kind: 'RECEIVED', method: 'UPI', amountPaise: 10000, reference: 'UPI-4471-AXIS', note: null, reversesId: null,
  recordedByName: 'Shop Owner', happenedAt: NOW, createdAt: NOW, reversed: false, collectedByRider: null,
};
const exampleReport = {
  id: 'clx9u2k4a0001abcd1234report', operationRef: '3F2B-8C1E', action: 'DELIVERED', order: { id: ORDER_ID, orderNumber: ORDER_NUMBER, customerName: 'Priya Sharma' }, returnReference: null,
  phoneAmountPaise: 23000, receiptNumber: null, refusalCode: 'TASK_CHANGED', phoneTime: NOW, reportedAt: NOW,
};
const exampleSettlements = {
  open: [],
  settled: {
    items: [{ ...exampleReport, resolution: 'PAYMENT_RECORDED', recordedAmountPaise: 23000, reason: 'Ravi handed the cash in at 6 pm', settledAt: NOW, settledByName: 'Shop Owner', paymentReversed: false }],
    pagination: { page: 1, limit: 25, total: 1, totalPages: 1 },
  },
};
const exampleRider = { id: RIDER_ID, name: 'Ravi Kumar', email: 'ravi@doorkart.in', isActive: true, openDeliveries: 2, openPickups: 1, cashInHandPaise: 23000, openReports: 0 };
const exampleCashEntry = {
  id: 'clx9e2k4a0001abcd1234entry0', type: 'COD_COLLECTED', amountPaise: 23000, note: null, recordedByName: 'Ravi Kumar', happenedAt: NOW, createdAt: NOW,
  order: { id: ORDER_ID, orderNumber: ORDER_NUMBER }, returnReference: null,
};
const exampleRiderOrderResult = { id: ORDER_ID, orderNumber: ORDER_NUMBER, orderStatus: 'DELIVERED', paymentStatus: 'COLLECTED', grandTotalPaise: 23000, amountPaidPaise: 23000, amountDuePaise: 0 };
const exampleReturnCase = {
  id: RETURN_ID, orderId: ORDER_ID, kind: 'RETURN_REFUND', status: 'APPROVED', reason: 'Wrong colour delivered',
  requestedAmountPaise: 10500, approvedAmountPaise: 10500, refundTiming: 'AT_PICKUP', goodsStage: 'PICKUP_SCHEDULED',
  pickupScheduledFor: NOW, pickupSlot: '4-6 pm', pickupAssigneeName: 'Ravi Kumar', pickupAttempts: 0, pickupRider: { id: RIDER_ID, name: 'Ravi Kumar' },
  pickedUpAt: null, refundPaidAt: null, refundMethod: 'CASH', payoutReference: null, createdAt: NOW, updatedAt: NOW,
};

const exampleCustomerReturn = {
  id: RETURN_ID, reference: 'RT-1234RC', status: 'REQUESTED', kind: 'RETURN_REFUND', requestedBy: 'CUSTOMER', reason: 'DAMAGED', details: 'The lid is cracked.',
  requestedAmountPaise: 10500, approvedAmountPaise: null, refundTiming: null, refundPaidPaise: null, refundPaidAt: null,
  goodsStage: 'WAITING', pickupDate: null, pickupSlot: null, pickedUpAt: null, receivedAt: null, rejectionReason: null,
  createdAt: NOW, approvedAt: null, rejectedAt: null, withdrawnAt: null, completedAt: null,
  items: [{ orderItemId: 'clx9i2k4a0001abcd1234item00', productName: 'Pencil Box', packLabel: null, productImage: null, quantity: 1, receivedQuantity: null }],
  canWithdraw: true,
};

const idParam = (what: string, example: string) => pathParam('id', `${what} id`, example);
const orderNumberParam = pathParam('orderNumber', 'Order number', ORDER_NUMBER);
const trackingHeader: Json = {
  name: TRACKING_TOKEN_HEADER,
  in: 'header',
  required: true,
  description: 'The tracking token returned once when the order was placed.',
  schema: { type: 'string', minLength: 1, maxLength: 200 },
  example: TRACKING_TOKEN,
};
const paginationParameters = queryParameters(z.object(paginationQuery), { page: 1, limit: 20 });

const paths: Record<string, Record<string, Json>> = {
  // ------------------------------------------------------------ System
  '/health': {
    get: operation({
      tag: 'System', summary: 'Health check', security: 'none',
      description: 'Checks the API and the database. Mounted at the server root, not under `/api/v1`.',
      data: { type: 'object', properties: { status: str({ enum: ['ok'] }), database: str({ enum: ['up'] }), uptimeSeconds: { type: 'integer' } } },
      example: { status: 'ok', database: 'up', uptimeSeconds: 86400 },
      errors: [[503, 'SERVICE_UNAVAILABLE', 'The database is not reachable.']],
    }),
  },

  // ------------------------------------------------------------ Catalog
  '/categories': {
    get: operation({
      tag: 'Catalog', summary: 'List active categories', security: 'none',
      description: 'Categories come from the database, never a fixed list. `parentId` is set for subcategories (one level deep).',
      data: { type: 'array', items: ref('Category') },
      example: [{ id: CATEGORY_ID, name: 'Stationery', slug: 'stationery', description: null, imageUrl: null, displayOrder: 1, parentId: null }],
      errors: [429],
    }),
  },
  '/brands': {
    get: operation({
      tag: 'Catalog', summary: 'List brands', security: 'none',
      description: 'Distinct brand names of products customers can see, for a brand filter.',
      data: { type: 'array', items: { type: 'string' } }, example: ['Camlin', 'Classmate'],
      errors: [429],
    }),
  },
  '/products': {
    get: operation({
      tag: 'Catalog', summary: 'List and search products', security: 'none',
      description: 'Only active products in active categories. Prices are integer paise. Unknown query parameters are ignored.',
      parameters: queryParameters(listProductsQuerySchema, {
        page: 1, limit: 20, category: 'stationery', search: 'notebook', sort: 'price_asc', inStock: 'true', minPrice: 5000, maxPrice: 50000,
      }),
      data: page(ref('Product')), example: { items: [exampleProduct], pagination: examplePagination },
      errors: [400, 429],
    }),
  },
  '/most-bought': {
    get: operation({
      tag: 'Catalog', summary: 'What customers bought most', security: 'none',
      description: 'Products delivered to the most different customers in the last `days` days, best first, at most 10. Only products that can be ordered now. `items` is empty until at least 4 products were each bought by 3 customers. Holds no sales numbers.',
      parameters: queryParameters(mostBoughtQuerySchema, { category: 'stationery' }),
      data: { type: 'object', properties: { days: { type: 'integer' }, items: { type: 'array', items: ref('Product') } } },
      example: { days: 90, items: [exampleProduct] },
      errors: [400, 429],
    }),
  },
  '/products/{identifier}': {
    get: operation({
      tag: 'Catalog', summary: 'Get one product', security: 'none',
      parameters: [pathParam('identifier', 'Product slug (preferred) or id', 'classmate-notebook-a4-180-pages')],
      data: ref('Product'), example: exampleProduct,
      errors: [400, [404, 'PRODUCT_NOT_FOUND', 'This product does not exist or is no longer available.'], 429],
    }),
  },
  '/shop': {
    get: operation({
      tag: 'Catalog', summary: 'Shop contact details', security: 'none',
      description: 'The shop\'s public contact details, edited in the admin panel under Settings. `location` is the shop\'s map point (null until set): the app opens its map pin picker there. `stockAlerts` says whether customers can ask for a message when a sold-out product is back.',
      data: { type: 'object', additionalProperties: true },
      example: { name: 'DoorKart', phone: '+919876543210', email: 'support@doorkart.in', address: '12, Gandhi Nagar, Pune', location: { latitude: 18.516726, longitude: 73.856255 }, stockAlerts: true },
      errors: [429],
    }),
  },
  '/home-page': {
    get: operation({
      tag: 'Catalog', summary: 'The website\'s home page', security: 'none',
      description: 'What the shop chose under Website home page in the admin panel. `content: null` means nothing was chosen: show the standard page. Categories are given by slug, and anything pointing at a switched-off category is left out.',
      data: { type: 'object', additionalProperties: true },
      example: {
        content: {
          banner: { heading: 'Rakhi gifts are here', text: 'Pay in cash when your order arrives.', primaryButton: { label: 'Shop rakhi gifts', target: 'CATEGORY', categorySlug: 'rakhi' }, secondaryButton: null, image: null },
          collections: { title: 'Shop by occasion', text: '', items: [{ categorySlug: 'rakhi', title: 'Rakhi', text: 'For brothers and sisters.', imageUrl: null }] },
          rows: [{ categorySlug: 'gift-items', title: 'Gift corner', text: '' }],
          sections: exampleHomeSections,
        },
        updatedAt: '2026-12-23T09:00:00.000Z',
      },
      errors: [429],
    }),
  },
  '/delivery-areas': {
    get: operation({
      tag: 'Catalog', summary: 'List active delivery areas', security: 'none',
      description: 'The areas DoorKart delivers to. Newer apps no longer pick one: the server finds the area from the address (POST /delivery/check, POST /orders). The server recomputes the delivery charge from its own data when the order is placed.',
      data: { type: 'array', items: ref('DeliveryArea') }, example: [exampleDeliveryArea],
      errors: [429],
    }),
  },

  '/delivery/check': {
    post: operation({
      tag: 'Catalog', summary: 'Do you deliver here?', security: 'none',
      description: [
        'Finds the delivery area for a pincode (and the map pin, when there is one), with the same rules as placing an order. Never an error for an address DoorKart does not serve: it answers `serviceable: false` with `reason` NOT_SERVED or OUTSIDE_RADIUS. Rate-limited per address.',
        '',
        '`pinRequired: true` means the area delivers only within a distance of the shop and no pin was sent: an order would be taken but wait for the shop to confirm the address by phone.',
      ].join('\n'),
      body: jsonBody('POST /delivery/check', deliveryCheckBodySchema, {
        pincode: { summary: 'Pincode only', value: { pincode: '411001' } },
        pinned: { summary: 'With a map pin', value: { pincode: '411001', latitude: 18.516726, longitude: 73.856255 } },
      }),
      data: { type: 'object', additionalProperties: true },
      example: { serviceable: true, reason: null, area: { id: AREA_ID, name: 'Gandhi Nagar', deliveryChargePaise: 2000, minimumOrderPaise: 10000, freeDeliveryThresholdPaise: 50000 }, pinRequired: false },
      errors: [400, 429],
    }),
  },

  // ------------------------------------------------------------ Auth
  '/auth/config': {
    get: operation({
      tag: 'Auth', summary: 'Which sign-in methods are on', security: 'none',
      data: { type: 'object', additionalProperties: true },
      example: {
        emailEnabled: true,
        google: { enabled: false, webClientId: null },
        registration: { enabled: true, verificationRequired: true },
        loginMethod: 'email_otp',
        otp: { expiresInSeconds: 600, resendInSeconds: 60, maxAttempts: 5 },
      },
    }),
  },
  '/auth/register': {
    post: operation({
      tag: 'Auth', summary: 'Create an account', security: 'none',
      description:
        'Sends a 6-digit code to the email. Finish with `POST /auth/register/verify`. ' +
        'The answer is the same whether or not the email already has an account (its owner is emailed "you already have an account" instead of a code), ' +
        'so this endpoint cannot be used to find out who has an account.',
      body: jsonBody('POST /auth/register', registrationBodySchema, {
        valid: { summary: 'New customer', value: { email: 'asha@example.com', fullName: 'Asha Sharma', mobile: '+91 98765 43210', termsAccepted: true } },
      }),
      data: { type: 'object', additionalProperties: true },
      example: { verificationRequired: true, loginRequired: false, expiresInSeconds: 600, resendInSeconds: 60 },
      errors: [400, 429],
    }),
  },
  '/auth/register/verify': {
    post: operation({
      tag: 'Auth', summary: 'Confirm the registration code', security: 'none',
      body: jsonBody('POST /auth/register/verify', verifyOtpBody, {
        valid: { summary: 'Code from the email', value: { email: 'asha@example.com', code: '482913' } },
      }),
      data: ref('AccountSession'),
      example: { token: 'q8Zr1xW5nK3vB7tY2mD9fH4pL6sJ0aCeG1uXoPiRtVw', expiresAt: '2026-12-04T09:30:00.000Z', account: exampleProfile },
      errors: [400, [422, 'INVALID_OTP', 'That code is not correct or has expired.'], 429],
    }),
  },
  '/auth/email-otp/request': {
    post: operation({
      tag: 'Auth', summary: 'Email a sign-in code', security: 'none',
      description: DAILY_CODE_LIMIT_NOTE,
      body: jsonBody('POST /auth/email-otp/request', requestOtpBody, {
        valid: { summary: 'Existing customer', value: { email: 'asha@example.com' } },
      }),
      data: { type: 'object', properties: { expiresInSeconds: { type: 'integer' }, resendInSeconds: { type: 'integer' } } },
      example: { expiresInSeconds: 600, resendInSeconds: 60 },
      errors: [400, 429],
    }),
  },
  '/auth/email-otp/verify': {
    post: operation({
      tag: 'Auth', summary: 'Sign in with the emailed code', security: 'none',
      description: DAILY_CODE_LIMIT_NOTE,
      body: jsonBody('POST /auth/email-otp/verify', verifyOtpBody, {
        valid: { summary: 'Code from the email', value: { email: 'asha@example.com', code: '482913' } },
      }),
      data: ref('AccountSession'),
      example: { token: 'q8Zr1xW5nK3vB7tY2mD9fH4pL6sJ0aCeG1uXoPiRtVw', expiresAt: '2026-12-04T09:30:00.000Z', account: exampleProfile },
      errors: [400, [422, 'INVALID_OTP', 'That code is not correct or has expired.'], 429],
    }),
  },
  '/auth/google': {
    post: operation({
      tag: 'Auth', summary: 'Sign in with Google', security: 'none',
      body: jsonBody('POST /auth/google', googleBody, {
        valid: { summary: 'Google ID token from the device', value: { idToken: 'eyJhbGciOiJSUzI1NiIsImtpZCI6IjEyMzQ1Njc4OSIsInR5cCI6IkpXVCJ9.payload.signature' } },
      }),
      data: ref('AccountSession'),
      example: { token: 'q8Zr1xW5nK3vB7tY2mD9fH4pL6sJ0aCeG1uXoPiRtVw', expiresAt: '2026-12-04T09:30:00.000Z', account: exampleProfile },
      errors: [400, [422, 'INVALID_GOOGLE_TOKEN', 'Google sign-in could not be verified.'], 429],
    }),
  },
  '/auth/logout': {
    post: operation({
      tag: 'Auth', summary: 'Sign out this device', security: 'account',
      data: { type: 'object', properties: { signedOut: { type: 'boolean' } } }, example: { signedOut: true }, errors: [401],
    }),
  },

  // ------------------------------------------------------------ Account
  '/account/me': {
    get: operation({ tag: 'Account', summary: 'My profile', security: 'account', data: ref('AccountProfile'), example: exampleProfile, errors: [401] }),
    patch: operation({
      tag: 'Account', summary: 'Update my name or mobile', security: 'account',
      description: 'Send at least one field. Changing the mobile resets its verified flag.',
      body: jsonBody('PATCH /account/me', profileBody, {
        name: { summary: 'Change name', value: { fullName: 'Asha Sharma' } },
        mobile: { summary: 'Change mobile (with country code)', value: { mobile: '+919876543210' } },
      }),
      data: ref('AccountProfile'), example: exampleProfile, errors: [400, 401],
    }),
    delete: operation({
      tag: 'Account', summary: 'Delete my account', security: 'account',
      description: 'Deletes the account and every sign-in. Orders are kept: they belong to the shop\'s records.',
      data: { type: 'object', properties: { deleted: { type: 'boolean' } } }, example: { deleted: true }, errors: [401],
    }),
  },
  '/account/addresses': {
    get: operation({ tag: 'Account', summary: 'My saved addresses', security: 'account', data: { type: 'array', items: ref('SavedAddress') }, example: [exampleSavedAddress], errors: [401] }),
    post: operation({
      tag: 'Account', summary: 'Save a new address', security: 'account', status: 201, okDescription: 'Created',
      description: 'At most 10 addresses per account.',
      body: jsonBody('POST /account/addresses', accountAddressBodySchema, {
        home: {
          summary: 'Home address',
          value: { label: 'Home', isDefault: true, fullName: 'Asha Sharma', phone: '9876543210', addressLine1: '12, Gandhi Nagar', addressLine2: 'Near Shiv Mandir', landmark: 'Opposite the post office', city: 'Pune', pincode: '411001', deliveryAreaId: AREA_ID },
        },
        withoutArea: {
          summary: 'Before choosing a delivery area',
          value: { label: 'Work', isDefault: false, fullName: 'Asha Sharma', phone: '+91 98765 43210', addressLine1: 'Office 4, Tech Park', city: 'Pune', pincode: '411014' },
        },
      }),
      data: ref('SavedAddress'), example: exampleSavedAddress,
      errors: [400, 401, [409, 'ADDRESS_BOOK_FULL', 'You can save up to 10 addresses.']],
    }),
  },
  '/account/addresses/{id}': {
    patch: operation({
      tag: 'Account', summary: 'Replace a saved address', security: 'account',
      description: 'Despite the verb, the full address is required (same body as create).',
      parameters: [idParam('Address', exampleSavedAddress.id)],
      body: jsonBody('PATCH /account/addresses/{id}', accountAddressBodySchema, {
        valid: { summary: 'Updated landmark', value: { label: 'Home', isDefault: true, fullName: 'Asha Sharma', phone: '9876543210', addressLine1: '12, Gandhi Nagar', landmark: 'Blue gate', city: 'Pune', pincode: '411001', deliveryAreaId: AREA_ID } },
      }),
      data: ref('SavedAddress'), example: exampleSavedAddress, errors: [400, 401, [404, 'ADDRESS_NOT_FOUND', 'This address does not exist.']],
    }),
    delete: operation({
      tag: 'Account', summary: 'Delete a saved address', security: 'account',
      parameters: [idParam('Address', exampleSavedAddress.id)],
      data: { type: 'array', items: ref('SavedAddress') }, example: [], okDescription: 'The addresses that remain.',
      errors: [401, [404, 'ADDRESS_NOT_FOUND', 'This address does not exist.']],
    }),
  },
  '/account/addresses/{id}/default': {
    post: operation({
      tag: 'Account', summary: 'Make an address the default', security: 'account',
      parameters: [idParam('Address', exampleSavedAddress.id)],
      data: { type: 'array', items: ref('SavedAddress') }, example: [exampleSavedAddress],
      errors: [401, [404, 'ADDRESS_NOT_FOUND', 'This address does not exist.']],
    }),
  },
  '/account/wishlist': {
    get: operation({ tag: 'Account', summary: 'My saved products, newest first', security: 'account', description: 'Ids only: ask GET /products?ids= for today\'s price and stock (50 at a time). Products the shop has switched off are left out.', data: wishlistSchema, example: exampleWishlist, errors: [401] }),
  },
  '/account/wishlist/{productId}': {
    put: operation({
      tag: 'Account', summary: 'Save a product', security: 'account', description: 'Saving it again is not an error. At most 100 products.',
      parameters: [{ ...idParam('Product', PRODUCT_ID), name: 'productId' }], data: wishlistSchema, example: exampleWishlist,
      errors: [401, [404, 'PRODUCT_NOT_FOUND', 'This product is not available.'], [409, 'WISHLIST_FULL', 'Your wishlist can hold 100 products. Remove one to save another.']],
    }),
    delete: operation({ tag: 'Account', summary: 'Remove a saved product', security: 'account', parameters: [{ ...idParam('Product', PRODUCT_ID), name: 'productId' }], data: wishlistSchema, example: { productIds: [], limit: 100 }, errors: [401] }),
  },
  '/account/stock-alerts': {
    get: operation({ tag: 'Account', summary: 'Sold-out products I am waiting for, newest first', security: 'account', description: 'Requests not answered yet. Ids only, like the wishlist.', data: stockAlertsSchema, example: exampleStockAlerts, errors: [401] }),
  },
  '/account/stock-alerts/{productId}': {
    put: operation({
      tag: 'Account', summary: 'Tell me when it is back', security: 'account',
      description: 'One inbox message (with a push), and one email, once the product can be ordered again. Asking twice is not an error.',
      parameters: [{ ...idParam('Product', PRODUCT_ID), name: 'productId' }], data: stockAlertsSchema, example: exampleStockAlerts,
      errors: [
        401, [404, 'PRODUCT_NOT_FOUND', 'This product is not available.'], [409, 'PRODUCT_IN_STOCK', 'Good news: this product is in stock now, so you can order it.'],
        [409, 'STOCK_ALERTS_FULL', 'You can wait for 50 products at a time. Remove one to add another.'], [409, 'STOCK_ALERTS_OFF', 'Back-in-stock messages are switched off right now.'],
      ],
    }),
    delete: operation({ tag: 'Account', summary: 'Stop waiting for a product', security: 'account', parameters: [{ ...idParam('Product', PRODUCT_ID), name: 'productId' }], data: stockAlertsSchema, example: { ...exampleStockAlerts, productIds: [] }, errors: [401] }),
  },
  '/account/wishlist/merge': {
    post: operation({
      tag: 'Account', summary: 'Add what was saved on this device, after signing in', security: 'account',
      description: 'Unknown products and anything over the limit are skipped. Returns the whole list.',
      body: jsonBody('POST /account/wishlist/merge', mergeBody, { device: { summary: 'Newest first', value: { productIds: [PRODUCT_ID] } } }),
      data: wishlistSchema, example: exampleWishlist, errors: [400, 401],
    }),
  },
  '/account/orders': {
    get: operation({
      tag: 'Account', summary: 'My orders, newest first', security: 'account',
      parameters: paginationParameters, data: page(ref('Order')), example: { items: [examplePublicOrder], pagination: examplePagination }, errors: [400, 401],
    }),
  },
  '/account/orders/{orderNumber}': {
    get: operation({
      tag: 'Account', summary: 'One of my orders', security: 'account', parameters: [orderNumberParam],
      data: ref('Order'), example: examplePublicOrder, errors: [400, 401, 404],
    }),
  },
  '/account/orders/{orderNumber}/returns': {
    get: operation({
      tag: 'Account', summary: 'Can I return items from this order? And my return cases on it', security: 'account', parameters: [orderNumberParam],
      description: [
        'For a delivered, fully paid order placed with this account. `eligibility.canRequest` says whether a request can be sent now; otherwise `blockedReason` says why (RETURNS_OFF, NOT_DELIVERED, NOT_PAID, WINDOW_CLOSED, RETURN_OPEN, NOTHING_RETURNABLE) and `message` says it in words.',
        'Requests are open until the end of the shop day `windowDays` after the day of delivery (`lastDay`, IST). Each line shows how many units can still be returned: products marked not returnable when they were bought show 0.',
        'Cases opened by the shop are listed too, without the shop\'s internal reason.',
      ].join('\n\n'),
      data: { type: 'object', properties: { orderNumber: { type: 'string' }, eligibility: { type: 'object', additionalProperties: true }, cases: { type: 'array', items: ref('CustomerReturnCase') } } },
      example: {
        orderNumber: ORDER_NUMBER,
        eligibility: { canRequest: true, blockedReason: null, message: null, windowDays: 7, lastDay: '2026-11-11', closesAt: '2026-11-11T18:30:00.000Z',
          items: [{ orderItemId: 'clx9i2k4a0001abcd1234item00', productName: 'Pencil Box', packLabel: null, productImage: null, unitPricePaise: 10500, purchasedQuantity: 2, alreadyReturnedQuantity: 0, isReturnable: true, returnableQuantity: 2 }] },
        cases: [],
      },
      errors: [400, 401, [404, 'ORDER_NOT_FOUND', 'This order could not be found.']],
    }),
    post: operation({
      tag: 'Account', summary: 'Ask to return items for a refund', security: 'account', parameters: [orderNumberParam], status: 201, okDescription: 'Created',
      description: [
        'Opens a return case for the shop to review. Nothing else happens yet: no stock moves and no money is refunded until the shop approves, collects the items and pays.',
        'The refund asked for is worked out by the server from the purchase prices, the order discount, earlier refunds and the units chosen; the delivery charge is included only when the whole order comes back, once. The shop may approve less after checking the items.',
        'Sending the same `clientRequestId` again returns the first case (200, header `Idempotent-Replayed: true`). Up to 10 new requests per account per day. A reason of OTHER needs `details`.',
      ].join('\n\n'),
      body: jsonBody('POST /account/orders/{orderNumber}/returns', createCustomerReturnBody, {
        damaged: { summary: 'One damaged item', value: { clientRequestId: REQUEST_ID, items: [{ orderItemId: 'clx9i2k4a0001abcd1234item00', quantity: 1 }], reason: 'DAMAGED', details: 'The lid is cracked.' } },
        other: { summary: 'Other reason, with details', value: { clientRequestId: REQUEST_ID, items: [{ orderItemId: 'clx9i2k4a0001abcd1234item00', quantity: 2 }], reason: 'OTHER', details: 'Bought two by mistake.' } },
      }),
      data: ref('CustomerReturnCase'), example: exampleCustomerReturn,
      errors: [400, 401, [404, 'ORDER_NOT_FOUND', 'This order could not be found.'], [409, 'RETURN_ALREADY_OPEN', 'A return for this order is already in progress.'], [422, 'RETURN_NOT_ELIGIBLE', 'The time to ask for a return for this order has passed. Please call the shop if something is wrong.'], 429],
    }),
  },
  '/account/orders/{orderNumber}/returns/quote': {
    post: operation({
      tag: 'Account', summary: 'What a return of these items would ask for', security: 'account', parameters: [orderNumberParam],
      description: 'Changes nothing. The same calculation as sending the request; the shop confirms the final amount after checking the items.',
      body: jsonBody('POST /account/orders/{orderNumber}/returns/quote', quoteCustomerReturnBody, {
        one: { summary: 'One unit of one item', value: { items: [{ orderItemId: 'clx9i2k4a0001abcd1234item00', quantity: 1 }] } },
      }),
      data: { type: 'object', properties: { itemsPaise: money('Returned items after their share of the discount'), deliveryPaise: money('Delivery charge, when the whole order comes back'), refundPaise: money('Refund that would be asked for'), limitedByPaid: { type: 'boolean' } } },
      example: { itemsPaise: 10500, deliveryPaise: 0, refundPaise: 10500, limitedByPaid: false },
      errors: [400, 401, 404, 409, [422, 'ITEM_NOT_RETURNABLE', 'Gift Card cannot be returned from the app. Please call the shop.']],
    }),
  },
  '/account/orders/{orderNumber}/returns/{caseId}/withdraw': {
    post: operation({
      tag: 'Account', summary: 'Withdraw my return request', security: 'account', parameters: [orderNumberParam, pathParam('caseId', 'Return case id', RETURN_ID)],
      description: 'Only my own request, and only while the shop has not decided (status REQUESTED). The units become returnable again. Retrying with the same `requestId` returns the same result.',
      body: jsonBody('POST /account/orders/{orderNumber}/returns/{caseId}/withdraw', withdrawCustomerReturnBody, {
        withdraw: { summary: 'Withdraw', value: { requestId: REQUEST_ID } },
      }),
      data: ref('CustomerReturnCase'), example: { ...exampleCustomerReturn, status: 'WITHDRAWN', withdrawnAt: NOW, canWithdraw: false },
      errors: [400, 401, [404, 'RETURN_NOT_FOUND', 'This return could not be found.'], [409, 'RETURN_CANNOT_BE_WITHDRAWN', 'The shop has already decided on this request, so it can no longer be withdrawn. Please call the shop.']],
    }),
  },
  '/account/orders/{orderNumber}/cancel': {
    post: operation({
      tag: 'Account', summary: 'Cancel my order', security: 'account', parameters: [orderNumberParam],
      description: 'Only possible before the order is out for delivery. Reserved stock is released.',
      data: ref('Order'), example: { ...examplePublicOrder, orderStatus: 'CANCELLED', cancelledAt: NOW },
      errors: [400, 401, 404, [409, 'ORDER_CANNOT_BE_CANCELLED', 'This order can no longer be cancelled.']],
    }),
  },

  // ------------------------------------------------------------ Orders
  '/checkout/quote': {
    post: operation({
      tag: 'Orders', summary: 'Price the cart before ordering (nothing is written)', security: 'none',
      description: [
        'Works out the exact total an order with these items would be charged now, the same way **POST /orders** does: prices, minimum order quantities, stock, and the delivery charge. Nothing is reserved or written. Rate-limited per address.',
        '',
        '**Delivery charge:** one charge per order, never per item or unit. Items marked FREE add none; the area charge applies when an item uses it (DEFAULT) and the subtotal is below the free-delivery threshold; a CUSTOM item adds its own charge, which the threshold does not waive. The order pays the highest of these, once. `delivery.customItems` lists the items whose charge stays.',
        '',
        'A rule the order would break answers with the same error as **POST /orders** (for example `BELOW_MINIMUM_QUANTITY`, `OUT_OF_STOCK`, `DELIVERY_PINCODE_UNSUPPORTED`). Only the area\'s minimum order is reported in the answer instead (`minimumOrderShortfallPaise`), so the checkout can say how much more to add. `pincode` is optional; when sent it is checked like an order\'s.',
      ].join('\n'),
      body: jsonBody('POST /checkout/quote', quoteBodySchema, {
        cart: {
          summary: 'Two products for an area',
          value: { deliveryAreaId: AREA_ID, pincode: '411001', items: [{ productId: PRODUCT_ID, quantity: 2 }] },
        },
        coupon: {
          summary: 'With a coupon (signed-in customers)',
          value: { deliveryAreaId: AREA_ID, pincode: '411001', items: [{ productId: PRODUCT_ID, quantity: 2 }], couponCode: 'WELCOME50' },
        },
      }),
      data: { type: 'object', additionalProperties: true },
      example: {
        items: [{ productId: PRODUCT_ID, variantId: null, productName: 'Classmate Notebook A4 (180 pages)', quantity: 2, unitPricePaise: 10500, lineTotalPaise: 21000, deliveryChargeMode: 'DEFAULT', deliveryChargePaise: null }],
        subtotalPaise: 21000, deliveryChargePaise: 3000, discountPaise: 0, grandTotalPaise: 24000,
        delivery: { chargePaise: 3000, areaChargePaise: 3000, customChargePaise: 0, freeByThreshold: false, allItemsFree: false, amountToFreeDeliveryPaise: 29000, customItems: [] },
        coupon: null,
        minimumOrderPaise: 10000, minimumOrderShortfallPaise: 0,
      },
      errors: [
        400,
        [404, 'DELIVERY_AREA_NOT_FOUND', 'This delivery area does not exist.'],
        [409, 'OUT_OF_STOCK', 'Classmate Notebook A4 only has 1 left.'],
        [422, 'BELOW_MINIMUM_QUANTITY', 'Gel Pen has a minimum order of 3. You have 2.'],
        429,
      ],
    }),
  },
  '/checkout/coupons': {
    get: operation({
      tag: 'Orders', summary: 'Coupons to offer at checkout', security: 'account',
      description: 'The running coupons the shop shows to everyone, without those used up or no longer open to this customer. A private code is never listed; it still works when typed. Apply one by sending its code as `couponCode` to **POST /checkout/quote**, then to **POST /orders**.',
      data: { type: 'array', items: { type: 'object', additionalProperties: true } },
      example: [{ code: 'WELCOME50', type: 'AMOUNT', amountPaise: 5000, percent: null, maxDiscountPaise: null, minimumOrderPaise: 49900, firstOrderOnly: true, endsOn: '2027-01-31' }],
      errors: [401],
    }),
  },
  '/orders': {
    post: operation({
      tag: 'Orders', summary: 'Place a Cash on Delivery order', security: 'account', status: 201, okDescription: 'Order created. Contains the one-time `trackingToken`.',
      description: [
        'The server prices the order itself from the database: **never send prices, discounts, delivery charge or totals** (unknown fields are rejected with `VALIDATION_ERROR`).',
        'Stock is reserved when the order is placed and released if it is cancelled.',
        '',
        '`couponCode` (optional) takes a coupon off the items. If it cannot be used any more the order is refused with `409 COUPON_NOT_VALID` (`details.reason`), never placed without it.',
        '',
        '`clientRequestId` makes the call safe to retry: sending the same id and the same body again returns **200** with the original order and an `Idempotent-Replayed: true` header instead of creating a second order. The same id with a different body is `IDEMPOTENCY_CONFLICT`.',
        '',
        'The server keeps only a hash of `trackingToken`, so a retry cannot repeat it: a 200 replay carries a **new** token, which replaces the earlier one.',
        '',
        'An order still waiting for confirmation is cancelled automatically after the time set in the admin panel (48 hours unless changed), unless any payment was recorded for it.',
      ].join('\n'),
      body: jsonBody('POST /orders', createOrderBodySchema, {
        single: {
          summary: 'One product',
          value: {
            clientRequestId: 'app-7f3c1a9e-2b4d-4e6f-8a1c-5d9e0b3f7a21',
            customer: { fullName: 'Asha Sharma', mobile: '9876543210' },
            address: { addressLine1: '12, Gandhi Nagar', addressLine2: 'Near Shiv Mandir', landmark: 'Opposite the post office', city: 'Pune', pincode: '411001' },
            deliveryAreaId: AREA_ID,
            items: [{ productId: PRODUCT_ID, quantity: 2 }],
            paymentMethod: 'COD',
          },
        },
        withMapPin: {
          summary: 'Own address with a map pin (the server finds the area; a pinPincode that differs from the pincode flags the order for staff)',
          value: {
            clientRequestId: 'app-3c4d5e6f-7081-4293-a4b5-c6d7e8f90a1b',
            customer: { fullName: 'Asha Sharma', mobile: '9876543210' },
            address: { addressLine1: '12, Gandhi Nagar', city: 'Pune', pincode: '411001', deliveryInstructions: 'Ring twice, blue gate', latitude: 18.516726, longitude: 73.856255, pinPincode: '411001' },
            items: [{ productId: PRODUCT_ID, quantity: 2 }],
            paymentMethod: 'COD',
          },
        },
        withPackVariant: {
          summary: 'Several lines, one with a pack size',
          value: {
            clientRequestId: 'app-1b2c3d4e-5f60-4718-9a0b-c1d2e3f4a5b6',
            customer: { fullName: 'Rahul Verma', mobile: '+91 91234 56789' },
            address: { addressLine1: 'Flat 3B, Sunrise Apartments', city: 'Pune', pincode: '411001' },
            deliveryAreaId: AREA_ID,
            items: [
              { productId: PRODUCT_ID, quantity: 1 },
              { productId: 'clx9p2k4a0002abcd1234product', variantId: 'clx9v2k4a0001abcd1234varnt0', quantity: 3 },
            ],
            paymentMethod: 'COD',
          },
        },
      }),
      data: ref('PlacedOrder'), example: { ...examplePublicOrder, trackingToken: TRACKING_TOKEN },
      extraHeaders: { 'Idempotent-Replayed': { description: 'Present (`true`) on a 200 replay of an earlier request.', schema: { type: 'string', enum: ['true'] } } },
      errors: [
        400, 401,
        [404, 'DELIVERY_AREA_NOT_FOUND', 'This delivery area does not exist.'],
        [409, 'OUT_OF_STOCK', 'Classmate Notebook A4 only has 1 left.'],
        [422, 'MINIMUM_ORDER_NOT_MET', 'The minimum order for Gandhi Nagar is ₹100.'],
        429,
      ],
    }),
  },
  '/orders/{orderNumber}': {
    get: operation({
      tag: 'Orders', summary: 'Track an order with its tracking token', security: 'tracking',
      description: `For a customer who has the token from order creation. Signed-in customers can use \`GET /account/orders/{orderNumber}\` instead. ${TRACKING_LIMIT_NOTE}`,
      parameters: [orderNumberParam, trackingHeader],
      data: ref('Order'), example: examplePublicOrder,
      errors: [400, [401, 'INVALID_TRACKING_TOKEN', `Send the order's tracking token in the ${TRACKING_TOKEN_HEADER} header.`], 404, 429],
    }),
  },
  '/orders/{orderNumber}/cancel': {
    post: operation({
      tag: 'Orders', summary: 'Cancel an order with its tracking token', security: 'tracking',
      description: TRACKING_LIMIT_NOTE,
      parameters: [orderNumberParam, trackingHeader],
      data: ref('Order'), example: { ...examplePublicOrder, orderStatus: 'CANCELLED', cancelledAt: NOW },
      errors: [400, [401, 'INVALID_TRACKING_TOKEN', `Send the order's tracking token in the ${TRACKING_TOKEN_HEADER} header.`], 404, [409, 'ORDER_CANNOT_BE_CANCELLED', 'This order can no longer be cancelled.'], 429],
    }),
  },

  // ------------------------------------------------------------ Admin: auth
  '/admin/auth/login': {
    post: operation({
      tag: 'Admin: Auth', summary: 'Admin sign in', security: 'none',
      description: 'On success the server sets an **HttpOnly session cookie** (`bn_admin_session`, scoped to `/api/v1/admin`). Swagger UI\'s *Try it out* keeps it automatically when served from the same origin as the API. Limited to 10 failed attempts per address per 15 minutes.',
      body: jsonBody('POST /admin/auth/login', loginBodySchema, {
        valid: { summary: 'Shop owner', value: { email: 'owner@doorkart.in', password: 'your-admin-password' } },
      }),
      data: { type: 'object', properties: { admin: ref('AdminUser') } }, example: { admin: exampleAdmin },
      errors: [400, [401, 'INVALID_CREDENTIALS', 'Email or password is incorrect.'], 429],
    }),
  },
  '/admin/auth/me': {
    get: operation({ tag: 'Admin: Auth', summary: 'Who am I', security: 'admin', data: { type: 'object', properties: { admin: ref('AdminUser') } }, example: { admin: exampleAdmin }, errors: [401] }),
  },
  '/admin/auth/logout': {
    post: operation({ tag: 'Admin: Auth', summary: 'Sign out', security: 'admin', data: { type: 'object', properties: { loggedOut: { type: 'boolean' } } }, example: { loggedOut: true }, errors: [401] }),
  },
  '/admin/auth/change-password': {
    post: operation({
      tag: 'Admin: Auth', summary: 'Change my password', security: 'admin',
      body: jsonBody('POST /admin/auth/change-password', changePasswordBodySchema, {
        valid: { summary: 'New password', value: { currentPassword: 'your-admin-password', newPassword: 'a-Much-Longer-Passphrase-2026' } },
      }),
      data: { type: 'object', properties: { changed: { type: 'boolean' } } }, example: { changed: true }, errors: [400, 401, 429],
    }),
  },

  // ------------------------------------------------------------ Admin: dashboard
  '/admin/dashboard': {
    get: operation({
      tag: 'Admin: Dashboard', summary: 'Today at a glance', security: 'admin',
      description: 'Orders, revenue, cash collected vs pending (delivered is not the same as paid) and low-stock products. "Today" is the shop day in IST.',
      data: ref('Dashboard'),
      example: {
        today: { start: '2026-11-03T18:30:00.000Z', end: '2026-11-04T18:30:00.000Z' },
        todayOrders: 6, pendingOrders: 3, outForDeliveryOrders: 1, deliveredToday: 2,
        todayRevenuePaise: 184500, cashCollectedTodayPaise: 92000, cashPendingPaise: 41500, deliveredUnpaidOrders: 1, lowStockCount: 2,
        ordersByStatus: { PLACED: 1, CONFIRMED: 1, PACKED: 1, OUT_FOR_DELIVERY: 1, DELIVERED: 2, CANCELLED: 0, DELIVERY_FAILED: 0 },
        dailySales: [{ day: '2026-11-04', orders: 6, delivered: 2, revenuePaise: 184500, collectedPaise: 92000 }],
        topProducts: [{ productId: 'prod_1', name: 'Classmate Notebook A4', sku: 'STN-001', quantity: 14, salesPaise: 86800 }],
        recentOrders: [exampleAdminOrderItem],
        lowStockProducts: [{ id: PRODUCT_ID, name: exampleProduct.name, sku: exampleProduct.sku, stockQuantity: 6, reservedQuantity: 2, lowStockThreshold: 5, availableQuantity: 4 }],
      },
      errors: [401],
    }),
  },

  // ------------------------------------------------------------ Admin: orders
  '/admin/orders': {
    get: operation({
      tag: 'Admin: Orders', summary: 'List and search orders', security: 'admin',
      parameters: queryParameters(listOrdersQuerySchema, { page: 1, limit: 25, status: 'PLACED', paymentStatus: 'PENDING', search: 'Asha', from: '2026-11-01', to: '2026-11-04', closedBy: 'rejected', area: 'Gandhi Nagar', city: 'Jaipur', pincode: '302015' }),
      data: page(ref('AdminOrderListItem')), example: { items: [exampleAdminOrderItem], pagination: { page: 1, limit: 25, total: 1, totalPages: 1 } },
      errors: [400, 401],
    }),
  },
  '/admin/orders/locations': {
    get: operation({
      tag: 'Admin: Orders', summary: 'Areas, cities and pincodes found on orders', security: 'admin',
      data: { type: 'object', properties: { areas: { type: 'array', items: { type: 'string' } }, cities: { type: 'array', items: { type: 'string' } }, pincodes: { type: 'array', items: { type: 'string' } } } },
      example: { areas: ['Gandhi Nagar'], cities: ['Jaipur'], pincodes: ['302015'] },
      errors: [401],
    }),
  },
  '/admin/orders/{id}': {
    get: operation({
      tag: 'Admin: Orders', summary: 'Order details', security: 'admin', parameters: [idParam('Order', ORDER_ID)],
      description: '`allowedNextStatuses` and `canCollectPayment` tell the panel exactly which buttons to offer. `pinPincodeMismatch` is true when the pincode the customer\'s phone read from their map pin differs from the typed one: check the address before delivery.',
      data: ref('AdminOrder'), example: exampleAdminOrderDetail, errors: [401, [404, 'ORDER_NOT_FOUND', 'This order does not exist.']],
    }),
  },
  '/admin/orders/{id}/status': {
    patch: operation({
      tag: 'Admin: Orders', summary: 'Move an order to the next status', security: 'admin', parameters: [idParam('Order', ORDER_ID)],
      description: 'PLACED → CONFIRMED → PACKED → OUT_FOR_DELIVERY → DELIVERED (or DELIVERY_FAILED); CANCELLED is possible before delivery. Cancelling releases reserved stock; delivering finalizes the stock deduction. Payment status is separate.',
      body: jsonBody('PATCH /admin/orders/{id}/status', changeOrderStatusBodySchema, {
        confirm: { summary: 'Confirm the order', value: { status: 'CONFIRMED' } },
        failed: { summary: 'Delivery failed, with a note', value: { status: 'DELIVERY_FAILED', note: 'Customer not reachable on the phone' } },
      }),
      data: ref('AdminOrder'), example: { ...exampleAdminOrderDetail, orderStatus: 'CONFIRMED', allowedNextStatuses: ['PACKED', 'CANCELLED'] },
      errors: [400, 401, 404, [409, 'INVALID_ORDER_TRANSITION', 'An order that is PLACED cannot go straight to DELIVERED.']],
    }),
  },
  '/admin/orders/{id}/payment': {
    patch: operation({
      tag: 'Admin: Orders', summary: 'Record cash collected / refunded', security: 'admin', parameters: [idParam('Order', ORDER_ID)],
      description: 'Independent of the delivery status: a delivered order stays unpaid until cash is marked collected.',
      body: jsonBody('PATCH /admin/orders/{id}/payment', recordPaymentBodySchema, {
        collected: { summary: 'Cash handed over at the door', value: { paymentStatus: 'COLLECTED', note: 'Paid ₹230 in cash' } },
      }),
      data: ref('AdminOrder'), example: { ...exampleAdminOrderDetail, orderStatus: 'DELIVERED', paymentStatus: 'COLLECTED' },
      errors: [400, 401, 404, [409, 'PAYMENT_NOT_ALLOWED', 'Cash can only be collected once the order is out for delivery.']],
    }),
  },
  '/admin/orders/{id}/undo-collection': {
    post: operation({
      tag: 'Admin: Orders', summary: 'Undo cash marked collected by mistake (super admin)', security: 'admin', parameters: [idParam('Order', ORDER_ID)],
      body: jsonBody('POST /admin/orders/{id}/undo-collection', correctionReasonBodySchema, {
        valid: { summary: 'Reason is required', value: { reason: 'Marked collected by mistake; no cash received yet' } },
      }),
      data: ref('AdminOrder'), example: { ...exampleAdminOrderDetail, paymentStatus: 'PENDING' }, errors: [400, 401, 403, 404, 409],
    }),
  },

  '/admin/orders/{id}/location-check': {
    post: operation({
      tag: 'Admin: Orders', summary: 'Record that the address was confirmed by phone', security: 'admin', parameters: [idParam('Order', ORDER_ID)],
      description: 'For an order whose area has a delivery radius and that came without a map pin (`locationCheck.status` PENDING). Until this is recorded the order cannot be confirmed or moved on, assigned to a rider, or take a payment (409 LOCATION_NOT_CHECKED). Super admins, and staff with "Can check locations". Written to the audit log.',
      body: jsonBody('POST /admin/orders/{id}/location-check', locationCheckBodySchema, {
        valid: { summary: 'How it was confirmed', value: { note: 'Called the customer: house behind the temple, blue gate' } },
      }),
      data: ref('AdminOrder'), example: exampleAdminOrderDetail, errors: [400, 401, 403, 404, 409],
    }),
  },
  '/admin/orders/{id}/reopen-delivery': {
    post: operation({
      tag: 'Admin: Orders', summary: 'Undo a mistaken "delivered" (super admin)', security: 'admin', parameters: [idParam('Order', ORDER_ID)],
      body: jsonBody('POST /admin/orders/{id}/reopen-delivery', reopenDeliveryBodySchema, {
        valid: { summary: 'Reason is required', value: { reason: 'Marked delivered by mistake; customer has not received it' } },
        statusOnly: {
          summary: 'The goods stayed with the customer: return windows keep their start',
          value: { reason: 'Marked delivered twice by mistake; the customer has the goods', goodsReturned: false },
        },
      }),
      data: ref('AdminOrder'), example: { ...exampleAdminOrderDetail, orderStatus: 'OUT_FOR_DELIVERY' }, errors: [400, 401, 403, 404, 409],
    }),
  },
  '/admin/orders/{id}/payments': {
    post: operation({
      tag: 'Admin: Payments', summary: 'Record money received (advance, part or the rest)', security: 'admin', parameters: [idParam('Order', ORDER_ID)],
      description: [
        'Prepaid, part-paid and cash-on-delivery orders all record money the same way: one permanent payment row per amount received, recorded by the shop (there is no payment gateway).',
        'The amount cannot exceed what is still due. `collectedByRiderId` (cash only) means a rider took the cash at the door: it then counts as cash that rider holds until handed over.',
        'Safe to retry: the same `requestId` with the same details returns the first result; other details are refused with `IDEMPOTENCY_CONFLICT`.',
      ].join('\n\n'),
      body: jsonBody('POST /admin/orders/{id}/payments', receivePaymentBody, {
        upiAdvance: { summary: 'UPI advance before delivery', value: { requestId: REQUEST_ID, amountPaise: 10000, method: 'UPI', reference: 'UPI-4471-AXIS' } },
        riderCash: { summary: 'Cash taken by a rider at the door', value: { requestId: REQUEST_ID, amountPaise: 23000, method: 'CASH', collectedByRiderId: RIDER_ID } },
      }),
      data: ref('AdminOrder'), example: { ...exampleAdminOrderDetail, amountPaidPaise: 10000, amountDuePaise: 13000, payments: [examplePayment] },
      errors: [400, 401, 404, [409, 'IDEMPOTENCY_CONFLICT', 'This retry key was already used for a different payment.'], [422, 'PAYMENT_NOT_ALLOWED', 'Only 13000 paise is still due on this order.']],
    }),
  },
  '/admin/orders/{id}/payments/refund-advance': {
    post: operation({
      tag: 'Admin: Payments', summary: 'Give money back before delivery', security: 'admin', parameters: [idParam('Order', ORDER_ID)],
      description: 'For an order that is not delivered (including after a failed delivery), for example before cancelling it: an order with money on it cannot be cancelled until that money is refunded. A reason is required. A delivered order is refunded through a return case instead.',
      body: jsonBody('POST /admin/orders/{id}/payments/refund-advance', refundAdvanceBody, {
        valid: { summary: 'Advance returned by UPI', value: { requestId: REQUEST_ID, amountPaise: 10000, method: 'UPI', reference: 'UPI-REF-8821', reason: 'Customer cancelled before dispatch' } },
      }),
      data: ref('AdminOrder'), example: { ...exampleAdminOrderDetail, amountPaidPaise: 0, amountDuePaise: 23000 },
      errors: [400, 401, 404, 409, [422, 'PAYMENT_NOT_ALLOWED', 'Advance refunds are for orders not yet delivered. A delivered order is refunded through a return case.']],
    }),
  },
  '/admin/orders/{id}/payments/{paymentId}/reverse': {
    post: operation({
      tag: 'Admin: Payments', summary: 'Reverse a payment recorded by mistake (super admin)', security: 'admin',
      parameters: [idParam('Order', ORDER_ID), pathParam('paymentId', 'Payment id (from the order\'s `payments`)', PAYMENT_ID)],
      description: 'Nothing is deleted: a correcting entry cancels the payment and both stay in the list. A rider\'s cash payment is also taken off that rider\'s cash. Refused once a return case exists for the order.',
      body: jsonBody('POST /admin/orders/{id}/payments/{paymentId}/reverse', reversePaymentBody, {
        valid: { summary: 'Reason is required', value: { requestId: REQUEST_ID, reason: 'Recorded on the wrong order' } },
      }),
      data: ref('AdminOrder'), example: { ...exampleAdminOrderDetail, amountPaidPaise: 0, amountDuePaise: 23000 },
      errors: [400, 401, 403, [404, 'PAYMENT_NOT_FOUND', 'This payment does not exist on this order.'], [409, 'INVALID_PAYMENT_TRANSITION', 'This payment was already reversed.']],
    }),
  },
  '/admin/orders/{id}/rider': {
    post: operation({
      tag: 'Admin: Riders', summary: 'Give an order to a rider, move it, or take it back', security: 'admin', parameters: [idParam('Order', ORDER_ID)],
      description: 'Only while the order is PLACED, CONFIRMED, PACKED or OUT_FOR_DELIVERY, and only to an active rider. Moving an order away from a rider (to another or to nobody: `riderId: null`) needs a reason. Every change is kept in the order\'s rider history.',
      body: jsonBody('POST /admin/orders/{id}/rider', assignBody, {
        assign: { summary: 'First assignment', value: { requestId: REQUEST_ID, riderId: RIDER_ID } },
        move: { summary: 'Move to another rider', value: { requestId: REQUEST_ID, riderId: RIDER_ID, reason: 'Ravi is off sick today' } },
      }),
      data: ref('AdminOrder'), example: { ...exampleAdminOrderDetail, rider: exampleRiderRef, riderAssignedAt: NOW },
      errors: [400, 401, 404, [422, 'REASON_REQUIRED', 'This order already has a rider. Give a reason for moving it.']],
    }),
  },
  '/admin/orders/assign-rider': {
    post: operation({
      tag: 'Admin: Riders', summary: 'Give several orders to one rider (all or nothing)', security: 'admin',
      description: 'Up to 100 orders. Orders that already belong to the chosen rider are left as they are. If any order cannot be assigned, none are.',
      body: jsonBody('POST /admin/orders/assign-rider', bulkAssignBody, {
        valid: { summary: 'Two orders to one rider', value: { requestId: REQUEST_ID, orderIds: [ORDER_ID, 'clx9o2k4a0002abcd1234order1'], riderId: RIDER_ID } },
      }),
      data: { type: 'object', additionalProperties: true }, example: { changed: 2 },
      errors: [400, 401, 404, 422],
    }),
  },

  // ------------------------------------------------------------ Admin: products
  '/admin/products': {
    get: operation({
      tag: 'Admin: Products', summary: 'List products (inactive included)', security: 'admin',
      parameters: queryParameters(adminListProductsQuerySchema, { page: 1, limit: 25, search: 'notebook', isActive: 'true', lowStock: 'true' }),
      data: page(ref('AdminProduct')), example: { items: [exampleAdminProduct], pagination: { page: 1, limit: 25, total: 1, totalPages: 1 } }, errors: [400, 401],
    }),
    post: operation({
      tag: 'Admin: Products', summary: 'Create a product', security: 'admin', status: 201, okDescription: 'Created',
      description: 'Money is integer paise. The selling price may not exceed the MRP. `stockQuantity` is only the opening stock: later changes go through inventory adjustments, which are audited.',
      body: jsonBody('POST /admin/products', createProductBodySchema, {
        standard: {
          summary: 'Ordinary product',
          value: {
            name: 'Classmate Notebook A4 (180 pages)', description: 'Ruled A4 notebook with a hard cover.', categoryId: CATEGORY_ID, brand: 'Classmate',
            sku: 'STN-NB-A4-180', mrpPaise: 12000, sellingPricePaise: 10500, stockQuantity: 50, lowStockThreshold: 5,
            isFeatured: true, gstRatePercent: 12, hsnCode: '4820',
            images: [{ url: '/uploads/7f3c1a9e-2b4d-4e6f-8a1c-5d9e0b3f7a21.jpg', altText: 'Notebook cover' }],
          },
        },
        minimal: {
          summary: 'Only the required fields',
          value: { name: 'Gel Pen Blue', description: 'Smooth 0.5mm gel pen.', categoryId: CATEGORY_ID, sku: 'STN-PEN-GEL-BL', mrpPaise: 2000, sellingPricePaise: 1800 },
        },
      }),
      data: ref('AdminProduct'), example: exampleAdminProduct,
      errors: [400, 401, [409, 'DUPLICATE_SKU', 'A product with this SKU already exists.'], 404],
    }),
  },
  '/admin/products/{id}': {
    get: operation({ tag: 'Admin: Products', summary: 'Product details', security: 'admin', parameters: [idParam('Product', PRODUCT_ID)], data: ref('AdminProduct'), example: exampleAdminProduct, errors: [401, [404, 'PRODUCT_NOT_FOUND', 'This product does not exist.']] }),
    patch: operation({
      tag: 'Admin: Products', summary: 'Edit a product', security: 'admin', parameters: [idParam('Product', PRODUCT_ID)],
      description: 'Send only the fields to change (at least one). Stock cannot be edited here (the field is rejected): use the inventory adjustment. Deactivate with `isActive: false` rather than deleting, so past orders keep their history.',
      body: jsonBody('PATCH /admin/products/{id}', updateProductBodySchema, {
        price: { summary: 'Change the price', value: { mrpPaise: 13000, sellingPricePaise: 11000 } },
        deactivate: { summary: 'Hide from customers', value: { isActive: false } },
        minimum: { summary: 'Sell at least 3 pieces per order', value: { minOrderQuantity: 3 } },
      }),
      data: ref('AdminProduct'), example: exampleAdminProduct, errors: [400, 401, 404, 409],
    }),
  },
  '/admin/products/{id}/inventory-adjustment': {
    post: operation({
      tag: 'Admin: Products', summary: 'Adjust stock (audited)', security: 'admin', parameters: [idParam('Product', PRODUCT_ID)],
      description: 'Positive adds stock (a supplier delivery), negative removes it (damage, loss). A reason is required and kept in the inventory history. Stock cannot drop below what open orders have reserved.',
      body: jsonBody('POST /admin/products/{id}/inventory-adjustment', inventoryAdjustmentBodySchema, {
        restock: { summary: 'Supplier delivery', value: { quantityDelta: 24, note: 'Restock from supplier, invoice #8841' } },
        damage: { summary: 'Damaged units', value: { quantityDelta: -2, note: 'Water damage in storage' } },
      }),
      data: ref('AdminProduct'), example: { ...exampleAdminProduct, stockQuantity: 74, availableQuantity: 66 },
      errors: [400, 401, 404, [409, 'ADJUSTMENT_BELOW_RESERVED', 'Stock cannot go below the 8 units reserved by open orders.']],
    }),
  },

  // ------------------------------------------------------------ Admin: categories
  '/admin/categories': {
    get: operation({ tag: 'Admin: Categories', summary: 'List categories (inactive included)', security: 'admin', data: { type: 'array', items: ref('AdminCategory') }, example: [exampleAdminCategory], errors: [401] }),
    post: operation({
      tag: 'Admin: Categories', summary: 'Create a category', security: 'admin', status: 201, okDescription: 'Created',
      description: 'Categories are data, so new ones appear in the app without a release. Categories nest up to 10 levels deep (Stationery > Colors > Wax Color).',
      body: jsonBody('POST /admin/categories', createCategoryBodySchema, {
        top: { summary: 'Top-level category', value: { name: 'Gift Items', description: 'Gifts for every occasion', displayOrder: 2 } },
        sub: { summary: 'Subcategory', value: { name: 'Greeting Cards', slug: 'greeting-cards', parentId: CATEGORY_ID, displayOrder: 1, isActive: true } },
      }),
      data: ref('AdminCategory'), example: exampleAdminCategory,
      errors: [400, 401, 404, [409, 'DUPLICATE_SLUG', 'A category with this slug already exists.']],
    }),
  },
  '/admin/categories/{id}': {
    patch: operation({
      tag: 'Admin: Categories', summary: 'Edit or deactivate a category', security: 'admin', parameters: [idParam('Category', CATEGORY_ID)],
      body: jsonBody('PATCH /admin/categories/{id}', updateCategoryBodySchema, {
        reorder: { summary: 'Change display order', value: { displayOrder: 3 } },
        deactivate: { summary: 'Hide the category', value: { isActive: false } },
      }),
      data: ref('AdminCategory'), example: exampleAdminCategory, errors: [400, 401, 404, 409],
    }),
  },

  // ------------------------------------------------------------ Admin: website home page
  '/admin/home-page': {
    get: operation({
      tag: 'Admin: Categories', summary: 'The website\'s home page, for editing', security: 'admin',
      description: '`content` is what is saved (null: nothing yet), `standard` the website\'s standard page to start from, `version` goes back with the save.',
      data: { type: 'object', additionalProperties: true }, example: exampleAdminHomePage, errors: [401, 403],
    }),
    put: operation({
      tag: 'Admin: Categories', summary: 'Save the website\'s home page', security: 'admin',
      description: 'The whole page at once. `content: null` puts the standard page back. Pictures must be uploaded first (POST /admin/uploads).',
      body: jsonBody('PUT /admin/home-page', saveHomePageBodySchema, {
        save: { summary: 'Save', value: { version: 0, content: exampleHomeContent } },
        standard: { summary: 'Standard page again', value: { version: 1, content: null } },
      }),
      data: { type: 'object', additionalProperties: true }, example: exampleAdminHomePage,
      errors: [400, 401, 403, [409, 'HOME_PAGE_CHANGED', 'Someone else changed the home page while you were editing. Reload to see their version.']],
    }),
  },

  // ------------------------------------------------------------ Admin: coupons
  '/admin/coupons': {
    get: operation({
      tag: 'Admin: Orders', summary: 'List coupons, newest first', security: 'admin',
      description: 'With how often each was used (orders not cancelled), what it took off them and what those orders came to. `status`: SCHEDULED, ACTIVE, USED_UP, ENDED or OFF.',
      data: { type: 'array', items: { type: 'object', additionalProperties: true } }, example: [exampleCoupon], errors: [401, 403],
    }),
    post: operation({
      tag: 'Admin: Orders', summary: 'Create a coupon (super admin)', security: 'admin', status: 201,
      description: 'AMOUNT needs `amountPaise`; PERCENT needs `percent` and `maxDiscountPaise`. `startsOn` and `endsOn` are shop days, both included.',
      body: jsonBody('POST /admin/coupons', createCouponBodySchema, {
        amount: { summary: 'Rs 50 off a first order', value: { code: 'WELCOME50', type: 'AMOUNT', amountPaise: 5000, minimumOrderPaise: 49900, startsOn: '2027-01-01', endsOn: '2027-01-31', maxUses: 100, firstOrderOnly: true } },
        percent: { summary: '10% off, at most Rs 100', value: { code: 'HOLI10', type: 'PERCENT', percent: 10, maxDiscountPaise: 10000, minimumOrderPaise: 69900, startsOn: '2027-03-15', endsOn: '2027-03-22', maxUses: 200 } },
      }),
      data: { type: 'object', additionalProperties: true }, example: exampleCoupon,
      errors: [400, 401, 403, [409, 'DUPLICATE_CODE', 'There is already a coupon with this code.']],
    }),
  },
  '/admin/coupons/{id}': {
    patch: operation({
      tag: 'Admin: Orders', summary: 'Change or switch off a coupon (super admin)', security: 'admin', parameters: [idParam('Coupon', exampleCoupon.id)],
      description: 'Once an order has used it, only `endsOn`, `maxUses`, `isPublic` and `isActive` can change.',
      body: jsonBody('PATCH /admin/coupons/{id}', updateCouponBodySchema, { off: { summary: 'Switch off', value: { isActive: false } } }),
      data: { type: 'object', additionalProperties: true }, example: exampleCoupon,
      errors: [400, 401, 403, 404, [409, 'COUPON_IN_USE', 'Orders have used this coupon, so only its last day, total uses and visibility can change.']],
    }),
    delete: operation({
      tag: 'Admin: Orders', summary: 'Delete a coupon no order used (super admin)', security: 'admin', parameters: [idParam('Coupon', exampleCoupon.id)],
      data: { type: 'object', properties: { deleted: { type: 'boolean' } } }, example: { deleted: true },
      errors: [401, 403, 404, [409, 'COUPON_IN_USE', 'Orders have used this coupon, so it cannot be deleted. Switch it off instead.']],
    }),
  },

  // ------------------------------------------------------------ Admin: delivery areas
  '/admin/delivery-areas': {
    get: operation({ tag: 'Admin: Delivery Areas', summary: 'List delivery areas (inactive included)', security: 'admin', data: { type: 'array', items: ref('AdminDeliveryArea') }, example: [exampleAdminArea], errors: [401] }),
    post: operation({
      tag: 'Admin: Delivery Areas', summary: 'Create a delivery area', security: 'admin', status: 201, okDescription: 'Created',
      description: 'All amounts are integer paise. `null` for the minimum order or free-delivery threshold means "none".',
      body: jsonBody('POST /admin/delivery-areas', createDeliveryAreaBodySchema, {
        valid: { summary: '₹20 charge, ₹100 minimum, free above ₹500', value: { name: 'Gandhi Nagar', pincodes: ['411001', '411002'], deliveryChargePaise: 2000, minimumOrderPaise: 10000, freeDeliveryThresholdPaise: 50000 } },
        radius: { summary: 'Within 6 km of the shop (needs the shop location)', value: { name: 'Near the shop', pincodes: ['411001'], maxDeliveryRadiusKm: 6, deliveryChargePaise: 2000 } },
      }),
      data: ref('AdminDeliveryArea'), example: exampleAdminArea, errors: [400, 401, [409, 'DUPLICATE_NAME', 'There is already a delivery area called "Gandhi Nagar".']],
    }),
  },
  '/admin/delivery-areas/{id}': {
    patch: operation({
      tag: 'Admin: Delivery Areas', summary: 'Edit or deactivate a delivery area', security: 'admin', parameters: [idParam('Delivery area', AREA_ID)],
      body: jsonBody('PATCH /admin/delivery-areas/{id}', updateDeliveryAreaBodySchema, {
        charge: { summary: 'Raise the delivery charge', value: { deliveryChargePaise: 3000 } },
        off: { summary: 'Stop delivering here', value: { isActive: false } },
        pincodes: { summary: 'Serve more pincodes', value: { pincodes: ['411001', '411002', '411003'] } },
      }),
      data: ref('AdminDeliveryArea'), example: exampleAdminArea, errors: [400, 401, 404, [409, 'DUPLICATE_PINCODE', '411002 is already served by "Model Town".']],
    }),
  },

  // ------------------------------------------------------------ Admin: returns and refunds
  '/admin/returns': {
    get: operation({
      tag: 'Admin: Returns', summary: 'List return and refund cases', security: 'admin',
      parameters: queryParameters(returnListQuery, { page: 1, limit: 25, search: 'DK-2026', status: 'APPROVED', kind: 'RETURN_REFUND', goodsStage: 'PICKUP_SCHEDULED' }),
      data: page(ref('ReturnCase')), example: { items: [exampleReturnCase], pagination: { page: 1, limit: 25, total: 1, totalPages: 1 } }, errors: [400, 401],
    }),
    post: operation({
      tag: 'Admin: Returns', summary: 'Open a return or refund case for a delivered order', security: 'admin', status: 201, okDescription: 'Created',
      description: 'Return only (no money), refund only (no goods) or return and refund. Quantities cannot exceed what is still returnable; only one open case per order. `clientRequestId` makes it safe to retry.',
      body: jsonBody('POST /admin/returns', createReturnBody, {
        valid: { summary: 'Return one item for a refund', value: { clientRequestId: REQUEST_ID, orderId: ORDER_ID, kind: 'RETURN_REFUND', reason: 'Wrong colour delivered', requestedAmountPaise: 10500, items: [{ orderItemId: 'clx9i2k4a0001abcd1234item00', quantity: 1 }] } },
      }),
      data: ref('ReturnCase'), example: { ...exampleReturnCase, status: 'REQUESTED', approvedAmountPaise: null }, errors: [400, 401, 404, 409, 422],
    }),
  },
  '/admin/returns/summary': {
    get: operation({ tag: 'Admin: Returns', summary: 'Counts and money owed for the Returns page', security: 'admin', data: { type: 'object', additionalProperties: true }, example: { total: 3, requested: 1, approved: 1, completed: 1, rejected: 0, withdrawn: 0, customerRequests: 1, awaitingPayoutPaise: 10500, refundedPaise: 5000, waitingPickup: 1, pickupsDue: 1, notSellableUnits: 0 }, errors: [401] }),
  },
  '/admin/returns/pickups': {
    get: operation({
      tag: 'Admin: Returns', summary: 'Pickups planned for a shop day', security: 'admin',
      parameters: queryParameters(pickupsQuery, { date: '2026-11-04' }),
      description: 'Pickups scheduled for the day (IST, default today), plus how many are overdue from earlier days and how many approved returns still have no pickup day.',
      data: { type: 'object', additionalProperties: true }, example: { date: '2026-11-04', pickups: [exampleReturnCase], overdue: 0, unscheduled: 1 }, errors: [400, 401],
    }),
  },
  '/admin/returns/reconciliation': {
    get: operation({
      tag: 'Admin: Returns', summary: 'Cash collected against cash refunds paid, for a period', security: 'admin',
      parameters: queryParameters(reconciliationQuery, { from: '2026-11-01', to: '2026-11-04' }),
      data: { type: 'object', additionalProperties: true }, example: { from: '2026-11-01', to: '2026-11-04', collectedPaise: 184500, refundedPaise: 10500, netCashMovementPaise: 174000, approvedAwaitingPaise: 0, completedCases: 1 }, errors: [400, 401],
    }),
  },
  '/admin/returns/order/{id}': {
    get: operation({ tag: 'Admin: Returns', summary: 'An order\'s returnable items, cases and money', security: 'admin', parameters: [idParam('Order', ORDER_ID)], data: { type: 'object', additionalProperties: true }, example: { order: { id: ORDER_ID, orderNumber: ORDER_NUMBER, orderStatus: 'DELIVERED' }, summary: { collectedPaise: 23000, completedRefundPaise: 0, approvedAwaitingPaise: 10500, remainingRefundablePaise: 12500, netCashRetainedPaise: 23000 }, cases: [exampleReturnCase] }, errors: [401, 404] }),
  },
  '/admin/returns/{id}': {
    get: operation({ tag: 'Admin: Returns', summary: 'A case with its items and full action history', security: 'admin', parameters: [idParam('Return case', RETURN_ID)], data: ref('ReturnCase'), example: exampleReturnCase, errors: [401, [404, 'RETURN_NOT_FOUND', 'This return/refund case does not exist.']] }),
  },
  '/admin/returns/{id}/actions': {
    post: operation({
      tag: 'Admin: Returns', summary: 'Move a case along: approve, schedule pickup, pick up, receive, pay refund…', security: 'admin', parameters: [idParam('Return case', RETURN_ID)],
      description: [
        'One endpoint for every step, chosen by `action`: APPROVE, REJECT, SCHEDULE_PICKUP, PICKUP_FAILED, PICK_UP, RECEIVE, RESTOCK, PAY_REFUND and more. A note is always required; doorstep steps may say who did them and when (`performedByName`, `performedAt`).',
        'A refund paid at the door is recorded with PICK_UP and its receipt number; otherwise PAY_REFUND after inspection. Cash handed back by a rider comes out of the cash that rider holds.',
        'Retrying with the same `requestId` and details returns the first result; a receipt number cannot be reused.',
      ].join('\n\n'),
      body: jsonBody('POST /admin/returns/{id}/actions', returnActionBody, {
        approve: { summary: 'Approve, refund at the door', value: { requestId: REQUEST_ID, note: 'Agreed on the phone', action: 'APPROVE', approvedAmountPaise: 10500, refundTiming: 'AT_PICKUP' } },
        schedule: { summary: 'Schedule the pickup with a rider', value: { requestId: REQUEST_ID, note: 'Customer free after 4 pm', action: 'SCHEDULE_PICKUP', pickupDate: '2026-11-05', pickupSlot: '4-6 pm', riderId: RIDER_ID } },
        pickUp: { summary: 'Picked up, refund paid at the door', value: { requestId: REQUEST_ID, note: 'Box opened, all parts there', action: 'PICK_UP', payoutReference: 'DOOR-41' } },
        payRefund: { summary: 'Refund paid later by UPI', value: { requestId: REQUEST_ID, note: 'Paid after inspection', action: 'PAY_REFUND', payoutReference: 'UPI-REF-8822', method: 'UPI' } },
        reject: { summary: 'Reject, with a reason for the customer', value: { requestId: REQUEST_ID, note: 'Seal broken, used. Checked photos on WhatsApp.', action: 'REJECT', customerReason: 'The item was used, so it cannot be returned.' } },
      }),
      data: ref('ReturnCase'), example: { ...exampleReturnCase, goodsStage: 'PICKED_UP', refundPaidAt: NOW, payoutReference: 'DOOR-41' },
      errors: [400, 401, 404, [409, 'RETURN_NOT_ALLOWED', 'This refund is paid at the door: record the receipt number of the cash handed back.'], 422],
    }),
  },
  '/admin/returns/{id}/pickup-rider': {
    post: operation({
      tag: 'Admin: Returns', summary: 'Give a pickup to a rider, move it, or take it back', security: 'admin', parameters: [idParam('Return case', RETURN_ID)],
      description: 'Same rules as an order\'s rider: an active rider, and a reason when it moves away from one.',
      body: jsonBody('POST /admin/returns/{id}/pickup-rider', assignBody, {
        valid: { summary: 'Give the pickup to a rider', value: { requestId: REQUEST_ID, riderId: RIDER_ID } },
      }),
      data: ref('ReturnCase'), example: exampleReturnCase, errors: [400, 401, 404, 422],
    }),
  },

  // ------------------------------------------------------------ Admin: riders and cash
  '/admin/riders': {
    get: operation({ tag: 'Admin: Riders', summary: 'Riders with open work and cash in hand', security: 'admin', data: { type: 'array', items: ref('RiderSummary') }, example: [exampleRider], errors: [401] }),
  },
  '/admin/riders/{id}': {
    get: operation({ tag: 'Admin: Riders', summary: 'One rider: cash in hand, open work, last handover', security: 'admin', parameters: [idParam('Rider', RIDER_ID)], data: { type: 'object', additionalProperties: true }, example: { ...exampleRider, lastLoginAt: NOW, lastHandover: { amountPaise: 50000, happenedAt: NOW, recordedByName: 'Shop Owner' } }, errors: [401, [404, 'RIDER_NOT_AVAILABLE', 'This rider does not exist.']] }),
  },
  '/admin/riders/{id}/ledger': {
    get: operation({
      tag: 'Admin: Riders', summary: 'A rider\'s cash entries, newest first', security: 'admin', parameters: [idParam('Rider', RIDER_ID), ...queryParameters(ledgerQuery, { page: 1, limit: 25, from: '2026-11-01', to: '2026-11-04' })],
      description: 'Permanent entries: COD_COLLECTED (+), REFUND_PAID (−), HANDOVER (−) and CORRECTION (±). Cash in hand is their sum.',
      data: page(ref('RiderCashEntry')), example: { items: [exampleCashEntry], pagination: { page: 1, limit: 25, total: 1, totalPages: 1 } }, errors: [400, 401],
    }),
  },
  '/admin/riders/{id}/history': {
    get: operation({
      tag: 'Admin: Riders', summary: 'What a rider did in a period', security: 'admin', parameters: [idParam('Rider', RIDER_ID), ...queryParameters(periodQuery, { from: '2026-11-01', to: '2026-11-04' })],
      description: 'Deliveries (with failure reasons), pickups, moves to or from the rider and cash entries, with the cash held at the start and end. Shop days in IST; at most one year. Defaults to today.',
      data: { type: 'object', additionalProperties: true },
      example: { rider: { id: RIDER_ID, name: 'Ravi Kumar' }, from: '2026-11-04', to: '2026-11-04', cash: { openingPaise: 0, collectedPaise: 23000, refundsPaidPaise: 0, handedOverPaise: 23000, correctionsPaise: 0, closingPaise: 0 }, deliveries: [], pickups: [], moves: [], entries: [exampleCashEntry] },
      errors: [400, 401, 404],
    }),
  },
  '/admin/riders/{id}/history/export': {
    get: download({ tag: 'Admin: Riders', summary: 'The same history as an Excel file', parameters: [idParam('Rider', RIDER_ID), ...queryParameters(periodQuery, { from: '2026-11-01', to: '2026-11-04' })], filename: 'doorkart-rider-ravi-kumar-2026-11-01-to-2026-11-04.xlsx', sheets: 'Summary, Deliveries, Pickups, Moves, Cash' }),
  },
  '/admin/riders/{id}/handovers': {
    post: operation({
      tag: 'Admin: Riders', summary: 'Record cash a rider hands to the shop', security: 'admin', status: 201, okDescription: 'Recorded', parameters: [idParam('Rider', RIDER_ID)],
      description: 'Admin or super admin. Never more than the rider holds. Safe to retry with the same `requestId`.',
      body: jsonBody('POST /admin/riders/{id}/handovers', handoverBody, {
        valid: { summary: 'Evening handover', value: { requestId: REQUEST_ID, amountPaise: 23000, note: 'Handed in at the counter' } },
      }),
      data: { type: 'object', properties: { cashInHandPaise: { type: 'integer' } } }, example: { cashInHandPaise: 0 },
      errors: [400, 401, 404, 409, [422, 'CASH_LIMIT_EXCEEDED', 'Ravi Kumar holds 20000 paise; a handover cannot be more than that.']],
    }),
  },
  '/admin/riders/{id}/corrections': {
    post: operation({
      tag: 'Admin: Riders', summary: 'Correct a rider\'s cash balance (super admin)', security: 'admin', status: 201, okDescription: 'Recorded', parameters: [idParam('Rider', RIDER_ID)],
      description: 'A signed amount with a reason: negative when the rider holds less than recorded, positive when more. Kept permanently; never an edit.',
      body: jsonBody('POST /admin/riders/{id}/corrections', correctionBody, {
        short: { summary: 'Counted ₹50 short', value: { requestId: REQUEST_ID, amountPaise: -5000, reason: 'Counted 50 short at the evening handover' } },
      }),
      data: { type: 'object', properties: { cashInHandPaise: { type: 'integer' } } }, example: { cashInHandPaise: 18000 }, errors: [400, 401, 403, 404, 409],
    }),
  },
  '/admin/riders/{id}/settlements': {
    get: operation({
      tag: 'Admin: Riders', summary: 'Money updates from a rider\'s phone that wait for the shop, and the closed ones', security: 'admin',
      parameters: [idParam('Rider', RIDER_ID), ...queryParameters(settlementsQuery, { page: 1, limit: 25 })],
      description: 'An update the server refused and the rider sent to the shop. `open` is oldest first; `settled` is newest first, a page at a time. `paymentReversed` says the linked payment was reversed afterwards.',
      data: { type: 'object', additionalProperties: true }, example: { ...exampleSettlements, open: [exampleReport] }, errors: [400, 401, 403, 404],
    }),
    post: operation({
      tag: 'Admin: Riders', summary: 'Close a money update from a rider\'s phone', security: 'admin', status: 201, okDescription: 'Closed', parameters: [idParam('Rider', RIDER_ID)],
      description: 'Never creates or changes money: record it first in the usual way, then link that record. A payment must be cash on this order naming this rider and not reversed; a refund must be this rider\'s for this return; a correction must go in the direction the money moved. Each record closes one update. `NO_MONEY_MOVED` needs a super admin and `currentPassword`. Kept permanently.',
      body: jsonBody('POST /admin/riders/{id}/settlements', settleBody, {
        payment: { summary: 'The cash was recorded as a payment', value: { requestId: REQUEST_ID, reportId: 'clx9u2k4a0001abcd1234report', resolution: 'PAYMENT_RECORDED', orderPaymentId: 'clx9p2k4a0001abcd1234payment', reason: 'Ravi handed the cash in at 6 pm' } },
        none: { summary: 'No money moved (super admin)', value: { requestId: REQUEST_ID, reportId: 'clx9u2k4a0001abcd1234report', resolution: 'NO_MONEY_MOVED', reason: 'Customer paid Sunil, not Ravi', currentPassword: 'the-super-admin-password' } },
      }),
      data: { type: 'object', additionalProperties: true }, example: exampleSettlements,
      errors: [400, 401, 403, [404, 'SETTLEMENT_NOT_FOUND', 'This update from the rider\'s phone does not exist.'], [409, 'OPERATION_ALREADY_SETTLED', 'This update is already closed. Reload the page to see how.'], [422, 'SETTLEMENT_NOT_ALLOWED', 'Choose a cash payment on this order that names this rider and was not reversed.'], 429],
    }),
  },
  '/admin/riders/{id}/settlements/{reportId}': {
    get: operation({
      tag: 'Admin: Riders', summary: 'One waiting update, with the records that could close it', security: 'admin',
      parameters: [idParam('Rider', RIDER_ID), pathParam('reportId', 'The update\'s id from the list', 'clx9u2k4a0001abcd1234report')],
      description: 'Only records a settlement would accept: this rider\'s cash payments on the order, the refund for the return, and the latest matching corrections. Amounts are positive.',
      data: { type: 'object', additionalProperties: true },
      example: { report: exampleReport, payments: [{ id: 'clx9p2k4a0001abcd1234payment', amountPaise: 23000, note: null, recordedByName: 'Shop Owner', happenedAt: NOW }], refunds: [], corrections: [] },
      errors: [401, 403, 404],
    }),
  },
  '/admin/cash/daily': {
    get: operation({
      tag: 'Admin: Cash', summary: 'One shop day of money in and out', security: 'admin', parameters: queryParameters(dayQuery, { date: '2026-11-04' }),
      description: 'Money received by method (after advance refunds and reversals), counter cash and rider cash apart, cash handed in by riders, cash refunds paid by the shop and by riders, cash into the shop\'s drawer, and each rider\'s opening and closing balance. Defaults to today (IST).',
      data: { type: 'object', additionalProperties: true },
      example: { day: '2026-11-04', received: { CASH: 46000, UPI: 10000 }, cash: { atCounterPaise: 23000, byRidersPaise: 23000, handedOverByRidersPaise: 23000, refundsPaidByShopPaise: 0, refundsPaidByRidersPaise: 0, intoShopPaise: 46000, withRidersAtClosePaise: 0 }, refunds: {}, riders: [{ riderId: RIDER_ID, name: 'Ravi Kumar', isActive: true, openingPaise: 0, collectedPaise: 23000, refundsPaidPaise: 0, handedOverPaise: 23000, correctionsPaise: 0, closingPaise: 0 }] },
      errors: [400, 401],
    }),
  },
  '/admin/cash/daily/export': {
    get: download({ tag: 'Admin: Cash', summary: 'The same day as an Excel file', parameters: queryParameters(dayQuery, { date: '2026-11-04' }), filename: 'doorkart-cash-2026-11-04.xlsx', sheets: 'Summary, Riders, Payments, Rider cash, Refunds' }),
  },

  // ------------------------------------------------------------ Rider app
  '/rider/auth/login': {
    post: operation({
      tag: 'Rider app', summary: 'Rider sign in (returns a bearer token)', security: 'none',
      description: 'Rider accounts only: a shop account gets the same `INVALID_CREDENTIALS` answer as a wrong password. Send the token as `Authorization: Bearer <token>` on every other `/rider` request. It ends at once on sign-out or when the rider is deactivated. Shares the admin panel\'s sign-in attempt limits. `api.version` says what this server supports: version 2 has request and attempt keys, exact replays, `TASK_CHANGED`, `/history` and `/operations`. The app sends no action to a server below the version it needs.',
      body: jsonBody('POST /rider/auth/login', loginBodySchema, {
        valid: { summary: 'Rider', value: { email: 'ravi@doorkart.in', password: 'the-rider-password' } },
      }),
      data: { type: 'object', additionalProperties: true }, example: { token: 'p0Q3sJ8m-rider-session-token-example', expiresAt: '2026-12-04T09:30:00.000Z', rider: { id: RIDER_ID, name: 'Ravi Kumar', email: 'ravi@doorkart.in' }, api: { version: 2 } },
      errors: [400, [401, 'INVALID_CREDENTIALS', 'Incorrect email or password.'], 429],
    }),
  },
  '/rider/auth/me': {
    get: operation({ tag: 'Rider app', summary: 'Who am I, and what this server supports', security: 'rider', data: { type: 'object', additionalProperties: true }, example: { rider: { id: RIDER_ID, name: 'Ravi Kumar', email: 'ravi@doorkart.in' }, api: { version: 2 } }, errors: [401, 403] }),
  },
  '/rider/auth/logout': {
    post: operation({ tag: 'Rider app', summary: 'Sign out (ends this token)', security: 'rider', data: { type: 'object', properties: { loggedOut: { type: 'boolean' } } }, example: { loggedOut: true }, errors: [401] }),
  },
  '/rider/today': {
    get: operation({
      tag: 'Rider app', summary: 'My open deliveries and pickups, and the cash I hold', security: 'rider',
      description: 'Only the signed-in rider\'s own work. Each delivery says how much cash to collect (`amountDuePaise`, 0 when prepaid); each pickup how much cash to hand back at the door (`refundAtDoorPaise`). Every task carries its `attemptKey`: send it back with an action on that task. Deliveries (and the `order` of each pickup) carry the customer\'s `deliveryInstructions` and map pin (`latitude`, `longitude`, both null without one; customer-given), for a Navigate button. `pinPincodeMismatch` is true when the pincode read from that pin differs from the typed one: show "The pin may be wrong. Call the customer before you go." (the pin\'s own pincode is never sent). `cashRisk` is yes or no only (the shop flagged the customer); show "collect the cash before handing over the goods" only when money is due.',
      data: { type: 'object', additionalProperties: true },
      example: { cashInHandPaise: 23000, deliveries: [{ id: ORDER_ID, orderNumber: ORDER_NUMBER, orderStatus: 'OUT_FOR_DELIVERY', customerName: 'Asha Verma', customerPhone: '9876543210', ...exampleDeliveryAddress, totalPaise: 23000, amountDuePaise: 23000, deliveryInstructions: 'Ring twice, blue gate', latitude: 18.516726, longitude: 73.856255, pinPincodeMismatch: false, cashRisk: false, attemptKey: ATTEMPT_KEY, items: [{ productName: 'Classmate Notebook A4 (180 pages)', packLabel: null, quantity: 2 }] }], pickups: [] },
      errors: [401, 403],
    }),
  },
  '/rider/cash': {
    get: operation({ tag: 'Rider app', summary: 'The cash I hold right now', security: 'rider', data: { type: 'object', properties: { cashInHandPaise: { type: 'integer' } } }, example: { cashInHandPaise: 23000 }, errors: [401, 403] }),
  },
  '/rider/ledger': {
    get: operation({ tag: 'Rider app', summary: 'My cash entries, newest first', security: 'rider', parameters: queryParameters(ledgerQuery, { page: 1, limit: 10 }), data: page(ref('RiderCashEntry')), example: { items: [exampleCashEntry], pagination: { page: 1, limit: 10, total: 1, totalPages: 1 } }, errors: [400, 401, 403] }),
  },
  '/rider/history': {
    get: operation({
      tag: 'Rider app', summary: 'My finished work and cash over a few shop days', security: 'rider', parameters: queryParameters(riderHistoryQuery, { from: '2026-11-04', to: '2026-11-04', page: 1, limit: 25 }),
      description: 'Shop days in IST, today by default, at most 31 days and none in the future. Events newest first, a page at a time, with the period\'s cash (opening, collected, refunds, handed over, corrections, closing). Display only: to know whether a request went through, ask `/rider/operations/{requestId}`.',
      data: { type: 'object', additionalProperties: true },
      example: {
        from: '2026-11-04', to: '2026-11-04',
        cash: { openingPaise: 0, collectedPaise: 23000, refundsPaidPaise: 0, handedOverPaise: 0, correctionsPaise: 0, closingPaise: 23000 },
        events: { items: [{ type: 'DELIVERED', at: NOW, orderNumber: ORDER_NUMBER, returnReference: null, customerName: 'Asha Verma', area: 'Shastri Nagar', cashPaise: 23000, reason: null, recordedBy: 'YOU' }], pagination: { page: 1, limit: 25, total: 1, totalPages: 1 } },
      },
      errors: [400, 401, 403],
    }),
  },
  '/rider/operations/{requestId}': {
    get: operation({
      tag: 'Rider app', summary: 'Did my request go through?', security: 'rider',
      parameters: [pathParam('requestId', 'The request key (UUID) the app sent with the action', REQUEST_ID)],
      description: 'Looks the request key up where each action keeps it, only among the signed-in rider\'s own actions: exact, whatever the date, never by matching history. `applied` is null when this rider\'s key did nothing (or is not this rider\'s). `operationRef` is the short code the app shows. `report` says when it was sent to the shop, and `settlement` how the shop closed it (both null otherwise). Read-only.',
      data: { type: 'object', additionalProperties: true },
      example: { requestId: REQUEST_ID, operationRef: '3F2B-8C1E', applied: { action: 'DELIVERED', taskType: 'ORDER', taskId: ORDER_ID, reference: ORDER_NUMBER, appliedAt: NOW }, report: null, settlement: null },
      errors: [400, 401, 403],
    }),
  },
  '/rider/reports': {
    post: operation({
      tag: 'Rider app', summary: 'Send a refused money update to the shop', security: 'rider',
      description: 'For cash collected or a door refund paid that the server refused to record. Sends the full `requestId` the action was sent with; from then on that key is never applied (`OPERATION_REPORTED`). `result` is REPORTED, ALREADY_REPORTED (the same again), or ALREADY_APPLIED when the update had gone through after all (nothing is written). The task must be or have been this rider\'s.',
      body: jsonBody('POST /rider/reports', reportBody, {
        delivered: { summary: 'Cash collected', value: { requestId: REQUEST_ID, action: 'DELIVERED', orderId: ORDER_ID, amountPaise: 23000, refusalCode: 'TASK_CHANGED', phoneTime: NOW } },
        pickedUp: { summary: 'Refund paid at the door', value: { requestId: REQUEST_ID, action: 'PICKED_UP', returnCaseId: RETURN_ID, amountPaise: 5000, receiptNumber: 'DOOR-41', refusalCode: 'RETURN_CONFLICT' } },
      }),
      data: { type: 'object', additionalProperties: true },
      example: { result: 'REPORTED', requestId: REQUEST_ID, operationRef: '3F2B-8C1E', applied: null, report: { reportedAt: NOW }, settlement: null },
      errors: [400, 401, 403, [404, 'ORDER_NOT_FOUND', 'This order was never on your list.'], [409, 'IDEMPOTENCY_CONFLICT', 'This update was already sent to the shop with other details.']],
    }),
  },
  '/rider/orders/{id}/start': {
    post: operation({
      tag: 'Rider app', summary: 'A packed order leaves with me', security: 'rider', parameters: [idParam('Order', ORDER_ID)],
      description: 'PACKED → OUT_FOR_DELIVERY. Like every rider action it needs `requestId` (the same key again answers REPLAYED with the first result) and `attemptKey` (refused with `TASK_CHANGED` when the order changed since it was read, e.g. the shop sent it out itself).',
      body: jsonBody('POST /rider/orders/{id}/start', appStartBody, {
        valid: { summary: 'Leaving with it', value: { requestId: REQUEST_ID, attemptKey: ATTEMPT_KEY } },
      }),
      data: ref('RiderActionResult'), example: { result: 'APPLIED', appliedAt: NOW, order: { ...exampleRiderOrderResult, orderStatus: 'OUT_FOR_DELIVERY', paymentStatus: 'PENDING', amountPaidPaise: 0, amountDuePaise: 23000 }, attemptKey: ATTEMPT_KEY, cashInHandPaise: 0 },
      errors: [400, 401, 403, [404, 'ORDER_NOT_FOUND', 'This order is not on your list.'], [409, 'TASK_CHANGED', 'This delivery has changed since you last loaded it. Refresh to see where it stands.']],
    }),
  },
  '/rider/orders/{id}/delivered': {
    post: operation({
      tag: 'Rider app', summary: 'Delivered, with the cash I collected', security: 'rider', parameters: [idParam('Order', ORDER_ID)],
      description: 'The delivery and the cash are saved together or not at all. `cashCollectedPaise` is required (0 when nothing was taken, e.g. prepaid); less than the amount due is allowed (the rest stays due), more is refused. The cash then counts as mine until I hand it in. The same `requestId` again answers REPLAYED and never records cash twice; with other content it is refused (`IDEMPOTENCY_CONFLICT`). An `attemptKey` from an earlier trip, assignment or payment state is refused with `TASK_CHANGED`.',
      body: jsonBody('POST /rider/orders/{id}/delivered', appDeliveredBody, {
        cash: { summary: 'Collected the full amount', value: { requestId: REQUEST_ID, attemptKey: ATTEMPT_KEY, cashCollectedPaise: 23000 } },
        prepaid: { summary: 'Prepaid: collected nothing', value: { requestId: REQUEST_ID, attemptKey: ATTEMPT_KEY, cashCollectedPaise: 0 } },
      }),
      data: ref('RiderActionResult'), example: { result: 'APPLIED', appliedAt: NOW, order: exampleRiderOrderResult, attemptKey: ATTEMPT_KEY, cashInHandPaise: 23000 },
      errors: [400, 401, 403, [404, 'ORDER_NOT_FOUND', 'This order is not on your list.'], [409, 'TASK_CHANGED', 'This delivery has changed since you last loaded it. Refresh to see where it stands.'], [409, 'IDEMPOTENCY_CONFLICT', 'This retry key was already used for a different action.'], [409, 'INVALID_ORDER_TRANSITION', 'Start the delivery first: this order is not out for delivery.'], [422, 'PAYMENT_NOT_ALLOWED', 'Only ₹230.00 is due on this order.']],
    }),
  },
  '/rider/orders/{id}/failed': {
    post: operation({
      tag: 'Rider app', summary: 'Could not deliver, with the reason', security: 'rider', parameters: [idParam('Order', ORDER_ID)],
      description: 'OUT_FOR_DELIVERY → DELIVERY_FAILED; the goods come back and the shop sends it out again or cancels it. Refused if money was taken on this trip until that is refunded or reversed. The same `requestId` again answers REPLAYED even after the shop sent the order out again; an `attemptKey` from an earlier trip is refused with `TASK_CHANGED`, so a late request never fails a newer trip.',
      body: jsonBody('POST /rider/orders/{id}/failed', appFailedBody, {
        valid: { summary: 'Customer not at home', value: { requestId: REQUEST_ID, attemptKey: ATTEMPT_KEY, reason: 'Customer not at home' } },
      }),
      data: ref('RiderActionResult'), example: { result: 'APPLIED', appliedAt: NOW, order: { ...exampleRiderOrderResult, orderStatus: 'DELIVERY_FAILED', paymentStatus: 'PENDING', amountPaidPaise: 0, amountDuePaise: 23000 }, attemptKey: ATTEMPT_KEY, cashInHandPaise: 0 },
      errors: [400, 401, 403, [404, 'ORDER_NOT_FOUND', 'This order is not on your list.'], [409, 'TASK_CHANGED', 'This delivery has changed since you last loaded it. Refresh to see where it stands.'], [409, 'INVALID_ORDER_TRANSITION', 'Money was taken on this delivery, so it cannot be marked failed. Refund it to the customer first or, if it was recorded by mistake, reverse it.']],
    }),
  },
  '/rider/pickups/{id}/picked-up': {
    post: operation({
      tag: 'Rider app', summary: 'Picked up the return', security: 'rider', parameters: [idParam('Return case', RETURN_ID)],
      description: 'Only when every item is there and matches (partial pickups are not recorded here). When the refund is paid at the door, `receiptNumber` (the number on the cash handed back) is required and the refund comes out of the cash I hold. The same `requestId` again answers REPLAYED and never hands back cash twice; an `attemptKey` from before a reschedule, a move or a payment change is refused with `TASK_CHANGED`.',
      body: jsonBody('POST /rider/pickups/{id}/picked-up', appPickedUpBody, {
        doorRefund: { summary: 'With a refund paid at the door', value: { requestId: REQUEST_ID, attemptKey: ATTEMPT_KEY, receiptNumber: 'DOOR-41' } },
        plain: { summary: 'No refund at the door', value: { requestId: REQUEST_ID, attemptKey: ATTEMPT_KEY, note: 'Box opened, all parts there' } },
      }),
      data: ref('RiderPickupResult'), example: { result: 'APPLIED', appliedAt: NOW, pickup: { id: RETURN_ID, reference: 'RT-1234RT', goodsStage: 'PICKED_UP', refundPaid: true }, attemptKey: ATTEMPT_KEY, cashInHandPaise: 12500 },
      errors: [400, 401, 403, [404, 'RETURN_NOT_FOUND', 'This pickup is not on your list.'], [409, 'TASK_CHANGED', 'This pickup has changed since you last loaded it. Refresh to see where it stands.'], 409],
    }),
  },
  '/rider/pickups/{id}/missed': {
    post: operation({
      tag: 'Rider app', summary: 'Could not pick up, with the reason', security: 'rider', parameters: [idParam('Return case', RETURN_ID)],
      description: 'The goods stay with the customer and the shop plans the pickup again. Request and attempt keys as for every rider action.',
      body: jsonBody('POST /rider/pickups/{id}/missed', appMissedBody, {
        valid: { summary: 'Nobody home', value: { requestId: REQUEST_ID, attemptKey: ATTEMPT_KEY, reason: 'Nobody home, phone off' } },
      }),
      data: ref('RiderPickupResult'), example: { result: 'APPLIED', appliedAt: NOW, pickup: { id: RETURN_ID, reference: 'RT-1234RT', goodsStage: 'WAITING', refundPaid: false }, attemptKey: ATTEMPT_KEY, cashInHandPaise: 0 },
      errors: [400, 401, 403, [404, 'RETURN_NOT_FOUND', 'This pickup is not on your list.'], [409, 'TASK_CHANGED', 'This pickup has changed since you last loaded it. Refresh to see where it stands.'], 409],
    }),
  },
};

// ---------------------------------------------------------------- document

export const API_VERSION_PREFIX = '/api/v1';

const TAGS: [string, string][] = [
  ['System', 'Liveness and database check.'],
  ['Catalog', 'Public, read-only storefront data: categories, products, delivery areas. No sign-in needed.'],
  ['Auth', 'Customer sign-in: email code, Google, registration. Returns a bearer token.'],
  ['Account', 'The signed-in customer: profile, saved addresses, order history and return requests.'],
  ['Orders', 'Place a Cash on Delivery order and track it.'],
  ['Admin: Auth', 'Admin panel sign-in (cookie session).'],
  ['Admin: Dashboard', 'Today\'s numbers for the shop owner.'],
  ['Admin: Orders', 'The fulfilment workflow: confirm, pack, deliver, collect cash.'],
  ['Admin: Products', 'Product catalogue and audited stock adjustments.'],
  ['Admin: Categories', 'Dynamic category management.'],
  ['Admin: Delivery Areas', 'Areas, delivery charges and minimum orders.'],
  ['Admin: Payments', 'Money received for orders (prepaid, part-paid, cash on delivery), advance refunds and reversals.'],
  ['Admin: Returns', 'Return and refund cases: approval, pickups, inspection, restocking and payouts.'],
  ['Admin: Riders', 'Rider assignment, each rider\'s cash, handovers, corrections and history.'],
  ['Admin: Cash', 'Daily cash reconciliation and its Excel export.'],
  ['Rider app', 'For the rider app: a rider\'s own work, with a bearer token. The panel\'s My day calls the same operations under /admin/rider with the admin cookie.'],
];

/** /health lives at the server root, so its path item overrides the /api/v1 server. */
function buildPaths(): Record<string, Json> {
  const result: Record<string, Json> = {};
  for (const [path, methods] of Object.entries(paths)) {
    result[path] = path === '/health' ? { servers: [{ url: '/' }], ...methods } : methods;
  }
  return result;
}

export function buildOpenApiDocument(): Json {
  return {
    openapi: '3.1.0',
    info: {
      title: 'DoorKart API',
      version: '1.0.0',
      description: [
        'REST API for the DoorKart customer app and admin panel.',
        '',
        '**Conventions**',
        '- Success: `{ "success": true, "data": ... }`. Error: `{ "success": false, "error": { "code", "message", "details?" } }`. Switch on `code`, not `message`.',
        '- **Money is integer paise** (₹105.00 = `10500`). Never floats.',
        '- The server is the source of truth for prices, delivery charge, totals and stock. Values sent by the client for those are rejected.',
        '- Request bodies are strict: unknown fields return `400 VALIDATION_ERROR`.',
        '- Unexpected errors answer `500 INTERNAL_ERROR` with `details.reference`, a short code that is also on the server\'s log line. Logs never hold the raw error: messages are masked so they carry no customer data or credentials.',
        '- The public catalogue (categories, brands, products, reviews, shop, delivery areas) is limited per address (default 300 requests a minute, `429 TOO_MANY_REQUESTS` beyond it). Page numbers go up to 10,000.',
        '- Order status and payment status are independent. Orders are cash on delivery; the shop can also record advance and part payments (Cash, UPI, bank transfer, card), with no payment gateway.',
        '',
        '**Authentication**',
        '- Customers: `Authorization: Bearer <token>` from the sign-in endpoints.',
        '- Admin: HttpOnly session cookie from `POST /admin/auth/login`.',
        '- Riders (app): `Authorization: Bearer <token>` from `POST /rider/auth/login`.',
        '- Guests can read the catalogue. Placing an order requires a customer account.',
        '',
        'Not yet documented here: reviews, notifications/devices, staff, settings, customers and uploads endpoints.',
      ].join('\n'),
    },
    servers: [{ url: API_VERSION_PREFIX, description: 'Same origin as this page' }],
    tags: TAGS.map(([name, description]) => ({ name, description })),
    paths: buildPaths(),
    components: {
      schemas,
      responses,
      securitySchemes: {
        accountBearer: { type: 'http', scheme: 'bearer', description: 'Customer session token from `/auth/*` sign-in.' },
        adminCookie: { type: 'apiKey', in: 'cookie', name: 'bn_admin_session', description: 'Set by `POST /admin/auth/login`. Swagger UI cannot send cookies it did not receive, so log in through the `login` operation first.' },
        trackingToken: { type: 'apiKey', in: 'header', name: TRACKING_TOKEN_HEADER, description: 'Order tracking token, returned once when the order is placed.' },
        riderBearer: { type: 'http', scheme: 'bearer', description: 'Rider session token from `POST /rider/auth/login` (rider accounts only).' },
      },
    },
  };
}
