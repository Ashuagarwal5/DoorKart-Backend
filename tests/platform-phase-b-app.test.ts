import { describe, expect, it } from 'vitest';

import { calculateOrderTotals as serverTotals } from '../src/lib/pricing.js';
import { calculateOrderTotals as appTotals, getAmountToFreeDelivery } from '../../App/BuyNest/src/utils/pricing.js';

type Mode = 'DEFAULT' | 'FREE' | 'CUSTOM';
type Line = { price: number; quantity: number; mode?: Mode; charge?: number };

const area = { deliveryChargePaise: 3000, freeDeliveryThresholdPaise: 50000 };
const appArea = { deliveryCharge: 3000, freeDeliveryThreshold: 50000, minimumOrder: undefined };

const carts: Line[][] = [
  [{ price: 20000, quantity: 1 }],
  [{ price: 20000, quantity: 1, mode: 'FREE' }],
  [{ price: 20000, quantity: 1, mode: 'FREE' }, { price: 10000, quantity: 1 }],
  [{ price: 20000, quantity: 3, mode: 'CUSTOM', charge: 6000 }, { price: 10000, quantity: 1 }],
  [{ price: 20000, quantity: 1, mode: 'CUSTOM', charge: 2000 }],
  [{ price: 60000, quantity: 1 }, { price: 10000, quantity: 1, mode: 'CUSTOM', charge: 6000 }],
  [{ price: 45000, quantity: 1, mode: 'FREE' }, { price: 10000, quantity: 1 }],
  [{ price: 30000, quantity: 1, mode: 'CUSTOM', charge: 6000 }, { price: 20000, quantity: 1, mode: 'CUSTOM', charge: 8000 }],
];

describe('customer app: the delivery estimate follows the server rule exactly', () => {
  it.each(carts.map((cart, index) => [index, cart] as const))('cart %i', (_index, cart) => {
    const server = serverTotals(cart.map((line) => ({ unitPricePaise: line.price, quantity: line.quantity, deliveryChargeMode: line.mode, deliveryChargePaise: line.charge })), area);
    const app = appTotals(cart.map((line) => ({ unitPrice: line.price, quantity: line.quantity, deliveryMode: line.mode, deliveryCharge: line.charge })), appArea);
    expect(app).toEqual({ subtotal: server.subtotalPaise, deliveryCharge: server.deliveryChargePaise, discount: server.discountPaise, grandTotal: server.grandTotalPaise });
  });

  it('only suggests "add more for free delivery" while an item uses the area charge', () => {
    expect(getAmountToFreeDelivery(20000, appArea, [{ unitPrice: 20000, quantity: 1 }])).toBe(30000);
    expect(getAmountToFreeDelivery(20000, appArea, [{ unitPrice: 20000, quantity: 1, deliveryMode: 'CUSTOM', deliveryCharge: 6000 }])).toBe(0);
    expect(getAmountToFreeDelivery(20000, appArea, [{ unitPrice: 20000, quantity: 1, deliveryMode: 'FREE' }])).toBe(0);
  });
});
