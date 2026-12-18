import type { NotificationContext } from './context.js';
import {
  formatInr,
  formatIstDate,
  formatIstTime,
  orderStatusLabel,
  paymentMethodLabel,
  paymentStatusLabel,
  returnKindLabel,
  returnStatusLabel,
} from './format.js';

/**
 * Every placeholder an administrator may use. A variable is a pure function of the stored
 * event snapshot (plus shop details): no database access, no expressions, no code from
 * templates. Adding a variable means adding one entry here and naming its group in events.ts.
 */

export type VariableGroup = 'customer' | 'order' | 'delivery' | 'product' | 'return' | 'review' | 'store';

export type StoreInfo = {
  name: string;
  supportEmail: string | null;
  supportPhone: string | null;
  /** From Settings → Shop details. Optional so older callers and tests keep working. */
  address?: string | null;
  hours?: string | null;
  whatsapp?: string | null;
};

export type VariableDefinition = {
  key: string;
  label: string;
  description: string;
  group: VariableGroup;
  type: 'text' | 'number' | 'currency' | 'date';
  /** Personal data that would show on a lock screen: the inbox gets the value, a push gets the fallback. */
  sensitive?: boolean;
  /** Used when the value is unavailable (and in a push for a sensitive variable). */
  fallback: string;
  sample: string;
  resolve: (context: NotificationContext, store: StoreInfo) => string | null;
};

const firstWord = (value: string | null | undefined) => value?.trim().split(/\s+/)[0] || null;
const only = <T,>(items: T[] | undefined): T | null => (items?.length === 1 ? (items[0] as T) : null);
const totalUnits = (context: NotificationContext) =>
  (context.items ?? []).reduce((sum, item) => sum + item.quantity, 0);

function productSummary(context: NotificationContext): string | null {
  const items = context.items ?? [];
  if (items.length === 0) return null;
  const first = items[0]!.name;
  return items.length === 1 ? first : `${first} and ${items.length - 1} more`;
}

// An automatic cancellation is the shop's own rule; the order's history note says why.
const CANCELLED_BY_TEXT = { CUSTOMER: 'you', REJECTED: 'the shop', SHOP: 'the shop', EXPIRED: 'the shop' } as const;

/** "Pencil Box × 2, Gel Pen Set × 1": every line, flattened and later shortened to fit. */
function itemList(context: NotificationContext): string | null {
  const items = context.items ?? [];
  return items.length === 0 ? null : items.map((item) => `${item.name} × ${item.quantity}`).join(', ');
}

function refundStatus(context: NotificationContext): string | null {
  const value = context.return;
  if (!value) return null;
  const amount = value.refundAmountPaise ?? 0;
  if (value.status === 'REJECTED') return 'Rejected';
  if (amount === 0) return 'No refund due';
  // A receipt means the cash went back, even while the case waits for its goods to be inspected.
  if (value.status === 'COMPLETED' || value.reference) return 'Refunded';
  if (value.status === 'APPROVED') return 'Approved';
  return 'Requested';
}

export const VARIABLES: VariableDefinition[] = [
  {
    key: 'username', label: 'Customer first name', description: 'First word of the account name.',
    group: 'customer', type: 'text', fallback: 'Customer', sample: 'Rahul',
    resolve: (c) => firstWord(c.customer?.name),
  },
  {
    key: 'customer_name', label: 'Customer full name', description: 'Account name.',
    group: 'customer', type: 'text', fallback: 'Customer', sample: 'Rahul Sharma',
    resolve: (c) => c.customer?.name || null,
  },
  {
    key: 'customer_email', label: 'Customer email', description: 'Shown in the inbox only; push shows a generic phrase.',
    group: 'customer', type: 'text', sensitive: true, fallback: 'your registered email', sample: 'rahul@example.com',
    resolve: (c) => c.customer?.email || null,
  },
  {
    key: 'customer_mobile', label: 'Customer mobile', description: 'Shown in the inbox only; push shows a generic phrase.',
    group: 'customer', type: 'text', sensitive: true, fallback: 'your mobile number', sample: '9876543210',
    resolve: (c) => c.customer?.mobile || null,
  },
  {
    key: 'order_number', label: 'Order number', description: 'For example DK-20261015-0001.',
    group: 'order', type: 'text', fallback: 'your order', sample: 'DK-20261015-0001',
    resolve: (c) => c.order?.number ?? null,
  },
  {
    key: 'order_status', label: 'Order status', description: 'Placed, Confirmed, Packed, Out for delivery, Delivered…',
    group: 'order', type: 'text', fallback: '', sample: 'Delivered',
    resolve: (c) => (c.order ? orderStatusLabel(c.order.status) : null),
  },
  {
    key: 'order_total', label: 'Order total', description: 'Grand total in rupees.',
    group: 'order', type: 'currency', fallback: '', sample: '₹749.00',
    resolve: (c) => (c.order ? formatInr(c.order.totalPaise) : null),
  },
  {
    key: 'subtotal', label: 'Items subtotal', description: 'Items total before delivery charge.',
    group: 'order', type: 'currency', fallback: '', sample: '₹699.00',
    resolve: (c) => (c.order ? formatInr(c.order.subtotalPaise) : null),
  },
  {
    key: 'delivery_charge', label: 'Delivery charge', description: 'Delivery charge in rupees (₹0.00 when free).',
    group: 'order', type: 'currency', fallback: '', sample: '₹50.00',
    resolve: (c) => (c.order ? formatInr(c.order.deliveryChargePaise) : null),
  },
  {
    key: 'discount', label: 'Discount', description: 'Discount on the order in rupees (₹0.00 when none).',
    group: 'order', type: 'currency', fallback: '', sample: '₹0.00',
    resolve: (c) => (c.order && c.order.discountPaise !== undefined ? formatInr(c.order.discountPaise) : null),
  },
  {
    key: 'payment_method', label: 'Payment method', description: 'Cash on Delivery.',
    group: 'order', type: 'text', fallback: '', sample: 'Cash on Delivery',
    resolve: (c) => (c.order ? paymentMethodLabel(c.order.paymentMethod) : null),
  },
  {
    key: 'payment_status', label: 'Payment status', description: 'Pending, Collected or Refunded.',
    group: 'order', type: 'text', fallback: '', sample: 'Collected',
    resolve: (c) => (c.order ? paymentStatusLabel(c.order.paymentStatus) : null),
  },
  {
    key: 'order_date', label: 'Order date', description: 'IST calendar date the order was placed.',
    group: 'order', type: 'date', fallback: '', sample: '15 Oct 2026',
    resolve: (c) => (c.order ? formatIstDate(c.order.createdAt) : null),
  },
  {
    key: 'order_time', label: 'Order time', description: 'IST time the order was placed, like 2:35 pm.',
    group: 'order', type: 'text', fallback: '', sample: '12:00 pm',
    resolve: (c) => (c.order ? formatIstTime(c.order.createdAt) : null),
  },
  {
    key: 'delivery_date', label: 'Delivery date', description: 'IST calendar date of delivery, once delivered.',
    group: 'order', type: 'date', fallback: 'soon', sample: '16 Oct 2026',
    resolve: (c) => (c.order?.deliveredAt ? formatIstDate(c.order.deliveredAt) : null),
  },
  {
    key: 'cancelled_date', label: 'Cancelled date', description: 'IST calendar date the order was cancelled, once cancelled.',
    group: 'order', type: 'date', fallback: '', sample: '15 Oct 2026',
    resolve: (c) => (c.order?.cancelledAt ? formatIstDate(c.order.cancelledAt) : null),
  },
  {
    key: 'payment_date', label: 'Payment date', description: 'IST calendar date the cash was collected, once collected.',
    group: 'order', type: 'date', fallback: '', sample: '16 Oct 2026',
    resolve: (c) => (c.order?.paymentCollectedAt ? formatIstDate(c.order.paymentCollectedAt) : null),
  },
  {
    key: 'delivery_address', label: 'Delivery address', description: 'Shown in the inbox only; push shows a generic phrase.',
    group: 'delivery', type: 'text', sensitive: true, fallback: 'your delivery address', sample: '12 Park Road, Sector 4',
    resolve: (c) => c.order?.address || null,
  },
  {
    key: 'delivery_area', label: 'Delivery area', description: 'The delivery area chosen at checkout.',
    group: 'delivery', type: 'text', fallback: 'your area', sample: 'Sector 4',
    resolve: (c) => c.order?.area || null,
  },
  {
    key: 'address_line', label: 'Address line', description: 'House and street lines of the delivery address. Inbox only.',
    group: 'delivery', type: 'text', sensitive: true, fallback: 'your address', sample: '12 Park Road',
    resolve: (c) => c.order?.addressLine || null,
  },
  {
    key: 'landmark', label: 'Landmark', description: 'The landmark given with the address, when there is one. Inbox only.',
    group: 'delivery', type: 'text', sensitive: true, fallback: '', sample: 'Near City Hospital',
    resolve: (c) => c.order?.landmark || null,
  },
  {
    key: 'city', label: 'City', description: 'City of the delivery address.',
    group: 'delivery', type: 'text', fallback: '', sample: 'New Delhi',
    resolve: (c) => c.order?.city || null,
  },
  {
    key: 'pincode', label: 'Pincode', description: 'Pincode of the delivery address.',
    group: 'delivery', type: 'text', fallback: '', sample: '110001',
    resolve: (c) => c.order?.pincode || null,
  },
  {
    key: 'delivery_name', label: 'Delivery name', description: 'The name given for delivery on the order (can differ from the account name).',
    group: 'delivery', type: 'text', fallback: 'you', sample: 'Rahul Sharma',
    resolve: (c) => c.order?.recipientName || null,
  },
  {
    key: 'delivery_mobile', label: 'Delivery mobile', description: 'The mobile number given for delivery on the order. Inbox only.',
    group: 'delivery', type: 'text', sensitive: true, fallback: 'your number', sample: '9876543210',
    resolve: (c) => c.order?.recipientPhone || null,
  },
  {
    key: 'status_note', label: 'Status note',
    description: 'The note added with this status change, such as a cancellation or failed-delivery reason. Customers already see it in their order history. Inbox only.',
    group: 'order', type: 'text', sensitive: true, fallback: 'see the app for details', sample: 'Customer was not at home',
    resolve: (c) => c.order?.statusNote || null,
  },
  {
    key: 'cancelled_by', label: 'Cancelled by', description: 'For a cancellation: "you" when the customer cancelled, otherwise "the shop". Empty for other events.',
    group: 'order', type: 'text', fallback: '', sample: 'the shop',
    resolve: (c) => (c.order?.cancelledBy ? CANCELLED_BY_TEXT[c.order.cancelledBy] : null),
  },
  {
    key: 'product_summary', label: 'Product summary', description: 'One product name, or "Name and 2 more".',
    group: 'product', type: 'text', fallback: 'your items', sample: 'Pencil Box and 2 more',
    resolve: (c) => productSummary(c),
  },
  {
    key: 'item_list', label: 'Item list', description: 'Every product with its quantity, like "Pencil Box × 2, Gel Pen Set × 1"; shortened when long.',
    group: 'product', type: 'text', fallback: 'your items', sample: 'Gel Pen Set × 1, Pencil Box × 2',
    resolve: (c) => itemList(c),
  },
  {
    key: 'item_count', label: 'Number of products', description: 'Distinct product lines.',
    group: 'product', type: 'number', fallback: '', sample: '3',
    resolve: (c) => ((c.items?.length ?? 0) > 0 ? String(c.items!.length) : null),
  },
  {
    key: 'total_units', label: 'Total units', description: 'Sum of quantities across all lines.',
    group: 'product', type: 'number', fallback: '', sample: '5',
    resolve: (c) => (totalUnits(c) > 0 ? String(totalUnits(c)) : null),
  },
  {
    key: 'product_name', label: 'Product name', description: 'The product; for several lines, the product summary.',
    group: 'product', type: 'text', fallback: 'your items', sample: 'Pencil Box',
    resolve: (c) => productSummary(c),
  },
  {
    key: 'product_quantity', label: 'Product quantity', description: 'Quantity of the single product; total units for several lines.',
    group: 'product', type: 'number', fallback: '', sample: '2',
    resolve: (c) => (totalUnits(c) > 0 ? String(totalUnits(c)) : null),
  },
  {
    key: 'product_price', label: 'Product price', description: 'Unit price when the order has exactly one product line.',
    group: 'product', type: 'currency', fallback: '', sample: '₹349.00',
    resolve: (c) => {
      const item = only(c.items);
      return item && item.unitPricePaise !== null ? formatInr(item.unitPricePaise) : null;
    },
  },
  {
    key: 'pack_label', label: 'Pack label', description: 'Pack or combo label when the order has exactly one product line.',
    group: 'product', type: 'text', fallback: '', sample: 'Pack of 5',
    resolve: (c) => only(c.items)?.packLabel ?? null,
  },
  {
    key: 'return_id', label: 'Return reference', description: 'Short reference of the return or refund case.',
    group: 'return', type: 'text', fallback: 'your request', sample: 'RT-4F2A9C',
    resolve: (c) => (c.return ? `RT-${c.return.id.slice(-6).toUpperCase()}` : null),
  },
  {
    key: 'return_status', label: 'Return status', description: 'Requested, Approved, Rejected, Completed or Withdrawn.',
    group: 'return', type: 'text', fallback: '', sample: 'Approved',
    resolve: (c) => (c.return ? returnStatusLabel(c.return.status) : null),
  },
  {
    key: 'return_type', label: 'Return type', description: 'Return only, Refund only, or Return and refund.',
    group: 'return', type: 'text', fallback: '', sample: 'Return and refund',
    resolve: (c) => (c.return?.kind ? returnKindLabel(c.return.kind) : null),
  },
  {
    key: 'return_items', label: 'Returned items', description: 'The products in the return with their quantities, like "Pencil Box × 1"; shortened when long.',
    group: 'return', type: 'text', fallback: 'your items', sample: 'Pencil Box × 1',
    resolve: (c) => (c.return?.items?.length ? c.return.items.map((item) => `${item.name} × ${item.quantity}`).join(', ') : null),
  },
  {
    key: 'pickup_date', label: 'Pickup date', description: 'The day the shop plans to collect the returned goods.',
    group: 'return', type: 'date', fallback: 'soon', sample: '17 Dec 2026',
    resolve: (c) => (c.return?.pickupDate ? formatIstDate(c.return.pickupDate) : null),
  },
  {
    key: 'pickup_slot', label: 'Pickup time', description: 'The pickup time slot, like "4–6 pm", when the shop set one.',
    group: 'return', type: 'text', fallback: '', sample: '4–6 pm',
    resolve: (c) => c.return?.pickupSlot || null,
  },
  {
    key: 'refund_amount', label: 'Refund amount', description: 'Approved refund in rupees; the requested amount before approval.',
    group: 'return', type: 'currency', fallback: '', sample: '₹349.00',
    resolve: (c) => (c.return && c.return.refundAmountPaise !== null ? formatInr(c.return.refundAmountPaise) : null),
  },
  {
    key: 'refund_status', label: 'Refund status', description: 'Requested, Approved, Refunded, Rejected or No refund due.',
    group: 'return', type: 'text', fallback: '', sample: 'Refunded',
    resolve: (c) => refundStatus(c),
  },
  {
    key: 'return_rejection_reason', label: 'Rejection reason', description: 'Why the shop turned the return down, as written for the customer when rejecting it. Empty when no reason was given.',
    group: 'return', type: 'text', fallback: '', sample: 'The seal on the box was opened.',
    resolve: (c) => c.return?.rejectionReason || null,
  },
  {
    key: 'refund_reference', label: 'Refund reference', description: 'Receipt reference recorded when the refund was paid.',
    group: 'return', type: 'text', fallback: '', sample: 'RCPT-1042',
    resolve: (c) => c.return?.reference || null,
  },
  {
    key: 'review_rating', label: 'Review rating', description: 'The star rating the customer gave, 1 to 5.',
    group: 'review', type: 'number', fallback: '', sample: '4',
    resolve: (c) => (c.review ? String(c.review.rating) : null),
  },
  {
    key: 'review_title', label: 'Review title', description: 'The headline of the customer\'s review.',
    group: 'review', type: 'text', fallback: 'your review', sample: 'Sturdy and good value',
    resolve: (c) => c.review?.title || null,
  },
  {
    key: 'review_note', label: 'Note to the reviewer',
    description: 'The note the shop wrote when approving or rejecting. The customer also sees it on their review. Inbox only.',
    group: 'review', type: 'text', sensitive: true, fallback: 'see My reviews for details', sample: 'Please remove the phone number from the text.',
    resolve: (c) => c.review?.note || null,
  },
  {
    key: 'store_name', label: 'Store name', description: 'The shop name.',
    group: 'store', type: 'text', fallback: 'DoorKart', sample: 'DoorKart',
    resolve: (_c, s) => s.name,
  },
  {
    key: 'support_email', label: 'Support email', description: 'From Settings → Shop details.',
    group: 'store', type: 'text', fallback: 'our support team', sample: 'support@doorkart.in',
    resolve: (_c, s) => s.supportEmail,
  },
  {
    key: 'support_phone', label: 'Support phone', description: 'From Settings → Shop details.',
    group: 'store', type: 'text', fallback: 'our support team', sample: '9876543210',
    resolve: (_c, s) => s.supportPhone,
  },
  {
    key: 'store_whatsapp', label: 'Store WhatsApp', description: 'From Settings → Shop details.',
    group: 'store', type: 'text', fallback: 'our support team', sample: '9876543210',
    resolve: (_c, s) => s.whatsapp ?? null,
  },
  {
    key: 'store_address', label: 'Store address', description: 'From Settings → Shop details.',
    group: 'store', type: 'text', fallback: 'our shop', sample: 'Shop 4, Main Market',
    resolve: (_c, s) => s.address ?? null,
  },
  {
    key: 'store_hours', label: 'Store hours', description: 'From Settings → Shop details.',
    group: 'store', type: 'text', fallback: '', sample: '9 am to 9 pm, every day',
    resolve: (_c, s) => s.hours ?? null,
  },
];

const BY_KEY = new Map(VARIABLES.map((variable) => [variable.key, variable]));

export const getVariable = (key: string): VariableDefinition | undefined => BY_KEY.get(key);

/** A snapshot used for admin preview and test sends: obviously fake but realistic. */
export const SAMPLE_CONTEXT: NotificationContext = {
  customer: { name: 'Rahul Sharma', email: 'rahul@example.com', mobile: '9876543210' },
  order: {
    number: 'DK-20261015-0001', status: 'DELIVERED', paymentMethod: 'COD', paymentStatus: 'COLLECTED',
    subtotalPaise: 69900, deliveryChargePaise: 5000, totalPaise: 74900,
    createdAt: '2026-10-15T06:30:00.000Z', deliveredAt: '2026-10-16T09:00:00.000Z',
    address: '12 Park Road, Sector 4, Pincode 110001',
    area: 'Sector 4',
    recipientName: 'Rahul Sharma',
    recipientPhone: '9876543210',
    addressLine: '12 Park Road',
    landmark: 'Near City Hospital',
    city: 'New Delhi',
    pincode: '110001',
    discountPaise: 0,
    cancelledAt: null,
    paymentCollectedAt: '2026-10-16T09:05:00.000Z',
    statusNote: 'Customer was not at home',
    cancelledBy: 'SHOP',
  },
  items: [

    // Sorted by name, as the context builders produce them.
    { name: 'Gel Pen Set', quantity: 1, unitPricePaise: 15000, packLabel: 'Pack of 5' },
    { name: 'Pencil Box', quantity: 2, unitPricePaise: 34900, packLabel: null },
  ],
  return: { id: 'cmretrn4f2a9c', status: 'COMPLETED', refundAmountPaise: 34900, reference: 'RCPT-1042', kind: 'RETURN_REFUND', items: [{ name: 'Pencil Box', quantity: 1 }], pickupDate: '2026-12-16T18:30:00.000Z', pickupSlot: '4–6 pm', rejectionReason: 'The seal on the box was opened.' },
  productId: 'sample-product',
  review: { rating: 4, title: 'Sturdy and good value', note: 'Thank you for the detailed review.' },
};

export const SAMPLE_STORE: StoreInfo = {
  name: 'DoorKart', supportEmail: 'support@doorkart.in', supportPhone: '9876543210',
  address: 'Shop 4, Main Market', hours: '9 am to 9 pm, every day', whatsapp: '9876543210',
};
