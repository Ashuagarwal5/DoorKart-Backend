import { resolveOrderOffers, physicalLines, type OfferTerms } from '../catalog/product-offers.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { AppError, conflict, notFound, unauthenticated, unprocessable } from '../../lib/errors.js';
import { cancelledBy } from '../../lib/order-cancel.js';
import { calculateDeliveryBreakdown, calculateOrderTotals } from '../../lib/pricing.js';
import { openBoxEnabled, readSettings, returnPolicy } from '../settings/settings.service.js';
import type { GeoPoint } from '../../lib/geo.js';
import { checkCoupon, takeCoupon, type CouponProblem } from '../coupons/coupons.service.js';
import { pinOf, resolveDeliveryArea, shopLocation } from '../delivery/serviceability.js';
import { pageArgs, pageResult, type PageParams } from '../../lib/pagination.js';
import { prisma, type TransactionClient } from '../../lib/prisma.js';
import { emitOrderStatusEvent } from '../notifications/emitters.js';
import { createRequestFingerprint } from './fingerprint.js';
import { addStatusHistory, claimStatusChange, releaseReservations } from './order-lifecycle.js';
import { generateTrackingToken, hashTrackingToken, issueOrderNumber, matchesTrackingToken } from './order-number.js';
import type { CreateOrderInput, QuoteInput } from './orders.schemas.js';

/**
 * Unconfirmed orders one account may hold at once. Each reserves stock without any payment,
 * so without a limit one person could take the whole shop off sale.
 */
export const MAX_OPEN_ORDERS_PER_ACCOUNT = 5;

const orderInclude = {
  items: { include: { components: true }, orderBy: { productName: 'asc' } },
  statusHistory: { orderBy: { createdAt: 'asc' } },
} satisfies Prisma.OrderInclude;

type OrderWithRelations = Prisma.OrderGetPayload<{ include: typeof orderInclude }>;

/** The customer-facing shape of an order. Internal ids and the tracking token stay out. */
function toPublicOrder(order: OrderWithRelations) {
  return {
    orderNumber: order.orderNumber,
    orderStatus: order.orderStatus,
    paymentMethod: order.paymentMethod,
    paymentStatus: order.paymentStatus,
    customerName: order.customerName,
    customerPhone: order.customerPhone,
    deliveryAddress: {
      addressLine1: order.addressLine1,
      addressLine2: order.addressLine2,
      landmark: order.landmark,
      area: order.area,
      city: order.city,
      pincode: order.pincode,
      state: order.state,
      deliveryInstructions: order.deliveryInstructions,
    },
    deliveryAreaId: order.deliveryAreaId,
    // PENDING: the shop calls to confirm the address before the order can go ahead.
    locationCheck: order.locationCheck,
    items: order.items.map((item) => ({
      id: item.id,
      variantId: item.variantId,
      packLabel: item.packLabel,
      components: item.components,
      productId: item.productId,
      productName: item.productName,
      sku: item.sku,
      productImage: item.productImage,
      unitPricePaise: item.unitPricePaise,
      quantity: item.quantity,
      lineTotalPaise: item.lineTotalPaise,
      // The terms this line was bought with (null on lines from before they were kept).
      isReturnable: item.isReturnable,
      returnWindowDays: item.returnWindowDays,
      deliveryChargeMode: item.deliveryChargeMode,
    })),
    subtotalPaise: order.subtotalPaise,
    deliveryChargePaise: order.deliveryChargePaise,
    discountPaise: order.discountPaise,
    couponCode: order.couponCode,
    grandTotalPaise: order.grandTotalPaise,
    statusHistory: order.statusHistory.map((entry) => ({
      status: entry.status,
      note: entry.note,
      createdAt: entry.createdAt,
    })),
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
    cancelledAt: order.cancelledAt,
    // Who cancelled it, so the customer sees "Cancelled by you" or "Cancelled by the shop".
    cancelledBy: ((who) => (who === 'CUSTOMER' ? 'CUSTOMER' : who ? 'SHOP' : null))(cancelledBy(order.orderStatus, order.statusHistory)),
  };
}

export type PublicOrder = ReturnType<typeof toPublicOrder>;

/**
 * Returned only by order creation: the one moment the customer is given their token. The database keeps
 * only its hash (see hashTrackingToken), so the token exists in plain form only in this response.
 */
export type PlacedOrder = PublicOrder & { trackingToken: string };

function toPlacedOrder(order: OrderWithRelations, trackingToken: string): PlacedOrder {
  return { ...toPublicOrder(order), trackingToken };
}

/**
 * Reserves stock with a single atomic statement. The WHERE clause re-checks availability
 * at the moment of the write and the UPDATE takes a row lock, so of two orders racing
 * for the last unit exactly one matches a row; the other sees zero rows and is rejected.
 * A read-then-write in application code could not guarantee that. A product that takes
 * backorders is reserved even beyond its stock.
 *
 * Prisma's query builder cannot express "stock - reserved >= quantity", hence the raw SQL.
 */
async function tryReserveStock(
  tx: TransactionClient,
  productId: string,
  quantity: number
): Promise<boolean> {
  const updatedRows = await tx.$executeRaw`
    UPDATE "Product"
    SET "reservedQuantity" = "reservedQuantity" + ${quantity}::int, "updatedAt" = NOW()
    WHERE "id" = ${productId}
      AND "isActive" = true
      AND ("allowBackorder" OR "stockQuantity" - "reservedQuantity" >= ${quantity}::int)
  `;
  return updatedRows === 1;
}

/** Works out why a reservation matched no row, to give the customer a precise reason. */
async function reservationFailure(
  tx: TransactionClient,
  productId: string,
  requestedQuantity: number
): Promise<AppError> {
  const product = await tx.product.findUnique({
    where: { id: productId },
    select: { name: true, isActive: true, stockQuantity: true, reservedQuantity: true },
  });

  if (!product) {
    return notFound('PRODUCT_NOT_FOUND', 'A product in your cart does not exist.');
  }
  if (!product.isActive) {
    return conflict('PRODUCT_UNAVAILABLE', `${product.name} is no longer available.`, { productId });
  }

  const availableQuantity = product.stockQuantity - product.reservedQuantity;
  return conflict(
    'OUT_OF_STOCK',
    availableQuantity === 0
      ? `${product.name} is out of stock.`
      : `Only ${availableQuantity} of ${product.name} available.`,
    { productId, requestedQuantity, availableQuantity }
  );
}

/**
 * Everything that makes up placing an order, inside one database transaction. Any thrown
 * error rolls all of it back, including stock reservations and the order number, so a
 * partial order can never exist.
 */
/**
 * The delivery area of an order or quote, refused when it does not exist, is switched off, or does not serve the
 * pincode (when one is given). A missing configured pincode cannot establish serviceability.
 */
async function deliveryAreaFor(tx: TransactionClient, deliveryAreaId: string, pincode: string | undefined) {
  const area = await tx.deliveryArea.findUnique({ where: { id: deliveryAreaId } });
  if (!area) {
    throw notFound('DELIVERY_AREA_NOT_FOUND', 'This delivery area does not exist.');
  }
  if (!area.isActive) {
    throw conflict('DELIVERY_AREA_UNAVAILABLE', `We no longer deliver to ${area.name}.`);
  }
  if (pincode !== undefined && (area.pincode === null || area.pincode !== pincode)) {
    throw unprocessable(
      'DELIVERY_PINCODE_UNSUPPORTED',
      'Delivery is unavailable for this pincode in the selected area. Check your address or choose another delivery area.'
    );
  }
  return area;
}

/** What new orders use from the shop's settings: the default return window, the open-box switch and the shop's location. */
async function currentOrderContext(): Promise<{ terms: OfferTerms; shop: GeoPoint | null }> {
  const settings = await readSettings();
  return { terms: { defaultReturnDays: returnPolicy(settings).windowDays, openBoxEnabled: openBoxEnabled(settings) }, shop: shopLocation(settings) };
}

async function placeOrder(
  tx: TransactionClient,
  input: CreateOrderInput,
  requestFingerprint: string,
  now: Date,
  accountId: string,
  trackingToken: string,
  context: { terms: OfferTerms; shop: GeoPoint | null }
): Promise<OrderWithRelations> {
  // Serializes this account's orders, so parallel requests cannot all pass the count.
  await tx.$queryRaw`SELECT "id" FROM "Account" WHERE "id" = ${accountId} FOR UPDATE`;
  if ((await tx.order.count({ where: { accountId, orderStatus: 'PLACED' } })) >= MAX_OPEN_ORDERS_PER_ACCOUNT) {
    throw conflict(
      'TOO_MANY_OPEN_ORDERS',
      `You already have ${MAX_OPEN_ORDERS_PER_ACCOUNT} orders waiting for confirmation. Please wait for the shop to confirm one.`
    );
  }

  // The server finds the area from the address (and checks one picked by an older app), before reserving stock.
  const { area, locationCheck } = await resolveDeliveryArea(tx, { pincode: input.address.pincode, pin: pinOf(input.address), deliveryAreaId: input.deliveryAreaId }, context.shop);
  const offers = await resolveOrderOffers(tx, input.items, context.terms);
  const stockLines = physicalLines(offers);
  for (const item of stockLines) {
    if (!(await tryReserveStock(tx, item.productId, item.quantity))) throw await reservationFailure(tx, item.productId, item.quantity);
  }
  const orderItems = offers.map(({ components, ...item }) => ({ ...item, components: { create: components } }));

  let totals = calculateOrderTotals(orderItems, area);

  // The area's minimum is about the items, before any coupon.
  if (area.minimumOrderPaise !== null && totals.subtotalPaise < area.minimumOrderPaise) {
    throw unprocessable(
      'MINIMUM_ORDER_NOT_MET',
      `The minimum order for ${area.name} is not met.`,
      {
        minimumOrderPaise: area.minimumOrderPaise,
        subtotalPaise: totals.subtotalPaise,
        shortfallPaise: area.minimumOrderPaise - totals.subtotalPaise,
      }
    );
  }

  const coupon = input.couponCode === undefined
    ? null
    : await takeCoupon(tx, { code: input.couponCode, subtotalPaise: totals.subtotalPaise, accountId, mobile: input.customer.mobile, now });
  if (coupon) totals = calculateOrderTotals(orderItems, area, coupon.discountPaise);

  if (input.expectedTotalPaise !== undefined && input.expectedTotalPaise !== totals.grandTotalPaise) {
    throw conflict('PRICE_CHANGED', 'Prices or delivery charges changed. Check the new total and place the order again.', {
      expectedTotalPaise: input.expectedTotalPaise,
      grandTotalPaise: totals.grandTotalPaise,
    });
  }

  // Preserve the shop's contact/customer records independently of account ownership.
  const customer = await tx.customer.upsert({
    where: { mobile: input.customer.mobile },
    // A mobile number is not proof of identity, so an order never renames an existing customer.
    // The order itself keeps the name it was placed with.
    update: {},
    create: { fullName: input.customer.fullName, mobile: input.customer.mobile },
  });
  // The shop can block a customer. The reason is private, so the message stays neutral.
  if (customer.flag === 'BLOCKED') {
    throw new AppError(403, 'CUSTOMER_BLOCKED', 'We are not able to take this order. Please contact the shop.');
  }

  const order = await tx.order.create({
    data: {
      orderNumber: await issueOrderNumber(tx, now),
      clientRequestId: input.clientRequestId,
      requestFingerprint,
      trackingTokenHash: hashTrackingToken(trackingToken),
      customerId: customer.id,
      accountId,
      customerName: input.customer.fullName,
      customerPhone: input.customer.mobile,
      addressLine1: input.address.addressLine1,
      addressLine2: input.address.addressLine2,
      landmark: input.address.landmark,
      area: area.name,
      city: input.address.city,
      pincode: input.address.pincode,
      state: input.address.state ?? null,
      deliveryInstructions: input.address.deliveryInstructions ?? null,
      latitude: input.address.latitude ?? null,
      longitude: input.address.longitude ?? null,
      // PENDING: the area needs a pin and none was sent, so the shop confirms the address by phone first.
      locationCheck,
      // The phone read another pincode from the pin than the customer typed: staff double-check the address.
      pinPincodeMismatch: input.address.latitude !== undefined && input.address.pinPincode !== undefined && input.address.pinPincode !== input.address.pincode,
      deliveryAreaId: area.id,
      ...totals,
      couponId: coupon?.id ?? null,
      couponCode: coupon?.code ?? null,
      paymentMethod: input.paymentMethod,
      // COD is collected at the door, so a new order is never marked as paid.
      paymentStatus: 'PENDING',
      orderStatus: 'PLACED',
      items: { create: orderItems },
      statusHistory: { create: { status: 'PLACED' } },
    },
    include: orderInclude,
  });

  await tx.inventoryTransaction.createMany({
    data: stockLines.map((item) => ({
      productId: item.productId,
      orderId: order.id,
      type: 'RESERVE' as const,
      quantity: item.quantity,
    })),
  });

  // Queued in this transaction: it commits with the order or not at all, and is never sent from here.
  const placedHistory = order.statusHistory[0];
  if (placedHistory) await emitOrderStatusEvent(tx, order.id, 'PLACED', placedHistory.id);

  return order;
}

function findOrderByClientRequestId(clientRequestId: string) {
  return prisma.order.findUnique({ where: { clientRequestId }, include: orderInclude });
}

/**
 * A repeated clientRequestId is only a retry if it asks for the same purchase. Anything
 * else would let one id stand for two different orders, and would hand the first order's
 * tracking token to a request that does not know what the first order was.
 *
 * A missing fingerprint (an order created before fingerprints existed) can never be
 * confirmed, so it never matches.
 */
/**
 * Answers a retried request with the order it already created. The original token is stored only as a
 * hash, so it cannot be sent again: the retry is given a fresh token, which replaces the old one. Only
 * the same account sending the same purchase gets here, and it retries because the first answer never
 * reached it, so nobody else holds a token that stops working. (The app keeps no token for account
 * orders at all; it reads them through the account.)
 */
async function replayOf(existing: OrderWithRelations, fingerprint: string, accountId: string | null): Promise<PlacedOrder> {
  if (existing.requestFingerprint !== fingerprint || existing.accountId !== accountId) {
    throw conflict(
      'IDEMPOTENCY_CONFLICT',
      'This request id was already used for a different order. Start a new order to continue.'
    );
  }
  const trackingToken = generateTrackingToken();
  // Only the hash column changes: the order itself (and its updatedAt) is untouched by a retry.
  await prisma.$executeRaw`UPDATE "Order" SET "trackingTokenHash" = ${hashTrackingToken(trackingToken)} WHERE "id" = ${existing.id}`;
  return toPlacedOrder(existing, trackingToken);
}

/**
 * Creates an order, or returns the one already created for this `clientRequestId`.
 * `created` is false for such a replay, so a retried request (double tap, timeout, weak
 * connection) can never produce a second order. The replay must carry the same purchase
 * as the original; a different one is rejected with IDEMPOTENCY_CONFLICT.
 */
export async function createOrder(
  input: CreateOrderInput,
  accountId: string
): Promise<{ order: PlacedOrder; created: boolean }> {
  if (!accountId) throw unauthenticated();
  const fingerprint = createRequestFingerprint(input);

  const existing = await findOrderByClientRequestId(input.clientRequestId);
  if (existing) {
    return { order: await replayOf(existing, fingerprint, accountId), created: false };
  }

  try {
    const trackingToken = generateTrackingToken();
    const context = await currentOrderContext();
    const order = await prisma.$transaction((tx) => placeOrder(tx, input, fingerprint, new Date(), accountId, trackingToken, context));
    return { order: toPlacedOrder(order, trackingToken), created: true };
  } catch (error) {
    // Two copies of the same request can run at once. The loser fails, either on the
    // unique clientRequestId or because the winner just reserved the stock. If it carries
    // the same purchase it answers with the winner's order; if not, it is a conflict.
    const winner = await findOrderByClientRequestId(input.clientRequestId);
    if (winner) {
      return { order: await replayOf(winner, fingerprint, accountId), created: false };
    }
    throw error;
  }
}

/**
 * What the cart would cost if ordered now, worked out exactly as placing the order would: the same area and pincode
 * checks, prices, minimum quantities, stock and delivery charge, with nothing reserved or written. A rule the order
 * would break gives the same error placing it would; only the area's minimum order and a coupon that cannot be used
 * are reported instead (the price is then without the coupon), so the checkout can say what to do.
 * `accountId` is needed for a coupon only.
 */
export async function quoteOrder(input: QuoteInput, accountId: string | null = null) {
  const context = await currentOrderContext();
  const terms = { ...context.terms, lock: false };
  return prisma.$transaction(async (tx) => {
    // With a pincode the area is found as for an order; an older app may price by its picked area alone.
    const served = input.pincode !== undefined
      ? await resolveDeliveryArea(tx, { pincode: input.pincode, pin: pinOf(input), deliveryAreaId: input.deliveryAreaId }, context.shop)
      : { area: await deliveryAreaFor(tx, input.deliveryAreaId as string, undefined), locationCheck: 'NOT_NEEDED' as const };
    const area = served.area;
    const offers = await resolveOrderOffers(tx, input.items, terms);
    for (const line of physicalLines(offers)) {
      const stock = await tx.product.findUnique({ where: { id: line.productId }, select: { isActive: true, allowBackorder: true, stockQuantity: true, reservedQuantity: true } });
      if (!stock || !stock.isActive || (!stock.allowBackorder && stock.stockQuantity - stock.reservedQuantity < line.quantity)) {
        throw await reservationFailure(tx, line.productId, line.quantity);
      }
    }
    let totals = calculateOrderTotals(offers, area);
    let coupon: { code: string; applied: boolean; discountPaise: number; problem: CouponProblem | null } | null = null;
    if (input.couponCode !== undefined) {
      if (!accountId) throw unauthenticated();
      const result = await checkCoupon(tx, { code: input.couponCode, subtotalPaise: totals.subtotalPaise, accountId, now: new Date(), lock: false });
      if ('reason' in result) {
        coupon = { code: input.couponCode, applied: false, discountPaise: 0, problem: result };
      } else {
        coupon = { code: result.code, applied: true, discountPaise: result.discountPaise, problem: null };
        totals = calculateOrderTotals(offers, area, result.discountPaise);
      }
    }
    const delivery = calculateDeliveryBreakdown(totals.subtotalPaise, area, offers);
    const shortfall = area.minimumOrderPaise !== null ? Math.max(area.minimumOrderPaise - totals.subtotalPaise, 0) : 0;
    return {
      items: offers.map((offer) => ({
        productId: offer.productId,
        variantId: offer.variantId,
        productName: offer.productName,
        quantity: offer.quantity,
        unitPricePaise: offer.unitPricePaise,
        lineTotalPaise: offer.lineTotalPaise,
        deliveryChargeMode: offer.deliveryChargeMode,
        deliveryChargePaise: offer.deliveryChargePaise,
      })),
      ...totals,
      delivery: {
        ...delivery,
        // Items whose own charge stays even when the area's free-delivery threshold is reached.
        customItems: offers
          .filter((offer) => offer.deliveryChargeMode === 'CUSTOM')
          .map((offer) => ({ productId: offer.productId, productName: offer.productName, chargePaise: offer.deliveryChargePaise })),
      },
      coupon,
      minimumOrderPaise: area.minimumOrderPaise,
      minimumOrderShortfallPaise: shortfall,
      deliveryArea: { id: area.id, name: area.name },
      // True when the area needs a map pin and none was sent: the order would wait for a phone check.
      locationCheckNeeded: served.locationCheck === 'PENDING',
    };
  });
}

export type OrderQuote = Awaited<ReturnType<typeof quoteOrder>>;

/** Loads an order only for a caller holding its tracking token. */
async function findAuthorizedOrder(
  orderNumber: string,
  trackingToken: string
): Promise<OrderWithRelations> {
  const order = await prisma.order.findUnique({ where: { orderNumber }, include: orderInclude });
  if (!order) {
    throw notFound('ORDER_NOT_FOUND', 'This order does not exist.');
  }
  if (!matchesTrackingToken(trackingToken, order.trackingTokenHash)) {
    throw new AppError(403, 'INVALID_TRACKING_TOKEN', 'The tracking token is not valid for this order.');
  }
  return order;
}

export async function getOrder(orderNumber: string, trackingToken: string): Promise<PublicOrder> {
  return toPublicOrder(await findAuthorizedOrder(orderNumber, trackingToken));
}

/**
 * Customer cancellation: PLACED -> CANCELLED only. The order row and its totals are kept;
 * the reserved stock is released and both movements are recorded.
 */
export async function cancelOrder(orderNumber: string, trackingToken: string): Promise<PublicOrder> {
  const order = await findAuthorizedOrder(orderNumber, trackingToken);
  return cancelAuthorizedOrder(order);
}

/** Both authorization paths use the same transactional cancellation and stock guards. */
async function cancelAuthorizedOrder(order: OrderWithRelations): Promise<PublicOrder> {

  const cancelled = await prisma.$transaction(async (tx) => {
    // The status check is part of the UPDATE itself, so two simultaneous cancellations
    // (or a cancel racing a confirm) cannot both succeed and release the stock twice.
    await claimStatusChange(tx, {
      orderId: order.id,
      allowedFrom: ['PLACED'],
      to: 'CANCELLED',
      extras: { cancelledAt: new Date() },
      requirePaymentPending: true,
      reject: (current) =>
        current?.orderStatus === 'PLACED' && current.amountPaidPaise > 0
          ? conflict('ORDER_CANNOT_BE_CANCELLED', 'A payment was already made for this order. Please contact the shop to cancel it.', {
              orderStatus: current.orderStatus,
            })
          : conflict('ORDER_CANNOT_BE_CANCELLED', 'This order can no longer be cancelled.', {
              orderStatus: current?.orderStatus,
            }),
    });

    await releaseReservations(tx, order.id, order.items);
    const history = await addStatusHistory(tx, order.id, 'CANCELLED', 'Cancelled by customer');
    await emitOrderStatusEvent(tx, order.id, 'CANCELLED', history.id);

    return tx.order.findUniqueOrThrow({ where: { id: order.id }, include: orderInclude });
  });
  return toPublicOrder(cancelled);
}

export async function listAccountOrders(accountId: string, page: PageParams) {
  const where = { accountId };
  const [total, orders] = await Promise.all([
    prisma.order.count({ where }),
    prisma.order.findMany({ where, include: orderInclude, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], ...pageArgs(page) }),
  ]);
  return pageResult(orders.map(toPublicOrder), total, page);
}

async function findAccountOrder(accountId: string, orderNumber: string) {
  const order = await prisma.order.findFirst({ where: { accountId, orderNumber }, include: orderInclude });
  if (!order) throw notFound('ORDER_NOT_FOUND', 'This order could not be found.');
  return order;
}

export async function getAccountOrder(accountId: string, orderNumber: string): Promise<PublicOrder> {
  return toPublicOrder(await findAccountOrder(accountId, orderNumber));
}

export async function cancelAccountOrder(accountId: string, orderNumber: string): Promise<PublicOrder> {
  return cancelAuthorizedOrder(await findAccountOrder(accountId, orderNumber));
}
