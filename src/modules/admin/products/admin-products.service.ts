import { offerInclude, offerAvailability, offerDetails } from '../../catalog/product-offers.js';
import { validateComponents } from './product-packs.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import { AppError, conflict, notFound } from '../../../lib/errors.js';
import { descendantIds, loadCategoryNodes, loadCategoryPaths, withCategoryPath } from '../../../lib/category-tree.js';
import { saleStatus } from '../../../lib/pricing.js';
import { pageArgs, pageResult } from '../../../lib/pagination.js';
import { isUniqueViolation } from '../../../lib/prisma-errors.js';
import { prisma } from '../../../lib/prisma.js';
import { slugify } from '../../../lib/slug.js';
import { uploadedFileExists } from '../../media/media-storage.js';
import { UPLOAD_URL_PREFIX } from '../../media/media-types.js';
import type { AdminContext } from '../auth/session.js';
import type {
  CreateProductBody,
  InventoryAdjustmentBody,
  ListProductsQuery,
  UpdateProductBody,
} from './admin-products.schemas.js';

const productInclude = {
  ...offerInclude,
  category: { select: { id: true, name: true, slug: true, parent: { select: { id: true, name: true } } } },
  images: { orderBy: { displayOrder: 'asc' } },
  // Customers who asked to be told when it is back.
  _count: { select: { stockAlerts: { where: { notifiedAt: null } } } },
} satisfies Prisma.ProductInclude;

type ProductWithRelations = Prisma.ProductGetPayload<{ include: typeof productInclude }>;

/**
 * `availableQuantity` is worked out here, never stored: stock on hand minus units held by
 * orders that have not been delivered or cancelled yet.
 */
function toAdminProduct(product: ProductWithRelations) {
  // Admins see the true balance, which is negative while backorders wait for stock.
  const availableQuantity =
    product.kind === 'STANDARD' ? product.stockQuantity - product.reservedQuantity : offerAvailability(product);
  return {
    ...offerDetails(product),
    id: product.id,
    name: product.name,
    slug: product.slug,
    description: product.description,
    categoryId: product.categoryId,
    category: product.category,
    brand: product.brand,
    sku: product.sku,
    mrpPaise: product.mrpPaise,
    sellingPricePaise: product.sellingPricePaise,
    salePricePaise: product.salePricePaise,
    saleStartsAt: product.saleStartsAt,
    saleEndsAt: product.saleEndsAt,
    // NONE, SCHEDULED, ACTIVE or ENDED, worked out now rather than stored.
    saleStatus: saleStatus(product),
    stockQuantity: product.stockQuantity,
    reservedQuantity: product.reservedQuantity,
    availableQuantity,
    lowStockThreshold: product.lowStockThreshold,
    minOrderQuantity: product.minOrderQuantity,
    deliveryChargeMode: product.deliveryChargeMode,
    deliveryChargePaise: product.deliveryChargePaise,
    returnWindowDays: product.returnWindowDays,
    openBoxDelivery: product.openBoxDelivery,
    isLowStock: product.kind === 'STANDARD' && availableQuantity <= product.lowStockThreshold,
    waitingCount: product._count.stockAlerts,
    isActive: product.isActive,
    isFeatured: product.isFeatured,
    isNew: product.isNew,
    allowBackorder: product.allowBackorder,
    isReturnable: product.isReturnable,
    procurementCostPaise: product.procurementCostPaise,
    gstRatePercent: product.gstRatePercent,
    hsnCode: product.hsnCode,
    weightGrams: product.weightGrams,
    lengthMm: product.lengthMm,
    widthMm: product.widthMm,
    heightMm: product.heightMm,
    images: product.images.map((image) => ({
      id: image.id,
      url: image.url,
      mediaType: image.mediaType,
      altText: image.altText,
      displayOrder: image.displayOrder,
    })),
    createdAt: product.createdAt,
    updatedAt: product.updatedAt,
  };
}

export type AdminProduct = ReturnType<typeof toAdminProduct>;

async function loadProduct(id: string): Promise<ProductWithRelations> {
  const product = await prisma.product.findUnique({ where: { id }, include: productInclude });
  if (!product) {
    throw notFound('PRODUCT_NOT_FOUND', 'This product does not exist.');
  }
  return product;
}

/** Friendly duplicate checks. The database's unique indexes still back them up. */
async function assertUnique(values: { sku?: string; slug?: string }, exceptProductId?: string) {
  const notSelf = exceptProductId ? { id: { not: exceptProductId } } : {};

  if (values.sku !== undefined) {
    const taken = await prisma.product.findFirst({
      where: { sku: values.sku, ...notSelf },
      select: { id: true },
    });
    if (taken) {
      throw conflict('DUPLICATE_SKU', `The SKU "${values.sku}" is already used by another product.`);
    }
  }
  if (values.slug !== undefined) {
    const taken = await prisma.product.findFirst({
      where: { slug: values.slug, ...notSelf },
      select: { id: true },
    });
    if (taken) {
      throw conflict('DUPLICATE_SLUG', `The slug "${values.slug}" is already used by another product.`);
    }
  }
}

/** Turns the database's own duplicate refusal (a lost race) into the same friendly error. */
function translateUniqueViolation(error: unknown): never {
  if (isUniqueViolation(error, 'sku')) {
    throw conflict('DUPLICATE_SKU', 'That SKU is already used by another product.');
  }
  if (isUniqueViolation(error, 'slug')) {
    throw conflict('DUPLICATE_SLUG', 'That slug is already used by another product.');
  }
  throw error;
}

async function assertCategoryExists(categoryId: string) {
  const category = await prisma.category.findUnique({ where: { id: categoryId }, select: { id: true } });
  if (!category) {
    throw notFound('CATEGORY_NOT_FOUND', 'This category does not exist.');
  }
}

/** A product may only point at uploaded files that really exist, so a typo or a cleaned-up file cannot leave a broken picture. */
async function assertUploadedFilesExist(images: CreateProductBody['images']) {
  for (const [index, image] of images.entries()) {
    if (image.url.startsWith(UPLOAD_URL_PREFIX) && !(await uploadedFileExists(image.url))) {
      throw new AppError(400, 'VALIDATION_ERROR', 'One of the uploaded files could not be found. Upload it again.', [
        { field: `images.${index}.url`, message: 'This uploaded file no longer exists' },
      ]);
    }
  }
}

function imageRows(images: CreateProductBody['images']) {
  return images.map((image, displayOrder) => ({
    url: image.url,
    mediaType: image.mediaType,
    altText: image.altText,
    displayOrder,
  }));
}

export async function listProducts(query: ListProductsQuery) {
  // Choosing a category also lists the products of every subcategory below it.
  const categoryIds = query.categoryId ? descendantIds(query.categoryId, await loadCategoryNodes()) : undefined;
  const where: Prisma.ProductWhereInput = {
    ...(query.kind ? { kind: query.kind } : {}),
    ...(categoryIds ? { categoryId: { in: categoryIds } } : {}),
    ...(query.brand ? { brand: { equals: query.brand, mode: 'insensitive' as const } } : {}),
    ...(query.isActive === undefined ? {} : { isActive: query.isActive }),
    ...(query.featured === undefined ? {} : { isFeatured: query.featured }),
    ...(query.noImage === undefined ? {} : { images: query.noImage ? { none: {} } : { some: {} } }),
    ...(query.minPrice === undefined && query.maxPrice === undefined
      ? {}
      : { sellingPricePaise: { ...(query.minPrice === undefined ? {} : { gte: query.minPrice }), ...(query.maxPrice === undefined ? {} : { lte: query.maxPrice }) } }),
    ...(query.onSale === undefined
      ? {}
      : query.onSale
        ? { salePricePaise: { not: null }, saleStartsAt: { lte: new Date() }, saleEndsAt: { gt: new Date() } }
        : { NOT: { salePricePaise: { not: null }, saleStartsAt: { lte: new Date() }, saleEndsAt: { gt: new Date() } } }),
    ...(query.search
      ? {
          OR: [
            { name: { contains: query.search, mode: 'insensitive' } },
            { sku: { contains: query.search, mode: 'insensitive' } },
            { brand: { contains: query.search, mode: 'insensitive' } },
          ],
        }
      : {}),
  };

  // Stock figures compare two columns (stock - reserved against a threshold or zero), which the
  // query builder cannot express, so the matching ids come from SQL.
  const idFilters: Prisma.ProductWhereInput[] = [];
  const byIds = (ids: string[], wanted: boolean): Prisma.ProductWhereInput => ({ id: wanted ? { in: ids } : { notIn: ids } });
  if (query.lowStock !== undefined) {
    const rows = await prisma.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "Product"
      WHERE "kind" = 'STANDARD' AND ("stockQuantity" - "reservedQuantity") <= "lowStockThreshold"
    `;
    idFilters.push(byIds(rows.map((row) => row.id), query.lowStock));
  }
  if (query.outOfStock !== undefined) {
    const rows = await prisma.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "Product"
      WHERE "kind" = 'STANDARD' AND ("stockQuantity" - "reservedQuantity") <= 0
    `;
    idFilters.push(byIds(rows.map((row) => row.id), query.outOfStock));
  }
  if (query.hasReserved !== undefined) {
    const rows = await prisma.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Product" WHERE "reservedQuantity" > 0`;
    idFilters.push(byIds(rows.map((row) => row.id), query.hasReserved));
  }
  if (idFilters.length > 0) where.AND = idFilters;

  const total = await prisma.product.count({ where });
  let products: ProductWithRelations[];
  if (query.sort === 'available_asc' || query.sort === 'waiting_desc') {
    // Available units are a difference of two columns, and only open requests count as waiting, so the order
    // is worked out here: a shop's catalogue is small, and only the ids and numbers are read for every match.
    const rows = await prisma.product.findMany({ where, select: { id: true, stockQuantity: true, reservedQuantity: true, _count: productInclude._count } });
    const available = (row: (typeof rows)[number]) => row.stockQuantity - row.reservedQuantity;
    const byWaiting = query.sort === 'waiting_desc';
    const { skip, take } = pageArgs(query);
    const pageIds = rows
      .sort((x, y) => (byWaiting ? y._count.stockAlerts - x._count.stockAlerts : 0) || available(x) - available(y) || x.id.localeCompare(y.id))
      .slice(skip, skip + take)
      .map((row) => row.id);
    const loaded = await prisma.product.findMany({ where: { id: { in: pageIds } }, include: productInclude });
    products = pageIds.map((id) => loaded.find((product) => product.id === id)).filter((product): product is ProductWithRelations => product !== undefined);
  } else {
    const orderBy: Prisma.ProductOrderByWithRelationInput[] =
      query.sort === 'name_asc' ? [{ name: 'asc' }, { id: 'asc' }]
      : query.sort === 'name_desc' ? [{ name: 'desc' }, { id: 'asc' }]
      : query.sort === 'price_asc' ? [{ sellingPricePaise: 'asc' }, { id: 'asc' }]
      : query.sort === 'price_desc' ? [{ sellingPricePaise: 'desc' }, { id: 'asc' }]
      : query.sort === 'oldest' ? [{ createdAt: 'asc' }, { id: 'asc' }]
      : query.sort === 'stock_asc' ? [{ stockQuantity: 'asc' }, { id: 'asc' }]
      : query.sort === 'stock_desc' ? [{ stockQuantity: 'desc' }, { id: 'asc' }]
      : [{ createdAt: 'desc' }, { id: 'asc' }];
    products = await prisma.product.findMany({ where, include: productInclude, orderBy, ...pageArgs(query) });
  }
  const paths = await loadCategoryPaths();
  return pageResult(products.map((product) => withCategoryPath(toAdminProduct(product), paths)), total, query);
}

export async function getProduct(id: string) {
  return withCategoryPath(toAdminProduct(await loadProduct(id)), await loadCategoryPaths());
}

export async function createProduct(body: CreateProductBody, admin: AdminContext) {
  const slug = body.slug ?? slugify(body.name);
  if (slug === '') {
    throw new AppError(400, 'VALIDATION_ERROR', 'Give the product a slug: the name has no letters or digits to build one from.');
  }

  await assertCategoryExists(body.categoryId);
  await assertUnique({ sku: body.sku, slug });
  await assertUploadedFilesExist(body.images);

  try {
    const created = await prisma.$transaction(async tx => {
      if (body.comboComponents) await validateComponents(tx, body.comboComponents);
      return tx.product.create({
      data: {
        kind: body.kind ?? 'STANDARD',
        ...(body.comboComponents ? { comboComponents: { create: body.comboComponents } } : {}),
        name: body.name,
        slug,
        description: body.description,
        categoryId: body.categoryId,
        brand: body.brand,
        sku: body.sku,
        mrpPaise: body.mrpPaise,
        sellingPricePaise: body.sellingPricePaise,
        salePricePaise: body.salePricePaise ?? null,
        saleStartsAt: body.saleStartsAt ?? null,
        saleEndsAt: body.saleEndsAt ?? null,
        stockQuantity: body.stockQuantity,
        lowStockThreshold: body.lowStockThreshold,
        minOrderQuantity: body.minOrderQuantity ?? 1,
        deliveryChargeMode: body.deliveryChargeMode ?? 'DEFAULT',
        deliveryChargePaise: body.deliveryChargeMode === 'CUSTOM' ? (body.deliveryChargePaise ?? null) : null,
        returnWindowDays: body.returnWindowDays ?? null,
        openBoxDelivery: body.openBoxDelivery ?? false,
        isFeatured: body.isFeatured,
        isNew: body.isNew,
        isActive: body.isActive,
        allowBackorder: body.allowBackorder ?? false,
        isReturnable: body.isReturnable ?? true,
        procurementCostPaise: body.procurementCostPaise ?? null,
        gstRatePercent: body.gstRatePercent ?? null,
        hsnCode: body.hsnCode ?? null,
        weightGrams: body.weightGrams ?? null,
        lengthMm: body.lengthMm ?? null,
        widthMm: body.widthMm ?? null,
        heightMm: body.heightMm ?? null,
        images: { create: imageRows(body.images) },
        // Opening stock is a stock movement like any other, so the audit trail starts complete.
        ...(body.stockQuantity > 0
          ? {
              inventoryTransactions: {
                create: {
                  type: 'ADJUSTMENT',
                  quantity: body.stockQuantity,
                  note: 'Opening stock',
                  adminUserId: admin.id,
                },
              },
            }
          : {}),
      },
      include: productInclude,
    });
    });
    return withCategoryPath(toAdminProduct(created), await loadCategoryPaths());
  } catch (error) {
    return translateUniqueViolation(error);
  }
}

/**
 * Edits a product's details. Products are never deleted (orders refer to them): to take
 * one off sale, set `isActive` to false. Stock is not editable here, only by adjustment.
 */
export async function updateProduct(id: string, body: UpdateProductBody) {
  const existing = await loadProduct(id);

  // A price change is checked against the stored price for the field not being sent.
  const mrpPaise = body.mrpPaise ?? existing.mrpPaise;
  const sellingPricePaise = body.sellingPricePaise ?? existing.sellingPricePaise;
  if (sellingPricePaise > mrpPaise) {
    throw new AppError(400, 'VALIDATION_ERROR', 'The selling price cannot be higher than the MRP.', [
      { field: 'sellingPricePaise', message: 'The selling price cannot be higher than the MRP' },
    ]);
  }

  if (body.categoryId !== undefined && body.categoryId !== existing.categoryId) {
    await assertCategoryExists(body.categoryId);
  }
  if (body.images !== undefined) {
    await assertUploadedFilesExist(body.images);
  }
  await assertUnique(
    {
      sku: body.sku !== existing.sku ? body.sku : undefined,
      slug: body.slug !== existing.slug ? body.slug : undefined,
    },
    id
  );

  const { images, comboComponents, ...fields } = body;
  if (comboComponents && existing.kind !== 'COMBO') throw conflict('INVALID_COMBO','Only combos may have contents.');
  if (fields.allowBackorder && existing.kind === 'COMBO') {
    throw new AppError(400, 'VALIDATION_ERROR', 'A combo cannot take backorders.', [
      { field: 'allowBackorder', message: 'A combo cannot take backorders: its stock comes from its contents' },
    ]);
  }

  try {
    await prisma.$transaction(async (tx) => {
      // Lock all affected products in the same order as checkout.
      const lockIds = [...new Set([id, ...(comboComponents?.map(c => c.productId) ?? [])])].sort();
      for (const lockId of lockIds) await tx.$queryRaw`SELECT "id" FROM "Product" WHERE "id" = ${lockId} FOR UPDATE`;
      if (comboComponents) {
        await validateComponents(tx, comboComponents, id);
        await tx.comboComponent.deleteMany({where:{comboId:id}});
        await tx.comboComponent.createMany({data:comboComponents.map(c => ({...c,comboId:id}))});
      }
      // Recheck partial price updates after locking, including concurrent edits.
      const current = await tx.product.findUniqueOrThrow({where:{id}});
      if ((fields.sellingPricePaise ?? current.sellingPricePaise) > (fields.mrpPaise ?? current.mrpPaise)) throw conflict('INVALID_PRICE','Selling price cannot exceed MRP.');
      // A sale price must stay below the regular price, also when only the regular price is edited.
      // A sale that is already over cannot stop a price cut: it is dropped instead, because left
      // in place it would no longer be below the regular price.
      const salePrice = fields.salePricePaise !== undefined ? fields.salePricePaise : current.salePricePaise;
      let dropOldSale = false;
      if (salePrice !== null && salePrice >= (fields.sellingPricePaise ?? current.sellingPricePaise)) {
        dropOldSale = fields.salePricePaise === undefined && current.saleEndsAt !== null && current.saleEndsAt <= new Date();
        if (!dropOldSale) {
          throw conflict('INVALID_SALE_PRICE', 'The sale price must be lower than the regular selling price. Change or end the sale first.');
        }
      }
      // Orders already taken beyond stock must be covered before backorders can stop.
      if (fields.allowBackorder === false && current.reservedQuantity > current.stockQuantity) {
        throw conflict(
          'BACKORDERS_OPEN',
          `Open orders need ${current.reservedQuantity - current.stockQuantity} more units than are in stock. Add that stock before turning backorders off.`,
          { stockQuantity: current.stockQuantity, reservedQuantity: current.reservedQuantity }
        );
      }
      // The delivery charge mode and amount go together: another mode clears the amount, Custom needs one.
      if (fields.deliveryChargeMode !== undefined || fields.deliveryChargePaise !== undefined) {
        const mode = fields.deliveryChargeMode ?? current.deliveryChargeMode;
        const amount = fields.deliveryChargePaise !== undefined ? fields.deliveryChargePaise : current.deliveryChargePaise;
        if (mode === 'CUSTOM' && amount === null) {
          throw new AppError(400, 'VALIDATION_ERROR', 'Enter the custom delivery charge.', [
            { field: 'deliveryChargePaise', message: 'Enter the delivery charge for "Custom"' },
          ]);
        }
        fields.deliveryChargePaise = mode === 'CUSTOM' ? amount : null;
      }
      await tx.product.update({ where: { id }, data: dropOldSale ? { ...fields, salePricePaise: null, saleStartsAt: null, saleEndsAt: null } : fields });
      if (images !== undefined) {
        await tx.productImage.deleteMany({ where: { productId: id } });
        await tx.productImage.createMany({
          data: imageRows(images).map((image) => ({ ...image, productId: id })),
        });
      }
    });
  } catch (error) {
    return translateUniqueViolation(error);
  }

  return getProduct(id);
}

/**
 * Changes stock on hand by a signed amount and records why. This is the ONLY way to change
 * stockQuantity by hand. The write refuses to take stock below what open orders have
 * reserved, so an adjustment can never leave an order without the units it was promised.
 * A backorderable product is already promised more than it holds, so for it only stock
 * below zero is refused. The check is part of the UPDATE, so it holds even when orders
 * arrive at the same moment.
 */
export async function adjustInventory(
  id: string,
  body: InventoryAdjustmentBody,
  admin: AdminContext
): Promise<AdminProduct> {
  await prisma.$transaction(async (tx) => {
    const updatedRows = await tx.$executeRaw`
      UPDATE "Product"
      SET "stockQuantity" = "stockQuantity" + ${body.quantityDelta}::int, "updatedAt" = NOW()
      WHERE "id" = ${id}
        AND "kind" = 'STANDARD'
        AND "stockQuantity" + ${body.quantityDelta}::int >= CASE WHEN "allowBackorder" THEN 0 ELSE "reservedQuantity" END
    `;

    if (updatedRows !== 1) {
      const product = await tx.product.findUnique({
        where: { id },
        select: { stockQuantity: true, reservedQuantity: true, kind: true, allowBackorder: true },
      });
      if (!product) {
        throw notFound('PRODUCT_NOT_FOUND', 'This product does not exist.');
      }
      if (product.kind === 'COMBO') throw conflict('COMBO_STOCK_MANAGED','Combo stock comes from its component products. Adjust those products instead.');
      if (product.allowBackorder) {
        throw conflict('ADJUSTMENT_BELOW_ZERO', `Stock cannot go below zero: only ${product.stockQuantity} units are on hand.`, {
          stockQuantity: product.stockQuantity,
          reservedQuantity: product.reservedQuantity,
          requestedDelta: body.quantityDelta,
          lowestAllowedDelta: -product.stockQuantity,
        });
      }
      const available = product.stockQuantity - product.reservedQuantity;
      throw conflict(
        'ADJUSTMENT_BELOW_RESERVED',
        `Stock cannot go below the ${product.reservedQuantity} units already reserved by open orders.`,
        {
          stockQuantity: product.stockQuantity,
          reservedQuantity: product.reservedQuantity,
          requestedDelta: body.quantityDelta,
          lowestAllowedDelta: -available,
        }
      );
    }

    await tx.inventoryTransaction.create({
      data: {
        productId: id,
        type: 'ADJUSTMENT',
        quantity: body.quantityDelta,
        note: body.note,
        adminUserId: admin.id,
      },
    });
  });

  return getProduct(id);
}

/** Every brand used by any product (inactive ones too), for the brand filter. */
export async function listBrands() {
  const rows = await prisma.product.findMany({
    where: { brand: { not: null } },
    distinct: ['brand'],
    select: { brand: true },
    orderBy: { brand: 'asc' },
  });
  return rows.map((row) => row.brand as string);
}
