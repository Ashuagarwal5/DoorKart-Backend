import { offerInclude, offerAvailability, offerDetails, readyUnits } from './product-offers.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { notFound } from '../../lib/errors.js';
import { currentPricePaise, saleStatus } from '../../lib/pricing.js';
import { descendantIds, loadCategoryNodes, loadCategoryPaths, withCategoryPath } from '../../lib/category-tree.js';
import { prisma } from '../../lib/prisma.js';
import type { ListProductsQuery } from './catalog.schemas.js';
import { readSettings, returnPolicy } from '../settings/settings.service.js';
import { productRatings, type ProductRating } from '../reviews/reviews.service.js';

/** Only what customers may see: nothing inactive, and no internal stock bookkeeping. */
const publicProductInclude = {
  ...offerInclude,
  category: { select: { id: true, name: true, slug: true, parent: { select: { id: true, name: true, slug: true } } } },
  images: { orderBy: { displayOrder: 'asc' }, select: { url: true, altText: true, mediaType: true } },
} satisfies Prisma.ProductInclude;

type ProductWithRelations = Prisma.ProductGetPayload<{ include: typeof publicProductInclude }>;

function toPublicProduct(product: ProductWithRelations, defaultReturnDays: number, rating: ProductRating | undefined) {
  // Never negative: a product without backorders keeps reservedQuantity <= stockQuantity,
  // and a backorderable one reports what may still be ordered.
  const availableQuantity = offerAvailability(product);
  // Below availableQuantity only while backorders are being taken: the rest wait for a restock.
  const readyQuantity = offerAvailability(product, readyUnits);

  return {
    ...offerDetails(product, true),
    id: product.id,
    name: product.name,
    slug: product.slug,
    description: product.description,
    sku: product.sku,
    brand: product.brand,
    mrpPaise: product.mrpPaise,
    // What the customer pays right now: the sale price while a sale runs.
    sellingPricePaise: currentPricePaise(product),
    regularPricePaise: product.sellingPricePaise,
    // Set only while a sale is running, so the app can show "Sale ends in ..." and count down.
    salePricePaise: saleStatus(product) === 'ACTIVE' ? product.salePricePaise : null,
    saleEndsAt: saleStatus(product) === 'ACTIVE' ? product.saleEndsAt : null,
    isFeatured: product.isFeatured,
    isNew: product.isNew,
    availableQuantity,
    readyQuantity,
    // The fewest pieces one order may contain (1 = no minimum), counted across all lines of this product.
    minOrderQuantity: product.minOrderQuantity,
    // Orderable only when at least the minimum can be bought: with a minimum of 3 and 2 left, it is out of stock.
    inStock: availableQuantity >= product.minOrderQuantity,
    // Orderable, but the shop restocks before it can deliver.
    isBackorder: availableQuantity > 0 && readyQuantity === 0,
    // What the customer is promised for this product today (each order line keeps its own copy at purchase).
    // Open-box delivery is not shown until the doorstep check exists (Phase D).
    policy: {
      delivery: {
        mode: product.deliveryChargeMode,
        chargePaise: product.deliveryChargeMode === 'CUSTOM' ? product.deliveryChargePaise : null,
      },
      returnable: product.isReturnable,
      returnDays: product.isReturnable ? (product.returnWindowDays ?? defaultReturnDays) : null,
    },
    // From the reviews shown on the product page; null when there are none or reviews are switched off.
    rating: rating ?? null,
    category: product.category,
    images: product.images,
  };
}

// Price sorts are not here: the price a customer pays depends on the clock (see findByPrice).
const ORDER_BY: Record<'newest' | 'name_asc', Prisma.ProductOrderByWithRelationInput[]> = {
  newest: [{ createdAt: 'desc' }, { id: 'asc' }],
  name_asc: [{ name: 'asc' }, { id: 'asc' }],
};

/** Keeps products whose price right now (the sale price while a sale runs) is within the range. */
function priceRange(minPrice: number | undefined, maxPrice: number | undefined, now: Date): Prisma.ProductWhereInput {
  const range = {
    ...(minPrice === undefined ? {} : { gte: minPrice }),
    ...(maxPrice === undefined ? {} : { lte: maxPrice }),
  };
  return {
    OR: [
      { salePricePaise: range, saleStartsAt: { lte: now }, saleEndsAt: { gt: now } },
      {
        sellingPricePaise: range,
        // No sale running: none set, not started yet, or already over.
        OR: [{ salePricePaise: null }, { saleStartsAt: { gt: now } }, { saleEndsAt: { lte: now } }],
      },
    ],
  };
}

/**
 * One page sorted by the price a customer pays now. That price is not a column, so the order is
 * worked out here: a shop's catalogue is small, and only the prices are read for every match.
 */
async function findByPrice(where: Prisma.ProductWhereInput, direction: 'price_asc' | 'price_desc', skip: number, take: number, now: Date) {
  const rows = await prisma.product.findMany({
    where,
    select: { id: true, sellingPricePaise: true, salePricePaise: true, saleStartsAt: true, saleEndsAt: true },
  });
  const sign = direction === 'price_asc' ? 1 : -1;
  const pageIds = rows
    .map((row) => ({ id: row.id, price: currentPricePaise(row, now) }))
    .sort((a, b) => sign * (a.price - b.price) || (a.id < b.id ? -1 : 1))
    .slice(skip, skip + take)
    .map((row) => row.id);
  const found = await prisma.product.findMany({ where: { id: { in: pageIds } }, include: publicProductInclude });
  return pageIds.flatMap((id) => found.filter((product) => product.id === id));
}

const activeProductWhere = {
  isActive: true,
  category: { isActive: true },
} satisfies Prisma.ProductWhereInput;

export async function listCategories() {
  return prisma.category.findMany({
    where: { isActive: true },
    orderBy: [{ displayOrder: 'asc' }, { name: 'asc' }],
    select: {
      id: true,
      name: true,
      slug: true,
      description: true,
      imageUrl: true,
      displayOrder: true,
      parentId: true,
    },
  });
}

/** Distinct brand names of products customers can see, for a brand filter. */
export async function listBrands() {
  const rows = await prisma.product.findMany({
    where: { ...activeProductWhere, brand: { not: null } },
    distinct: ['brand'],
    select: { brand: true },
    orderBy: { brand: 'asc' },
  });
  return rows.map((row) => row.brand as string);
}

export async function listProducts(query: ListProductsQuery) {
  // A category also lists the products of every subcategory below it, at any depth.
  let categoryIds: string[] | undefined;
  if (query.category) {
    const root = await prisma.category.findUnique({ where: { slug: query.category }, select: { id: true } });
    categoryIds = root ? descendantIds(root.id, await loadCategoryNodes()) : [];
  }
  const now = new Date();
  const where: Prisma.ProductWhereInput = {
    ...activeProductWhere,
    ...(categoryIds ? { category: { isActive: true, id: { in: categoryIds } } } : {}),
    ...(query.brand ? { brand: { equals: query.brand, mode: 'insensitive' as const } } : {}),
    ...(query.ids ? { id: { in: query.ids } } : {}),
    // Under AND, so it cannot collide with the search below, which also needs an OR.
    ...(query.minPrice === undefined && query.maxPrice === undefined
      ? {}
      : { AND: [priceRange(query.minPrice, query.maxPrice, now)] }),
    // Available = on hand minus reserved by open orders, compared column to column in the database.

    ...(query.featured === undefined ? {} : { isFeatured: query.featured }),
    ...(query.new === undefined ? {} : { isNew: query.new }),
    ...(query.search
      ? {
          OR: [
            { name: { contains: query.search, mode: 'insensitive' } },
            { description: { contains: query.search, mode: 'insensitive' } },
            { brand: { contains: query.search, mode: 'insensitive' } },
          ],
        }
      : {}),
  };

  if (query.inStock) {
    const rows = await prisma.$queryRaw<{id:string}[]>`
      SELECT p."id" FROM "Product" p WHERE
      (p."kind" = 'STANDARD' AND (p."allowBackorder" OR p."stockQuantity" - p."reservedQuantity" >= p."minOrderQuantity")) OR
      (p."kind" = 'COMBO' AND (SELECT count(*) FROM "ComboComponent" c WHERE c."comboId" = p."id") >= 2
       AND NOT EXISTS (SELECT 1 FROM "ComboComponent" c JOIN "Product" b ON b."id" = c."productId" JOIN "Category" cat ON cat."id" = b."categoryId"
         WHERE c."comboId" = p."id" AND (b."kind" <> 'STANDARD' OR NOT b."isActive" OR NOT cat."isActive" OR (NOT b."allowBackorder" AND b."stockQuantity" - b."reservedQuantity" < c."quantity" * p."minOrderQuantity"))))
    `;
    const availableIds = rows.map(r => r.id);
    where.id = {in: availableIds.filter(id => !query.ids || query.ids.includes(id))};
  }
  const skip = (query.page - 1) * query.limit;
  const [total, products] = await Promise.all([
    prisma.product.count({ where }),
    query.sort === 'price_asc' || query.sort === 'price_desc'
      ? findByPrice(where, query.sort, skip, query.limit, now)
      : prisma.product.findMany({
          where,
          include: publicProductInclude,
          // Every order ends with `id`, so ties never make pages overlap or skip rows.
          orderBy: ORDER_BY[query.sort],
          skip,
          take: query.limit,
        }),
  ]);

  const paths = await loadCategoryPaths();
  const defaultReturnDays = returnPolicy(await readSettings()).windowDays;
  const ratings = await productRatings(products.map((product) => product.id));
  return {
    items: products.map((product) => withCategoryPath(toPublicProduct(product, defaultReturnDays, ratings.get(product.id)), paths)),
    pagination: {
      page: query.page,
      limit: query.limit,
      total,
      totalPages: Math.ceil(total / query.limit),
    },
  };
}

/** `identifier` is the product slug (preferred, stable in links) or its id. */
export async function getProduct(identifier: string) {
  const product = await prisma.product.findFirst({
    where: { ...activeProductWhere, OR: [{ slug: identifier }, { id: identifier }] },
    include: publicProductInclude,
  });

  if (!product) {
    throw notFound('PRODUCT_NOT_FOUND', 'This product does not exist or is no longer available.');
  }
  const ratings = await productRatings([product.id]);
  return withCategoryPath(toPublicProduct(product, returnPolicy(await readSettings()).windowDays, ratings.get(product.id)), await loadCategoryPaths());
}

export async function listDeliveryAreas() {
  const areas = await prisma.deliveryArea.findMany({
    where: { isActive: true },
    orderBy: { name: 'asc' },
    select: {
      id: true,
      name: true,
      pincode: true,
      deliveryChargePaise: true,
      minimumOrderPaise: true,
      freeDeliveryThresholdPaise: true,
      maxDeliveryRadiusKm: true,
      pincodes: { select: { pincode: true }, orderBy: { createdAt: 'asc' } },
    },
  });
  return areas.map(({ pincodes, pincode, ...area }) => {
    // The list, or (an area saved before lists existed) its single pincode. `pincode` stays the first, for older apps.
    const list = pincodes.length > 0 ? pincodes.map((row) => row.pincode) : pincode ? [pincode] : [];
    return { ...area, pincode: list[0] ?? null, pincodes: list };
  });
}
