import { Prisma } from '../../generated/prisma/client.js';
import { AppError, conflict } from '../../lib/errors.js';
import { prisma } from '../../lib/prisma.js';
import type { AdminContext } from '../admin/auth/session.js';
import { uploadedFileExists } from '../media/media-storage.js';
import { HOME_SECTIONS, homePageContentSchema, type HomePageContent, type SaveHomePageBody } from './home-page.schemas.js';

/** There is one home page, so one row. */
const ID = 'home';

/**
 * The website's standard home page, as the editor's starting point. The website keeps its own copy and shows that
 * while nothing is saved; categories are named by slug here because ids differ between databases.
 */
const STANDARD = {
  banner: {
    heading: 'Discover little things that make life better.',
    text: 'Stationery, gifts, toys, sports, decoration and fragrances from the DoorKart shop. Pay in cash when your order arrives.',
    primaryButton: { label: 'Shop now', target: 'SHOP', categoryId: null },
    secondaryButton: { label: 'Explore collections', target: 'CATEGORIES', categoryId: null },
    image: null,
  },
  collections: {
    title: 'Shop by occasion',
    text: 'Decoration for the days you celebrate.',
    items: [
      { slug: 'wedding-festive-decor', title: 'Wedding & festive decoration', text: 'Diyas, lights, backdrops and entrance sets.' },
      { slug: 'party-lights-props', title: 'Party lights & props', text: 'Fairy lights, disco balls, balloons and more.' },
      { slug: 'baby-shower-decor', title: 'Baby shower', text: 'Welcome-home and baby shower decoration.' },
    ],
  },
  rows: [{ slug: 'perfumes', title: 'Fragrance corner', text: 'Deodorants, perfumes and attars.' }],
} as const;

async function standardContent(): Promise<HomePageContent> {
  const slugs = [...STANDARD.collections.items, ...STANDARD.rows].map((entry) => entry.slug as string);
  const found = await prisma.category.findMany({
    where: { slug: { in: slugs }, isActive: true },
    select: { id: true, slug: true, description: true },
  });
  const bySlug = new Map(found.map((category) => [category.slug, category]));
  return {
    banner: { ...STANDARD.banner },
    collections: {
      title: STANDARD.collections.title,
      text: STANDARD.collections.text,
      items: STANDARD.collections.items.flatMap(({ slug, title, text }) => {
        const category = bySlug.get(slug);
        return category ? [{ categoryId: category.id, title, text, imageUrl: null }] : [];
      }),
    },
    rows: STANDARD.rows.flatMap(({ slug, title, text }) => {
      const category = bySlug.get(slug);
      return category ? [{ categoryId: category.id, title, text: (category.description || text).slice(0, 160) }] : [];
    }),
    sections: HOME_SECTIONS.map((key) => ({ key, visible: true })),
  };
}

/**
 * Saved content, checked again on the way out. A section added to the website after the page was saved joins at the
 * end, and one that no longer exists is dropped, so an update never loses what the shop chose.
 */
function readContent(stored: Prisma.JsonValue | null | undefined): HomePageContent | null {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return null;
  const listed = Array.isArray(stored['sections']) ? (stored['sections'] as { key?: unknown }[]) : [];
  const known = listed.filter((section) => (HOME_SECTIONS as readonly unknown[]).includes(section?.key));
  const missing = HOME_SECTIONS.filter((key) => !known.some((section) => section.key === key)).map((key) => ({ key, visible: true }));
  const parsed = homePageContentSchema.safeParse({ ...stored, sections: [...known, ...missing] });
  return parsed.success ? parsed.data : null;
}

const findPage = () => prisma.homePage.findUnique({ where: { id: ID } });

/** For the editor: what is saved (null: nothing), and the standard page to start from. */
export async function getHomePageForAdmin() {
  const [page, standard] = await Promise.all([findPage(), standardContent()]);
  const editor = page?.updatedByAdminId
    ? await prisma.adminUser.findUnique({ where: { id: page.updatedByAdminId }, select: { name: true } })
    : null;
  return {
    version: page?.version ?? 0,
    content: readContent(page?.content),
    standard,
    updatedAt: page?.updatedAt ?? null,
    updatedBy: editor?.name ?? null,
  };
}

const invalid = (field: string, message: string) => new AppError(400, 'VALIDATION_ERROR', message, [{ field, message }]);

/** Every category must exist (a switched-off one is allowed: the website skips it) and every picture must be on disk. */
async function assertUsable(content: HomePageContent) {
  const { banner, collections, rows } = content;
  const categories: [string, string | null | undefined][] = [
    ['content.banner.primaryButton.categoryId', banner.primaryButton.categoryId],
    ['content.banner.secondaryButton.categoryId', banner.secondaryButton?.categoryId],
    ...collections.items.map((item, index): [string, string] => [`content.collections.items.${index}.categoryId`, item.categoryId]),
    ...rows.map((row, index): [string, string] => [`content.rows.${index}.categoryId`, row.categoryId]),
  ];
  const ids = [...new Set(categories.flatMap(([, id]) => (id ? [id] : [])))];
  const existing = new Set((await prisma.category.findMany({ where: { id: { in: ids } }, select: { id: true } })).map((row) => row.id));
  const unknown = categories.find(([, id]) => id && !existing.has(id));
  if (unknown) throw invalid(unknown[0], 'This category no longer exists. Choose another one.');

  const pictures: [string, string | null | undefined][] = [
    ['content.banner.image.url', banner.image?.url],
    ...collections.items.map((item, index): [string, string | null] => [`content.collections.items.${index}.imageUrl`, item.imageUrl]),
  ];
  for (const [field, url] of pictures) {
    if (url && !(await uploadedFileExists(url))) throw invalid(field, 'This picture could not be found. Upload it again.');
  }
}

const changedElsewhere = () =>
  conflict('HOME_PAGE_CHANGED', 'Someone else changed the home page while you were editing. Reload to see their version.');

export async function saveHomePage(body: SaveHomePageBody, admin: AdminContext) {
  if (body.content) await assertUsable(body.content);
  const data = { content: body.content ?? Prisma.DbNull, updatedByAdminId: admin.id };
  // The database decides, so of two saves at once only one can win: the first save only when there is no row yet,
  // a later one only while the version is still the one the editor was opened with.
  const saved =
    body.version === 0
      ? await prisma.homePage.createMany({ data: [{ id: ID, ...data }], skipDuplicates: true })
      : await prisma.homePage.updateMany({ where: { id: ID, version: body.version }, data: { ...data, version: { increment: 1 } } });
  if (saved.count === 0) throw changedElsewhere();
  return getHomePageForAdmin();
}

/**
 * For the website. `content: null` means "show your standard page". Categories are given by slug, and anything that
 * points at a switched-off category is left out, so the website never links to a page that is not there.
 */
export async function getPublicHomePage() {
  const page = await findPage();
  const content = readContent(page?.content);
  if (!page || !content) return { content: null, updatedAt: null };

  const { banner, collections, rows, sections } = content;
  const ids = [banner.primaryButton, banner.secondaryButton, ...collections.items, ...rows].flatMap((entry) => (entry?.categoryId ? [entry.categoryId] : []));
  const active = await prisma.category.findMany({ where: { id: { in: ids }, isActive: true }, select: { id: true, slug: true } });
  const slugOf = new Map(active.map((category) => [category.id, category.slug]));

  const button = ({ label, target, categoryId }: HomePageContent['banner']['primaryButton']) => ({
    label,
    target,
    categorySlug: categoryId ? (slugOf.get(categoryId) ?? null) : null,
  });
  const isDead = (link: ReturnType<typeof button>) => link.target === 'CATEGORY' && !link.categorySlug;
  const primary = button(banner.primaryButton);
  const secondary = banner.secondaryButton ? button(banner.secondaryButton) : null;

  return {
    content: {
      banner: {
        heading: banner.heading,
        text: banner.text,
        // The main button always leads somewhere: to the whole shop while its category is switched off.
        primaryButton: isDead(primary) ? { ...primary, target: 'SHOP' as const } : primary,
        secondaryButton: secondary && !isDead(secondary) ? secondary : null,
        image: banner.image,
      },
      collections: {
        title: collections.title,
        text: collections.text,
        items: collections.items.flatMap(({ categoryId, title, text, imageUrl }) => {
          const categorySlug = slugOf.get(categoryId);
          return categorySlug ? [{ categorySlug, title, text, imageUrl }] : [];
        }),
      },
      rows: rows.flatMap(({ categoryId, title, text }) => {
        const categorySlug = slugOf.get(categoryId);
        return categorySlug ? [{ categorySlug, title, text }] : [];
      }),
      sections,
    },
    updatedAt: page.updatedAt,
  };
}
