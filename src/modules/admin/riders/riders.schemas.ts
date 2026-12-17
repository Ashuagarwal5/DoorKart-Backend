import { z } from 'zod';

const id = z.string().trim().min(1).max(100);
/** Required by the service whenever a rider loses a task; optional for a first assignment. */
const reason = z.string().trim().min(5, 'Give a reason of at least 5 characters.').max(300).optional();

export const assignBody = z.strictObject({ requestId: z.uuid(), riderId: id.nullable(), reason });
export const bulkAssignBody = z.strictObject({
  requestId: z.uuid(),
  orderIds: z.array(id).min(1).max(100),
  riderId: id.nullable(),
  reason,
});
