import { z } from 'zod';

import { STORED_FILE_NAME, UPLOAD_URL_PREFIX } from '../media/media-types.js';

/**
 * The parts of the website's home page below the banner, in the website's standard order. The banner is always
 * first and always shown, so it is not in this list.
 */
export const HOME_SECTIONS = ['PROMISES', 'CATEGORIES', 'PICKS', 'COLLECTIONS', 'ROWS', 'BUDGET', 'STORY', 'CONTACT'] as const;
export type HomeSection = (typeof HOME_SECTIONS)[number];

/** Where a banner button may lead: pages the website has, or one of the shop's categories. Never a typed address. */
export const BUTTON_TARGETS = ['SHOP', 'CATEGORIES', 'ABOUT', 'CONTACT', 'CATEGORY'] as const;

export const MAX_COLLECTIONS = 6;
export const MAX_ROWS = 4;

const line = (max: number) => z.string().trim().min(1).max(max);
/** May be left blank; stored as an empty string. */
const optionalLine = (max: number) => z.string().trim().max(max);
const categoryId = z.string().trim().min(1).max(100);

/** A picture uploaded here. The website shows no pictures from other sites, and a video cannot be a banner. */
const uploadedPicture = z
  .string()
  .max(200)
  .refine((value) => {
    const name = value.startsWith(UPLOAD_URL_PREFIX) ? value.slice(UPLOAD_URL_PREFIX.length) : '';
    return STORED_FILE_NAME.test(name) && !/\.(mp4|mov|webm)$/.test(name);
  }, 'Upload a picture (JPG, PNG, WebP or GIF)');

const buttonSchema = z
  .strictObject({ label: line(30), target: z.enum(BUTTON_TARGETS), categoryId: categoryId.nullable() })
  .refine((button) => (button.target === 'CATEGORY') === (button.categoryId !== null), {
    path: ['categoryId'],
    message: 'Choose the category this button opens',
  });

const eachOnce = (values: readonly string[]) => new Set(values).size === values.length;

export const homePageContentSchema = z.strictObject({
  banner: z.strictObject({
    heading: line(80),
    text: optionalLine(240),
    primaryButton: buttonSchema,
    secondaryButton: buttonSchema.nullable(),
    /** Null: the banner shows the shop's first three categories instead. */
    image: z.strictObject({ url: uploadedPicture, altText: optionalLine(200) }).nullable(),
  }),
  collections: z.strictObject({
    title: line(60),
    text: optionalLine(160),
    items: z
      .array(z.strictObject({ categoryId, title: line(60), text: optionalLine(120), imageUrl: uploadedPicture.nullable() }))
      .max(MAX_COLLECTIONS)
      .refine((items) => eachOnce(items.map((item) => item.categoryId)), 'Each category can be used once'),
  }),
  rows: z
    .array(z.strictObject({ categoryId, title: line(60), text: optionalLine(160) }))
    .max(MAX_ROWS)
    .refine((rows) => eachOnce(rows.map((row) => row.categoryId)), 'Each category can be used once'),
  /** Every section exactly once, in the order the page shows them. */
  sections: z
    .array(z.strictObject({ key: z.enum(HOME_SECTIONS), visible: z.boolean() }))
    .length(HOME_SECTIONS.length)
    .refine((sections) => eachOnce(sections.map((section) => section.key)), 'Each section must be listed once'),
});

export type HomePageContent = z.infer<typeof homePageContentSchema>;

export const saveHomePageBodySchema = z.strictObject({
  /** The version the editor was opened with (0 when nothing was ever saved), so two people cannot overwrite each other. */
  version: z.number().int().min(0),
  /** Null puts the website's standard home page back. */
  content: homePageContentSchema.nullable(),
});

export type SaveHomePageBody = z.infer<typeof saveHomePageBodySchema>;
