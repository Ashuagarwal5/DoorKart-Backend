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

import { listProductsQuerySchema } from '../modules/catalog/catalog.schemas.js';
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
  reopenDeliveryBodySchema,
} from '../modules/admin/orders/admin-orders.schemas.js';
import {
  createProductBodySchema,
  inventoryAdjustmentBodySchema,
  listProductsQuerySchema as adminListProductsQuerySchema,
  updateProductBodySchema,
} from '../modules/admin/products/admin-products.schemas.js';
import { createOrderBodySchema, TRACKING_TOKEN_HEADER } from '../modules/orders/orders.schemas.js';
import { paginationQuery } from '../lib/pagination.js';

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
  security?: 'account' | 'admin' | 'tracking' | 'none';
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

// ---------------------------------------------------------------- example data

const ORDER_NUMBER = 'DK-20261104-0001';
const TRACKING_TOKEN = 'k3Jx9vQ2mW7nB5tR8yD1fH4pL6sZ0aCe';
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
  inStock: true,
  isBackorder: false,
  variants: [],
  comboComponents: [],
  category: { id: CATEGORY_ID, name: 'Stationery', slug: 'stationery', parent: null },
  images: [{ url: '/uploads/7f3c1a9e-2b4d-4e6f-8a1c-5d9e0b3f7a21.jpg', altText: 'Notebook cover', mediaType: 'IMAGE' }],
};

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
      id: str(), name: str(), pincode: nullableStr({ description: '6-digit pincode this area serves.' }),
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
      inStock: { type: 'boolean' },
      isBackorder: { type: 'boolean' },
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
      discountPaise: money('Discount'), grandTotalPaise: money('Grand total'),
      statusHistory: { type: 'array', items: { type: 'object', properties: { status: { type: 'string', enum: ORDER_STATUSES }, note: nullableStr(), createdAt: dateTime } } },
      createdAt: dateTime, updatedAt: dateTime, cancelledAt: { ...dateTime, type: ['string', 'null'] },
    },
  },
  PlacedOrder: {
    allOf: [ref('Order'), { type: 'object', required: ['trackingToken'], properties: { trackingToken: str({ description: `Shown once. Send it in the ${TRACKING_TOKEN_HEADER} header to read or cancel this order without signing in.` }) } }],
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
        lowStockThreshold: { type: 'integer' }, isLowStock: { type: 'boolean' }, isActive: { type: 'boolean' }, allowBackorder: { type: 'boolean' },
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
    }),
  },
  '/brands': {
    get: operation({
      tag: 'Catalog', summary: 'List brands', security: 'none',
      description: 'Distinct brand names of products customers can see, for a brand filter.',
      data: { type: 'array', items: { type: 'string' } }, example: ['Camlin', 'Classmate'],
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
      errors: [400],
    }),
  },
  '/products/{identifier}': {
    get: operation({
      tag: 'Catalog', summary: 'Get one product', security: 'none',
      parameters: [pathParam('identifier', 'Product slug (preferred) or id', 'classmate-notebook-a4-180-pages')],
      data: ref('Product'), example: exampleProduct,
      errors: [400, [404, 'PRODUCT_NOT_FOUND', 'This product does not exist or is no longer available.']],
    }),
  },
  '/shop': {
    get: operation({
      tag: 'Catalog', summary: 'Shop contact details', security: 'none',
      description: 'The shop\'s public contact details, edited in the admin panel under Settings.',
      data: { type: 'object', additionalProperties: true },
      example: { name: 'DoorKart', phone: '+919876543210', email: 'support@doorkart.in', address: '12, Gandhi Nagar, Pune' },
    }),
  },
  '/delivery-areas': {
    get: operation({
      tag: 'Catalog', summary: 'List active delivery areas', security: 'none',
      description: 'Used at checkout to pick an area. The server recomputes the delivery charge from its own data when the order is placed.',
      data: { type: 'array', items: ref('DeliveryArea') }, example: [exampleDeliveryArea],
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
      description: 'Sends a 6-digit code to the email. Finish with `POST /auth/register/verify`.',
      body: jsonBody('POST /auth/register', registrationBodySchema, {
        valid: { summary: 'New customer', value: { email: 'asha@example.com', fullName: 'Asha Sharma', mobile: '+91 98765 43210', termsAccepted: true } },
      }),
      data: { type: 'object', additionalProperties: true },
      example: { verificationRequired: true, loginRequired: false, expiresInSeconds: 600, resendInSeconds: 60 },
      errors: [400, [409, 'ACCOUNT_EXISTS', 'An account with this email already exists. Please sign in.'], 429],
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
  '/account/orders/{orderNumber}/cancel': {
    post: operation({
      tag: 'Account', summary: 'Cancel my order', security: 'account', parameters: [orderNumberParam],
      description: 'Only possible before the order is out for delivery. Reserved stock is released.',
      data: ref('Order'), example: { ...examplePublicOrder, orderStatus: 'CANCELLED', cancelledAt: NOW },
      errors: [400, 401, 404, [409, 'ORDER_CANNOT_BE_CANCELLED', 'This order can no longer be cancelled.']],
    }),
  },

  // ------------------------------------------------------------ Orders
  '/orders': {
    post: operation({
      tag: 'Orders', summary: 'Place a Cash on Delivery order', security: 'account', status: 201, okDescription: 'Order created. Contains the one-time `trackingToken`.',
      description: [
        'The server prices the order itself from the database: **never send prices, discounts, delivery charge or totals** (unknown fields are rejected with `VALIDATION_ERROR`).',
        'Stock is reserved when the order is placed and released if it is cancelled.',
        '',
        '`clientRequestId` makes the call safe to retry: sending the same id and the same body again returns **200** with the original order and an `Idempotent-Replayed: true` header instead of creating a second order. The same id with a different body is `IDEMPOTENCY_CONFLICT`.',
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
      description: 'For a customer who has the token from order creation. Signed-in customers can use `GET /account/orders/{orderNumber}` instead.',
      parameters: [orderNumberParam, trackingHeader],
      data: ref('Order'), example: examplePublicOrder,
      errors: [400, [401, 'INVALID_TRACKING_TOKEN', `Send the order's tracking token in the ${TRACKING_TOKEN_HEADER} header.`], 404],
    }),
  },
  '/orders/{orderNumber}/cancel': {
    post: operation({
      tag: 'Orders', summary: 'Cancel an order with its tracking token', security: 'tracking',
      parameters: [orderNumberParam, trackingHeader],
      data: ref('Order'), example: { ...examplePublicOrder, orderStatus: 'CANCELLED', cancelledAt: NOW },
      errors: [400, [401, 'INVALID_TRACKING_TOKEN', `Send the order's tracking token in the ${TRACKING_TOKEN_HEADER} header.`], 404, [409, 'ORDER_CANNOT_BE_CANCELLED', 'This order can no longer be cancelled.']],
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
      description: '`allowedNextStatuses` and `canCollectPayment` tell the panel exactly which buttons to offer.',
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
      body: jsonBody('POST /admin/orders/{id}/undo-collection', reopenDeliveryBodySchema, {
        valid: { summary: 'Reason is required', value: { reason: 'Marked collected by mistake; no cash received yet' } },
      }),
      data: ref('AdminOrder'), example: { ...exampleAdminOrderDetail, paymentStatus: 'PENDING' }, errors: [400, 401, 403, 404, 409],
    }),
  },

  '/admin/orders/{id}/reopen-delivery': {
    post: operation({
      tag: 'Admin: Orders', summary: 'Undo a mistaken "delivered" (super admin)', security: 'admin', parameters: [idParam('Order', ORDER_ID)],
      body: jsonBody('POST /admin/orders/{id}/reopen-delivery', reopenDeliveryBodySchema, {
        valid: { summary: 'Reason is required', value: { reason: 'Marked delivered by mistake; customer has not received it' } },
      }),
      data: ref('AdminOrder'), example: { ...exampleAdminOrderDetail, orderStatus: 'OUT_FOR_DELIVERY' }, errors: [400, 401, 403, 404, 409],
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

  // ------------------------------------------------------------ Admin: delivery areas
  '/admin/delivery-areas': {
    get: operation({ tag: 'Admin: Delivery Areas', summary: 'List delivery areas (inactive included)', security: 'admin', data: { type: 'array', items: ref('AdminDeliveryArea') }, example: [exampleAdminArea], errors: [401] }),
    post: operation({
      tag: 'Admin: Delivery Areas', summary: 'Create a delivery area', security: 'admin', status: 201, okDescription: 'Created',
      description: 'All amounts are integer paise. `null` for the minimum order or free-delivery threshold means "none".',
      body: jsonBody('POST /admin/delivery-areas', createDeliveryAreaBodySchema, {
        valid: { summary: '₹20 charge, ₹100 minimum, free above ₹500', value: { name: 'Gandhi Nagar', pincode: '411001', deliveryChargePaise: 2000, minimumOrderPaise: 10000, freeDeliveryThresholdPaise: 50000 } },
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
      }),
      data: ref('AdminDeliveryArea'), example: exampleAdminArea, errors: [400, 401, 404, 409],
    }),
  },
};

// ---------------------------------------------------------------- document

export const API_VERSION_PREFIX = '/api/v1';

const TAGS: [string, string][] = [
  ['System', 'Liveness and database check.'],
  ['Catalog', 'Public, read-only storefront data: categories, products, delivery areas. No sign-in needed.'],
  ['Auth', 'Customer sign-in: email code, Google, registration. Returns a bearer token.'],
  ['Account', 'The signed-in customer: profile, saved addresses and order history.'],
  ['Orders', 'Place a Cash on Delivery order and track it.'],
  ['Admin: Auth', 'Admin panel sign-in (cookie session).'],
  ['Admin: Dashboard', 'Today\'s numbers for the shop owner.'],
  ['Admin: Orders', 'The fulfilment workflow: confirm, pack, deliver, collect cash.'],
  ['Admin: Products', 'Product catalogue and audited stock adjustments.'],
  ['Admin: Categories', 'Dynamic category management.'],
  ['Admin: Delivery Areas', 'Areas, delivery charges and minimum orders.'],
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
        '- Order status and payment status are independent. Payment is Cash on Delivery only for now.',
        '',
        '**Authentication**',
        '- Customers: `Authorization: Bearer <token>` from the sign-in endpoints.',
        '- Admin: HttpOnly session cookie from `POST /admin/auth/login`.',
        '- Guests can read the catalogue. Placing an order requires a customer account.',
        '',
        'Not yet documented here: reviews, notifications/devices, returns, staff, settings, customers and uploads endpoints.',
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
      },
    },
  };
}
