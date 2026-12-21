import type { Request } from 'express';

import { AppError, conflict, forbidden, notFound } from '../../lib/errors.js';
import { prisma, type TransactionClient } from '../../lib/prisma.js';
import type { AdminContext } from '../admin/auth/session.js';
import { recordSecurityEvent } from '../security/audit.service.js';

/**
 * Orders whose address still needs a phone check (Order.locationCheck = PENDING: the area has a delivery radius and
 * the order came without a map pin). Until staff record the check, the order cannot be confirmed or moved on,
 * assigned to a rider, or take any payment. Cancelling it (by the customer, staff or the automatic cancel) stays
 * possible.
 */
export async function assertLocationChecked(tx: TransactionClient, orderIds: string[]): Promise<void> {
  const waiting = await tx.order.findFirst({ where: { id: { in: orderIds }, locationCheck: 'PENDING' }, select: { orderNumber: true } });
  if (waiting) {
    throw conflict(
      'LOCATION_NOT_CHECKED',
      `The address of ${waiting.orderNumber} has not been checked yet. Call the customer to confirm it, record the check on the order page, then try again.`,
      { orderNumber: waiting.orderNumber }
    );
  }
}

/** Super admins always may; other staff only with the "Can check locations" switch. */
export async function canCheckLocations(admin: AdminContext): Promise<boolean> {
  if (admin.role === 'SUPER_ADMIN') return true;
  if (admin.role !== 'ADMIN') return false;
  const user = await prisma.adminUser.findUnique({ where: { id: admin.id }, select: { canCheckLocations: true, isActive: true } });
  return Boolean(user?.isActive && user.canCheckLocations);
}

/**
 * Records that staff confirmed the order's address by phone: who and when on the order itself, and the note in the
 * audit log. (No status-history row: the status does not change, and history rows count in rider attempt keys.) Refused for staff without the permission, and for orders that are not waiting for a check.
 */
export async function recordLocationChecked(orderId: string, input: { note: string }, admin: AdminContext, req?: Request): Promise<void> {
  if (!(await canCheckLocations(admin))) {
    throw forbidden('Only staff allowed to check locations can do this. A super admin can allow it on the Staff page.');
  }
  await prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Order" WHERE "id" = ${orderId} FOR UPDATE`;
    if (rows.length === 0) throw notFound('ORDER_NOT_FOUND', 'This order does not exist.');
    const order = await tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { orderNumber: true, locationCheck: true, orderStatus: true } });
    if (order.locationCheck !== 'PENDING') {
      throw conflict('INVALID_ORDER_TRANSITION', order.locationCheck === 'CHECKED' ? 'This address was already checked.' : 'This order does not need a location check.');
    }
    if (order.orderStatus === 'CANCELLED') throw conflict('INVALID_ORDER_TRANSITION', 'This order is cancelled.');
    const note = input.note.trim();
    if (note.length < 5) throw new AppError(400, 'VALIDATION_ERROR', 'Say how the address was confirmed.', [{ field: 'note', message: 'At least 5 characters' }]);
    await tx.order.update({
      where: { id: orderId },
      data: { locationCheck: 'CHECKED', locationCheckedAt: new Date(), locationCheckedById: admin.id, locationCheckedByName: admin.name },
    });
    await recordSecurityEvent(tx, {
      action: 'LOCATION_CHECKED',
      actor: admin,
      target: { id: orderId, name: order.orderNumber },
      details: { note: note.slice(0, 200) },
      ...(req ? { req } : {}),
    });
  });
}
