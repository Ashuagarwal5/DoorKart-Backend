/** Every error code the API can return. Clients switch on these, not on messages. */
export type ErrorCode =
  | 'NOTIFICATION_NOT_FOUND'
  | 'NOTIFICATION_TEMPLATE_NOT_FOUND'
  | 'DUPLICATE_TEMPLATE_KEY'
  | 'TEMPLATE_EVENT_CONFLICT'
  | 'PUSH_NOT_CONFIGURED'
  | 'NOTIFICATION_NOT_RETRYABLE'
  | 'RETURN_NOT_FOUND'
  | 'RETURN_NOT_ALLOWED'
  | 'RETURN_CONFLICT'
  | 'RETURN_INVALID_TIME'
  | 'RETURN_NOT_ELIGIBLE'
  | 'RETURN_ALREADY_OPEN'
  | 'RETURN_CANNOT_BE_WITHDRAWN'
  | 'ITEM_NOT_RETURNABLE'
  | 'NOTHING_TO_REFUND'
  | 'REFUND_LIMIT_EXCEEDED'
  | 'VALIDATION_ERROR'
  | 'INVALID_JSON'
  | 'PAYLOAD_TOO_LARGE'
  | 'ROUTE_NOT_FOUND'
  | 'CATEGORY_NOT_FOUND'
  | 'INVALID_PARENT'
  | 'CATEGORY_TOO_DEEP'
  | 'CATEGORY_HAS_CHILDREN'
  | 'PARENT_INACTIVE'
  | 'INVALID_COMBO'
  | 'INVALID_PACK'
  | 'PACK_NOT_FOUND'
  | 'INVALID_PRICE'
  | 'INVALID_SALE_PRICE'
  | 'COMBO_STOCK_MANAGED'
  | 'DUPLICATE_PACK'
  | 'QUANTITY_LIMIT'
  | 'CATALOG_CHANGED'
  | 'PRODUCT_NOT_FOUND'
  | 'REVIEW_NOT_FOUND'
  | 'REVIEW_EXISTS'
  | 'WISHLIST_FULL'
  | 'STOCK_ALERTS_FULL'
  | 'STOCK_ALERTS_OFF'
  | 'PRODUCT_IN_STOCK'
  | 'HOME_PAGE_CHANGED'
  | 'COUPON_NOT_VALID'
  | 'COUPON_NOT_FOUND'
  | 'COUPON_IN_USE'
  | 'DUPLICATE_CODE'
  | 'REVIEW_NOT_ELIGIBLE'
  | 'REVIEWS_DISABLED'
  | 'REVIEW_POLICY'
  | 'PRODUCT_UNAVAILABLE'
  | 'DELIVERY_AREA_NOT_FOUND'
  | 'DELIVERY_AREA_UNAVAILABLE'
  | 'DELIVERY_PINCODE_UNSUPPORTED'
  | 'OUT_OF_STOCK'
  | 'MINIMUM_ORDER_NOT_MET'
  | 'BELOW_MINIMUM_QUANTITY'
  | 'APP_UPDATE_REQUIRED'
  | 'ADDRESS_NOT_SERVICEABLE'
  | 'LOCATION_NOT_CHECKED'
  | 'PRICE_CHANGED'
  | 'TOO_MANY_OPEN_ORDERS'
  | 'ORDER_NOT_FOUND'
  | 'INVALID_TRACKING_TOKEN'
  | 'ORDER_CANNOT_BE_CANCELLED'
  | 'IDEMPOTENCY_CONFLICT'
  | 'UNAUTHENTICATED'
  | 'INVALID_CREDENTIALS'
  | 'FORBIDDEN'
  | 'ORIGIN_NOT_ALLOWED'
  | 'TOO_MANY_REQUESTS'
  | 'INVALID_ORDER_TRANSITION'
  | 'PAYMENT_NOT_ALLOWED'
  | 'PAYMENT_NOT_FOUND'
  | 'RIDER_NOT_AVAILABLE'
  | 'RIDER_HAS_OPEN_WORK'
  | 'ASSIGNMENT_NOT_ALLOWED'
  | 'REASON_REQUIRED'
  | 'TASK_CHANGED'
  | 'OPERATION_REPORTED'
  | 'OPERATION_ALREADY_SETTLED'
  | 'SETTLEMENT_NOT_ALLOWED'
  | 'SETTLEMENT_NOT_FOUND'
  | 'CASH_LIMIT_EXCEEDED'
  | 'RIDER_HOLDS_CASH'
  | 'INVALID_PAYMENT_TRANSITION'
  | 'INVENTORY_MISMATCH'
  | 'STOCK_NOT_RECEIVED'
  | 'ORDER_CORRECTION_NOT_ALLOWED'
  | 'ADMIN_NOT_FOUND'
  | 'ADMIN_EXISTS'
  | 'ADMIN_SELF_CHANGE'
  | 'REAUTH_REQUIRED'
  | 'ADJUSTMENT_BELOW_RESERVED'
  | 'ADJUSTMENT_BELOW_ZERO'
  | 'BACKORDERS_OPEN'
  | 'CUSTOMER_NOT_FOUND'
  | 'CUSTOMER_BLOCKED'
  | 'ADDRESS_NOT_FOUND'
  | 'ADDRESS_BOOK_FULL'
  | 'ACCOUNT_EXISTS'
  | 'ACCOUNT_LINK_REQUIRED'
  | 'DUPLICATE_SKU'
  | 'DUPLICATE_SLUG'
  | 'DUPLICATE_NAME'
  | 'DUPLICATE_PINCODE'
  | 'UNSUPPORTED_MEDIA'
  | 'SECRETS_NOT_CONFIGURED'
  | 'EMAIL_NOT_CONFIGURED'
  | 'EMAIL_SEND_FAILED'
  | 'GOOGLE_NOT_CONFIGURED'
  | 'INVALID_OTP'
  | 'INVALID_GOOGLE_TOKEN'
  | 'SERVICE_UNAVAILABLE'
  | 'INTERNAL_ERROR';

/**
 * An expected failure with a deliberate HTTP status and code. Services throw these;
 * the central error handler turns them into the standard error response.
 */
export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message: string,
    /** Extra machine-readable context that is safe to show the client. */
    readonly details?: unknown
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const notFound = (code: ErrorCode, message: string) => new AppError(404, code, message);

/** No valid sign-in. The client should send the user to the login screen. */
export const unauthenticated = (message = 'Please sign in to continue.') =>
  new AppError(401, 'UNAUTHENTICATED', message);

/** Signed in, but this account may not do this. */
export const forbidden = (message = 'You do not have permission to do this.') =>
  new AppError(403, 'FORBIDDEN', message);

/** The request is valid but conflicts with current state (stock, order status...). */
export const conflict = (code: ErrorCode, message: string, details?: unknown) =>
  new AppError(409, code, message, details);

/** The request is well-formed but breaks a business rule. */
export const unprocessable = (code: ErrorCode, message: string, details?: unknown) =>
  new AppError(422, code, message, details);
