/**
 * Who closed a cancelled order, worked out from its status history (so it also covers orders
 * cancelled before this was shown):
 *  - CUSTOMER: the customer cancelled it (the history entry has no admin).
 *  - REJECTED: the shop turned it down before ever confirming it.
 *  - SHOP: the shop cancelled it after confirming.
 *  - EXPIRED: the server cancelled it because the shop did not confirm it in time (an automatic entry).
 * Null while the order is not cancelled.
 */
export type CancelledBy = 'CUSTOMER' | 'REJECTED' | 'SHOP' | 'EXPIRED';

interface HistoryEntry {
  status: string;
  adminUserId: string | null;
  /** Required, so every caller must read it: an automatic entry also has no admin, like a customer's. */
  isAutomatic: boolean;
}

export function cancelledBy(orderStatus: string, history: HistoryEntry[]): CancelledBy | null {
  if (orderStatus !== 'CANCELLED') return null;
  const index = history.findLastIndex((entry) => entry.status === 'CANCELLED');
  if (index < 0) return null;
  if (history[index]?.isAutomatic) return 'EXPIRED';
  if (history[index]?.adminUserId == null) return 'CUSTOMER';
  return history.some((entry) => entry.status === 'CONFIRMED') ? 'SHOP' : 'REJECTED';
}

interface ReturnLike {
  status: 'REQUESTED' | 'APPROVED' | 'REJECTED' | 'COMPLETED' | 'WITHDRAWN';
  kind: 'RETURN_ONLY' | 'REFUND_ONLY' | 'RETURN_REFUND';
  approvedAmountPaise: number | null;
  /** When the cash refund was handed back (at the door or at the shop); null while still owed. */
  refundPaidAt: Date | null;
}

/** What the lists show about an order's return and refund cases. */
export function returnSummary(cases: ReturnLike[]) {
  const count = (status: ReturnLike['status']) => cases.filter((row) => row.status === status).length;
  const requested = count('REQUESTED');
  const approved = count('APPROVED');
  const completed = count('COMPLETED');
  const rejected = count('REJECTED');
  const refundedPaise = cases.filter((row) => row.refundPaidAt).reduce((sum, row) => sum + (row.approvedAmountPaise ?? 0), 0);
  const awaitingPayoutPaise = cases.filter((row) => row.status === 'APPROVED' && !row.refundPaidAt).reduce((sum, row) => sum + (row.approvedAmountPaise ?? 0), 0);
  // The one state worth a badge: what still needs the shop, then what happened.
  // A request the customer withdrew is the last thing worth showing: nothing was decided.
  const state = requested > 0 ? 'REQUESTED' : approved > 0 ? 'APPROVED' : completed > 0 ? 'COMPLETED' : rejected > 0 ? 'REJECTED' : cases.length > 0 ? 'WITHDRAWN' : null;
  return { total: cases.length, requested, approved, completed, refundedPaise, awaitingPayoutPaise, state };
}
