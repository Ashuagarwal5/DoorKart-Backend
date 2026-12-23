import { randomUUID } from 'node:crypto';

import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';

import { saveMedia } from '../src/modules/media/media-storage.js';
import { HOME_SECTIONS, MAX_COLLECTIONS, MAX_ROWS, type HomePageContent } from '../src/modules/home-page/home-page.schemas.js';
import { app, createTestAdmin, prisma, resetDatabase, seedFixtures, signIn, type AdminAgent, type Fixtures } from './helpers.js';

const adminPath = '/api/v1/admin/home-page';
let fixtures: Fixtures;
let admin: AdminAgent;

const publicPage = async () => (await request(app).get('/api/v1/home-page')).body.data;
const save = (version: number, content: unknown) => admin.put(adminPath).send({ version, content });
const picture = () => saveMedia(Buffer.from('x'), { kind: 'IMAGE', extension: 'jpg' });

function content(change: Partial<HomePageContent> = {}): HomePageContent {
  const { stationery, toys } = fixtures.categories;
  return {
    banner: {
      heading: 'Back to school',
      text: 'Everything for the new term.',
      primaryButton: { label: 'Shop stationery', target: 'CATEGORY', categoryId: stationery.id },
      secondaryButton: { label: 'See everything', target: 'SHOP', categoryId: null },
      image: null,
    },
    collections: { title: 'Shop by occasion', text: '', items: [{ categoryId: toys.id, title: 'Birthdays', text: 'Toys they will love.', imageUrl: null }] },
    rows: [{ categoryId: stationery.id, title: 'Desk corner', text: '' }],
    sections: HOME_SECTIONS.map((key) => ({ key, visible: key !== 'STORY' })).reverse(),
    ...change,
  };
}

beforeEach(async () => {
  await resetDatabase();
  fixtures = await seedFixtures();
  await createTestAdmin();
  admin = await signIn();
});

describe('who may use it', () => {
  it('is readable by anyone and editable by shop staff only', async () => {
    expect((await request(app).get('/api/v1/home-page')).status).toBe(200);
    expect((await request(app).get(adminPath)).status).toBe(401);
    expect((await request(app).put(adminPath).send({ version: 0, content: content() })).status).toBe(401);
    await createTestAdmin({ email: 'rider@example.test', role: 'RIDER' });
    const rider = await signIn('rider@example.test');
    expect((await rider.get(adminPath)).status).toBe(403);
    expect((await rider.put(adminPath).send({ version: 0, content: content() })).status).toBe(403);
    expect(await prisma.homePage.count()).toBe(0);
  });
});

describe('before anything is saved', () => {
  it('tells the website to show its standard page', async () => {
    expect(await publicPage()).toEqual({ content: null, updatedAt: null });
  });

  it('gives the editor the standard page, with only the categories this shop has', async () => {
    const perfumes = await prisma.category.create({ data: { name: 'Perfumes', slug: 'perfumes', description: 'Scents we like.' } });
    await prisma.category.create({ data: { name: 'Baby', slug: 'baby-shower-decor', isActive: false } });
    const { data } = (await admin.get(adminPath)).body;
    expect(data).toMatchObject({ version: 0, content: null, updatedAt: null, updatedBy: null });
    expect(data.standard.banner.heading).toBe('Discover little things that make life better.');
    expect(data.standard.collections.items).toEqual([]);
    expect(data.standard.rows).toEqual([{ categoryId: perfumes.id, title: 'Fragrance corner', text: 'Scents we like.' }]);
    expect(data.standard.sections.map((section: { key: string }) => section.key)).toEqual([...HOME_SECTIONS]);
    // The starting point can be saved as it is.
    expect((await save(0, data.standard)).status).toBe(200);
  });
});

describe('saving', () => {
  it('shows the website what was saved, with categories by slug and sections in the chosen order', async () => {
    const url = await picture();
    const chosen = content();
    chosen.banner.image = { url, altText: 'Pencils and notebooks' };
    const saved = await save(0, chosen);
    expect(saved.status).toBe(200);
    expect(saved.body.data).toMatchObject({ version: 1, content: chosen, updatedBy: 'Test Admin' });

    const page = await publicPage();
    expect(page.updatedAt).toBe(saved.body.data.updatedAt);
    expect(page.content.banner).toEqual({
      heading: 'Back to school',
      text: 'Everything for the new term.',
      primaryButton: { label: 'Shop stationery', target: 'CATEGORY', categorySlug: 'stationery' },
      secondaryButton: { label: 'See everything', target: 'SHOP', categorySlug: null },
      image: { url, altText: 'Pencils and notebooks' },
    });
    expect(page.content.collections.items).toEqual([{ categorySlug: 'toys', title: 'Birthdays', text: 'Toys they will love.', imageUrl: null }]);
    expect(page.content.rows).toEqual([{ categorySlug: 'stationery', title: 'Desk corner', text: '' }]);
    expect(page.content.sections).toEqual(chosen.sections);
    // Nothing about the staff goes to the public.
    expect(JSON.stringify(page)).not.toContain('Test Admin');
  });

  it('puts the standard page back, and can be changed again after that', async () => {
    await save(0, content());
    const reset = await save(1, null);
    expect(reset.body.data).toMatchObject({ version: 2, content: null });
    expect(await publicPage()).toEqual({ content: null, updatedAt: null });
    expect((await save(2, content())).body.data.version).toBe(3);
  });

  it('refuses a save from an editor that is out of date, also when two save at once', async () => {
    await save(0, content());
    const stale = await save(0, null);
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('HOME_PAGE_CHANGED');
    expect((await save(7, null)).status).toBe(409);
    const both = await Promise.all([save(1, content()), save(1, null)]);
    expect(both.map((response) => response.status).sort()).toEqual([200, 409]);
    expect((await prisma.homePage.findUniqueOrThrow({ where: { id: 'home' } })).version).toBe(2);
  });

  it('keeps exactly one page when the first two saves arrive together', async () => {
    const both = await Promise.all([save(0, content()), save(0, content())]);
    expect(both.map((response) => response.status).sort()).toEqual([200, 409]);
    expect(await prisma.homePage.count()).toBe(1);
  });
});

describe('what is refused', () => {
  const refused = async (change: Partial<HomePageContent> | Record<string, unknown>) => {
    const response = await save(0, { ...content(), ...change });
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('VALIDATION_ERROR');
    return JSON.stringify(response.body.error.details);
  };

  it('blank or overlong words, unknown fields and typed web addresses', async () => {
    const { banner } = content();
    await refused({ banner: { ...banner, heading: '   ' } });
    await refused({ banner: { ...banner, heading: 'x'.repeat(81) } });
    await refused({ banner: { ...banner, script: 'x' } });
    await refused({ banner: { ...banner, primaryButton: { label: 'Go', target: 'https://example.test', categoryId: null } } });
    await refused({ banner: { ...banner, primaryButton: { label: 'Go', target: 'CATEGORY', categoryId: null } } });
    await refused({ banner: { ...banner, primaryButton: { label: 'Go', target: 'SHOP', categoryId: fixtures.categories.toys.id } } });
    expect(await prisma.homePage.count()).toBe(0);
  });

  it('pictures that were not uploaded here, are missing, or are videos', async () => {
    const { banner } = content();
    const video = await saveMedia(Buffer.from('x'), { kind: 'VIDEO', extension: 'mp4' });
    for (const url of ['https://example.test/a.jpg', '/uploads/../secret.jpg', `/uploads/${randomUUID()}.jpg`, video]) {
      expect(await refused({ banner: { ...banner, image: { url, altText: '' } } })).toContain('banner.image.url');
    }
  });

  it('unknown or repeated categories, and too many of them', async () => {
    const row = { categoryId: fixtures.categories.toys.id, title: 'Toys', text: '' };
    expect(await refused({ rows: [{ ...row, categoryId: 'nope' }] })).toContain('content.rows.0.categoryId');
    await refused({ rows: [row, row] });
    await refused({ rows: Array.from({ length: MAX_ROWS + 1 }, (_, index) => ({ ...row, categoryId: `c${index}` })) });
    const items = Array.from({ length: MAX_COLLECTIONS + 1 }, (_, index) => ({ ...row, categoryId: `c${index}`, imageUrl: null }));
    await refused({ collections: { title: 'All', text: '', items } });
  });

  it('a section list with one missing, repeated or unknown', async () => {
    const { sections } = content();
    await refused({ sections: sections.slice(1) });
    await refused({ sections: [...sections.slice(1), sections[1]] });
    await refused({ sections: [...sections.slice(1), { key: 'POPUP', visible: true }] });
  });
});

describe('later changes in the shop', () => {
  it('leaves out switched-off categories without losing them, and follows a renamed address', async () => {
    const { stationery, toys } = fixtures.categories;
    const chosen = content();
    chosen.banner.secondaryButton = { label: 'Toys', target: 'CATEGORY', categoryId: toys.id };
    await save(0, chosen);
    await prisma.category.updateMany({ where: { id: { in: [stationery.id, toys.id] } }, data: { isActive: false } });
    const off = (await publicPage()).content;
    expect(off.banner.primaryButton).toEqual({ label: 'Shop stationery', target: 'SHOP', categorySlug: null });
    expect(off.banner.secondaryButton).toBeNull();
    expect(off.collections.items).toEqual([]);
    expect(off.rows).toEqual([]);

    await prisma.category.update({ where: { id: toys.id }, data: { isActive: true, slug: 'toys-and-games' } });
    const on = (await publicPage()).content;
    expect(on.collections.items[0].categorySlug).toBe('toys-and-games');
    expect(on.banner.secondaryButton.categorySlug).toBe('toys-and-games');
  });

  it('keeps the saved page when the website gains or loses a section', async () => {
    const chosen = content();
    await save(0, chosen);
    const [, second, ...others] = chosen.sections;
    const older = { ...chosen, sections: [second!, { key: 'GONE', visible: true }, ...others] };
    await prisma.homePage.update({ where: { id: 'home' }, data: { content: older } });
    const { sections, banner } = (await publicPage()).content;
    expect(banner.heading).toBe('Back to school');
    expect(sections).toEqual([second, ...others, { key: chosen.sections[0]!.key, visible: true }]);
  });

  it('falls back to the standard page when the stored page cannot be read', async () => {
    await prisma.homePage.create({ data: { id: 'home', content: { banner: 'broken' } } });
    expect(await publicPage()).toEqual({ content: null, updatedAt: null });
    expect((await admin.get(adminPath)).body.data).toMatchObject({ version: 1, content: null });
  });
});
