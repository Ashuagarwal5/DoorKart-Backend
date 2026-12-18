/**
 * The immutable facts captured when a business event commits. Everything a notification may
 * say is rendered from this snapshot, so a later price, name or status change cannot alter
 * what an older notification says. Values are JSON-safe primitives only: money is integer
 * paise and instants are ISO-8601 strings.
 */
export type NotificationContext = {
  customer?: { name: string | null; email: string | null; mobile: string | null };
  order?: {
    number: string;
    status: string;
    paymentMethod: string;
    paymentStatus: string;
    subtotalPaise: number;
    deliveryChargePaise: number;
    totalPaise: number;
    createdAt: string;
    deliveredAt: string | null;
    address: string;
    /** Delivery details as snapshotted on the order. Optional: older snapshots lack them. */
    area?: string;
    recipientName?: string;
    recipientPhone?: string;
    addressLine?: string;
    landmark?: string | null;
    city?: string;
    pincode?: string;
    discountPaise?: number;
    cancelledAt?: string | null;
    paymentCollectedAt?: string | null;
    /** The note on the status change that raised the event, as the customer sees it in their order history. */
    statusNote?: string | null;
    /** For a cancellation: who cancelled. Null for other events. */
    cancelledBy?: 'CUSTOMER' | 'REJECTED' | 'SHOP' | 'EXPIRED' | null;
  };
  /** Order lines (or the reviewed product), sorted by name, capped by the context builder. */
  items?: { name: string; quantity: number; unitPricePaise: number | null; packLabel: string | null }[];
  return?: {
    id: string;
    status: string;
    refundAmountPaise: number | null;
    reference: string | null;
    /** RETURN_ONLY, REFUND_ONLY or RETURN_REFUND. Optional: older snapshots lack it. */
    kind?: string;
    /** The case's goods, sorted by name. Optional: older snapshots lack them. */
    items?: { name: string; quantity: number }[];
    /** Planned pickup day (ISO instant of the shop day's start) and optional time slot, when one is scheduled. */
    pickupDate?: string | null;
    pickupSlot?: string | null;
    /** For a rejection: what the shop wrote for the customer. Staff notes are never part of a context. */
    rejectionReason?: string | null;
  };
  productId?: string;
  /** A customer's own review, for review moderation events. */
  review?: { rating: number; title: string; note: string | null };
};

export const MAX_CONTEXT_ITEMS = 20;
