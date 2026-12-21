-- Phase C2 of the platform enhancements: the map pin. When the pincode the customer's phone read from their map pin
-- differs from the pincode they typed, the order is marked so staff can double-check the address before delivery.
-- Every existing order gets false.
ALTER TABLE "Order" ADD COLUMN "pinPincodeMismatch" BOOLEAN NOT NULL DEFAULT false;

-- Hand-written, as in the earlier migrations: a mismatch can only be flagged on an order that has a pin.
ALTER TABLE "Order" ADD CONSTRAINT "Order_pinPincodeMismatch_needs_pin" CHECK (NOT "pinPincodeMismatch" OR "latitude" IS NOT NULL);
