import { prisma } from './prisma.js';

/** Deepest nesting allowed: Stationery > Colors > Wax Color is 3 levels. */
export const MAX_CATEGORY_DEPTH = 10;

export interface CategoryNode {
  id: string;
  parentId: string | null;
}

/** Every category as a lightweight node. A shop has hundreds at most, so this is cheap. */
export async function loadCategoryNodes(): Promise<CategoryNode[]> {
  return prisma.category.findMany({ select: { id: true, parentId: true } });
}

export function childrenIndex(nodes: CategoryNode[]): Map<string, string[]> {
  const index = new Map<string, string[]>();
  for (const node of nodes) {
    if (node.parentId !== null) {
      index.set(node.parentId, [...(index.get(node.parentId) ?? []), node.id]);
    }
  }
  return index;
}

/** The category itself and everything below it, at any depth. */
export function descendantIds(rootId: string, nodes: CategoryNode[]): string[] {
  const children = childrenIndex(nodes);
  const found: string[] = [];
  const seen = new Set<string>();
  const queue = [rootId];
  while (queue.length > 0) {
    const id = queue.shift() as string;
    if (seen.has(id)) continue;
    seen.add(id);
    found.push(id);
    queue.push(...(children.get(id) ?? []));
  }
  return found;
}

/** 1 for a top-level category, 2 for its child, and so on. */
export function depthOf(id: string, nodes: CategoryNode[]): number {
  const parentOf = new Map(nodes.map((node) => [node.id, node.parentId]));
  let depth = 1;
  let current = parentOf.get(id) ?? null;
  while (current !== null && depth <= MAX_CATEGORY_DEPTH + 1) {
    depth += 1;
    current = parentOf.get(current) ?? null;
  }
  return depth;
}

/** Levels in the subtree below (and including) a category: 1 for a leaf. */
export function subtreeHeight(id: string, nodes: CategoryNode[]): number {
  const children = childrenIndex(nodes);
  const walk = (current: string, guard: number): number =>
    guard > MAX_CATEGORY_DEPTH + 1 ? guard : 1 + Math.max(0, ...(children.get(current) ?? []).map((child) => walk(child, guard + 1)));
  return walk(id, 1);
}

/** Names from the top level down to each category: Stationery > Colors > Wax Color. */
export async function loadCategoryPaths(): Promise<Map<string, string[]>> {
  const rows = await prisma.category.findMany({ select: { id: true, name: true, parentId: true } });
  const byId = new Map(rows.map((row) => [row.id, row]));
  const paths = new Map<string, string[]>();
  for (const row of rows) {
    const path = [row.name];
    let parent = row.parentId ? byId.get(row.parentId) : undefined;
    let guard = 0;
    while (parent && guard < 50) {
      path.unshift(parent.name);
      parent = parent.parentId ? byId.get(parent.parentId) : undefined;
      guard += 1;
    }
    paths.set(row.id, path);
  }
  return paths;
}

/** Adds the full path to the `category` of a product that is about to be sent out. */
export function withCategoryPath<T extends { category: { id: string; name: string } }>(product: T, paths: Map<string, string[]>) {
  return { ...product, category: { ...product.category, path: paths.get(product.category.id) ?? [product.category.name] } };
}
