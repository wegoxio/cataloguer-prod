/* eslint-disable no-console */
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { NestFactory } from '@nestjs/core';
import { EntityManager, MikroORM } from '@mikro-orm/postgresql';
import ExcelJS = require('exceljs');
import { AppModule } from '../app.module';
import { CatalogueRevalidationService } from '../common/catalogue-revalidation/catalogue-revalidation.service';
import { InventoryStockService } from '../modules/inventory/ledger/inventory-stock.service';
import { slugify } from '../modules/imports/appliers/products.applier';

type Mode = 'plan' | 'execute';
type MatrixRow = {
  excelRow: number;
  platformId: string | null;
  name: string;
  description: string | null;
  categories: string[];
  price: number | null;
  salePrice: number | null;
  stock: number;
  sku: string | null;
  manufacturerCode: string | null;
};
type Product = {
  id: string;
  name: string;
  sku: string | null;
  manufacturer_code: string | null;
  status: string;
  archived_at: Date | null;
  removed_at: Date | null;
};
type Category = { id: string; name: string; slug: string; product_count: number };
type LiveState = {
  id: string;
  name: string;
  description: string | null;
  sku: string | null;
  manufacturer_code: string | null;
  price: string;
  sale_price: string | null;
  status: string;
  track_inventory: boolean;
  store_published: boolean;
  store_track_inventory: boolean;
  store_price: string | null;
  store_sale_price: string | null;
  stock: number;
  categories: string[];
};

const ORGANIZATION = 'DesignHof';
const EXPECTED_ROWS = 1030;
const CONFIRMATION = 'IMPORT_DESIGNHOF_MATRIX_2026_12_09';
const ORIGIN = 'designhof-authoritative-matrix-2026-12-09';

const clean = (value: unknown): string => String(value ?? '').replace(/\r\n/g, '\n').trim();
const nullable = (value: unknown): string | null => clean(value) || null;
const normalize = (value: string): string =>
  clean(value).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('es').replace(/\s+/g, ' ');
const numeric = (value: unknown, label: string, excelRow: number, nullableValue = false): number | null => {
  if (value === null || value === undefined || clean(value) === '') {
    if (nullableValue) return null;
    throw new Error(`Fila ${excelRow}: ${label} está vacío`);
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`Fila ${excelRow}: ${label} no es numérico`);
  return parsed;
};
const placeholders = (values: readonly unknown[]): string => {
  if (!values.length) throw new Error('Empty SQL list');
  return values.map(() => '?').join(',');
};

function parseArgs(argv: string[]) {
  const mode = (argv[0] ?? 'plan') as Mode;
  if (!['plan', 'execute'].includes(mode)) throw new Error(`Modo desconocido: ${mode}`);
  const flags = new Map<string, string>();
  for (let index = 1; index < argv.length; index += 1) {
    const key = argv[index];
    if (!key.startsWith('--') || !argv[index + 1]) throw new Error(`Argumento inválido: ${key}`);
    flags.set(key.slice(2), argv[++index]);
  }
  const workbook = path.resolve(flags.get('workbook') ?? '/tmp/designhof-catalogo-produccion-actualizado.xlsx');
  const reportDir = path.resolve(flags.get('report-dir') ?? '/tmp/designhof-matrix-import');
  const confirmation = flags.get('confirm') ?? '';
  if (mode === 'execute' && confirmation !== CONFIRMATION) throw new Error('La confirmación exacta es obligatoria');
  return { mode, workbook, reportDir };
}

async function readMatrix(file: string): Promise<MatrixRow[]> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(file);
  const sheet = workbook.getWorksheet('Productos');
  if (!sheet) throw new Error('El libro no contiene la hoja Productos');
  const columns = new Map<string, number>();
  sheet.getRow(1).eachCell((cell, index) => columns.set(clean(cell.value), index));
  const headers = {
    name: 'Nombre del producto',
    description: 'Descripción',
    categories: 'Categorías',
    price: 'Precio regular',
    salePrice: 'Precio de oferta',
    stock: 'Stock disponible',
    sku: 'SKU interno DesignHof',
    manufacturerCode: 'Código de proveedor',
    platformId: 'ID plataforma (no editar)',
  } as const;
  for (const header of Object.values(headers)) if (!columns.has(header)) throw new Error(`Falta la columna ${header}`);
  const rows: MatrixRow[] = [];
  for (let excelRow = 2; excelRow <= sheet.rowCount; excelRow += 1) {
    const source = sheet.getRow(excelRow);
    const value = (key: keyof typeof headers): unknown => {
      const raw = source.getCell(columns.get(headers[key])!).value;
      return raw && typeof raw === 'object' && 'result' in raw ? raw.result : raw;
    };
    if (!Object.keys(headers).some((key) => clean(value(key as keyof typeof headers)))) continue;
    const name = clean(value('name'));
    if (!name) throw new Error(`Fila ${excelRow}: falta el nombre`);
    const stock = numeric(value('stock'), 'Stock disponible', excelRow)!;
    if (!Number.isInteger(stock) || stock < 0) throw new Error(`Fila ${excelRow}: stock inválido ${stock}`);
    // A blank regular price means "leave the current base price unchanged".
    // It must not become zero: the approved matrix contains 13 legacy rows
    // whose real production prices are populated but whose cells are blank.
    const price = numeric(value('price'), 'Precio regular', excelRow, true);
    const salePrice = numeric(value('salePrice'), 'Precio de oferta', excelRow, true);
    if ((price !== null && price < 0) || (salePrice !== null && salePrice < 0)) throw new Error(`Fila ${excelRow}: precio negativo`);
    const categories = [...new Set(clean(value('categories')).split('|').map(clean).filter(Boolean))];
    rows.push({
      excelRow,
      platformId: nullable(value('platformId')),
      name,
      description: nullable(value('description')),
      categories,
      price,
      salePrice,
      stock,
      sku: nullable(value('sku')),
      manufacturerCode: nullable(value('manufacturerCode')),
    });
  }
  if (rows.length !== EXPECTED_ROWS) throw new Error(`Se esperaban ${EXPECTED_ROWS} filas y se encontraron ${rows.length}`);
  const ids = rows.map((row) => row.platformId).filter((id): id is string => Boolean(id));
  if (new Set(ids).size !== ids.length) throw new Error('El Excel contiene IDs de plataforma duplicados');
  const skus = rows.map((row) => row.sku).filter((sku): sku is string => Boolean(sku));
  if (new Set(skus).size !== skus.length) throw new Error('El Excel contiene SKU internos duplicados');
  return rows;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const startedAt = new Date();
  await mkdir(args.reportDir, { recursive: true });
  const reportPath = path.join(args.reportDir, `${startedAt.toISOString().replace(/[:.]/g, '-')}-${args.mode}.json`);
  const report: Record<string, unknown> = { status: 'PLANNING', mode: args.mode, startedAt, workbook: args.workbook };
  let app: Awaited<ReturnType<typeof NestFactory.createApplicationContext>> | undefined;
  try {
    const rows = await readMatrix(args.workbook);
    app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
    const orm = app.get(MikroORM);
    const em = orm.em.fork() as EntityManager;
    const stock = app.get(InventoryStockService);
    const organizations: Array<{ id: string; name: string }> = await em.execute(
      `select id,name from organizations where lower(name)=lower(?) and archived_at is null and removed_at is null`,
      [ORGANIZATION],
    );
    if (organizations.length !== 1) throw new Error(`Se esperaba una organización ${ORGANIZATION}; encontradas ${organizations.length}`);
    const organization = organizations[0];
    const stores: Array<{ id: string; name: string; slug: string }> = await em.execute(
      `select id,name,slug from stores where organization_id=?::uuid and archived_at is null order by id`,
      [organization.id],
    );
    if (stores.length !== 1) throw new Error(`Se esperaba una tienda activa de DesignHof; encontradas ${stores.length}`);
    const store = stores[0];
    const storeLocationId = await stock.storeLocationId(em, organization.id, store.id);
    const platformIds = rows.map((row) => row.platformId).filter((id): id is string => Boolean(id));
    const products = await em.execute<Product[]>(
      `select id,name,sku,manufacturer_code,status,archived_at,removed_at from products
        where organization_id=?::uuid and id in (${placeholders(platformIds)})`,
      [organization.id, ...platformIds],
    );
    const byId = new Map(products.map((product) => [product.id, product]));
    const missingIds = platformIds.filter((id) => !byId.has(id));
    if (missingIds.length) throw new Error(`IDs del Excel inexistentes en DesignHof: ${missingIds.join(', ')}`);

    const newRows = rows.filter((row) => !row.platformId);
    const resolvedNew = new Map<number, Product>();
    for (const row of newRows) {
      const candidates = await em.execute<Product[]>(
        `select id,name,sku,manufacturer_code,status,archived_at,removed_at from products
          where organization_id=?::uuid and removed_at is null
            and ((? is not null and sku=?) or (? is not null and upper(trim(manufacturer_code))=upper(trim(?))))`,
        [organization.id, row.sku, row.sku, row.manufacturerCode, row.manufacturerCode],
      );
      if (candidates.length > 1) throw new Error(`Fila ${row.excelRow}: varios candidatos para una fila sin ID`);
      if (candidates[0]) resolvedNew.set(row.excelRow, candidates[0]);
    }

    const existingCategories = await em.execute<Category[]>(
      `select c.id,c.name,c.slug,count(pc.product_id)::int product_count
         from categories c left join product_categories pc on pc.category_id=c.id
        where c.organization_id=?::uuid and c.archived_at is null and c.removed_at is null
        group by c.id,c.name,c.slug`,
      [organization.id],
    );
    const categoriesByNormalized = new Map<string, Category[]>();
    for (const category of existingCategories) {
      const key = normalize(category.name);
      categoriesByNormalized.set(key, [...(categoriesByNormalized.get(key) ?? []), category]);
    }
    const requestedNames = [...new Set(rows.flatMap((row) => row.categories))];
    const categoryByRequestedName = new Map<string, Category>();
    const categoryRenames: Array<{ id: string; from: string; to: string; slug: string }> = [];
    const categoryDisambiguations: Array<{ requested: string; selectedId: string; selectedSlug: string; productCount: number; candidates: number }> = [];
    for (const requested of requestedNames) {
      const candidates = categoriesByNormalized.get(normalize(requested)) ?? [];
      const exactCandidates = candidates.filter((candidate) => candidate.name === requested);
      const eligible = exactCandidates.length ? exactCandidates : candidates;
      const highestProductCount = Math.max(...eligible.map((candidate) => candidate.product_count));
      const dominantCandidates = eligible.filter((candidate) => candidate.product_count === highestProductCount);
      const selected = dominantCandidates.length === 1 ? dominantCandidates[0] : undefined;
      if (!selected) {
        throw new Error(
          `Categoría "${requested}": ${candidates.length} equivalencias normalizadas, ${exactCandidates.length} exactas y empate entre ${dominantCandidates.length} dominantes`,
        );
      }
      categoryByRequestedName.set(requested, selected);
      if (eligible.length > 1) {
        categoryDisambiguations.push({
          requested,
          selectedId: selected.id,
          selectedSlug: selected.slug,
          productCount: selected.product_count,
          candidates: eligible.length,
        });
      }
      if (selected.name !== requested) categoryRenames.push({ id: selected.id, from: selected.name, to: requested, slug: selected.slug });
    }

    const outsideStock = await em.execute<Array<{ product_id: string; quantity: number }>>(
      `select b.product_id,coalesce(sum(b.quantity),0)::int quantity from inventory_balances b
        where b.organization_id=?::uuid and b.product_id in (${placeholders(platformIds)})
          and b.location_id<>?::uuid and b.physical_condition='GOOD' and b.operational_state='AVAILABLE'
        group by b.product_id having sum(b.quantity)<>0`,
      [organization.id, ...platformIds, storeLocationId],
    );
    const updates = rows.filter((row) => row.platformId || resolvedNew.has(row.excelRow));
    const creates = rows.filter((row) => !row.platformId && !resolvedNew.has(row.excelRow));
    const targetIds = updates.map((row) => row.platformId ?? resolvedNew.get(row.excelRow)!.id);
    const liveStates = targetIds.length
      ? await em.execute<LiveState[]>(
          `select p.id,p.name,p.description,p.sku,p.manufacturer_code,p.price,p.sale_price,p.status,p.track_inventory,
                  coalesce(sp.published,false) store_published,coalesce(sp.track_inventory,false) store_track_inventory,
                  sp.price store_price,sp.sale_price store_sale_price,
                  coalesce((select sum(b.quantity) from inventory_balances b where b.organization_id=p.organization_id
                    and b.product_id=p.id and b.physical_condition='GOOD' and b.operational_state='AVAILABLE'),0)::int stock,
                  coalesce((select json_agg(c.name order by c.name) from product_categories pc
                    join categories c on c.id=pc.category_id where pc.product_id=p.id),'[]'::json) categories
             from products p left join store_products sp on sp.product_id=p.id and sp.store_id=?::uuid
            where p.organization_id=?::uuid and p.id in (${placeholders(targetIds)})`,
          [store.id, organization.id, ...targetIds],
        )
      : [];
    const liveById = new Map(liveStates.map((state) => [state.id, state]));
    const rowChanges = updates.filter((row) => {
      const id = row.platformId ?? resolvedNew.get(row.excelRow)!.id;
      const state = liveById.get(id);
      if (!state) return true;
      const expectedCategories = [...row.categories].sort((a, b) => a.localeCompare(b, 'es'));
      return state.name !== row.name || state.description !== row.description || state.sku !== row.sku ||
        state.manufacturer_code !== row.manufacturerCode || (row.price !== null && Number(state.price) !== row.price) ||
        (state.sale_price === null ? null : Number(state.sale_price)) !== row.salePrice || state.stock !== row.stock ||
        state.status !== 'PUBLISHED' || !state.track_inventory || !state.store_published || !state.store_track_inventory ||
        state.store_price !== null || state.store_sale_price !== null ||
        JSON.stringify([...state.categories].sort((a, b) => a.localeCompare(b, 'es'))) !== JSON.stringify(expectedCategories);
    });
    Object.assign(report, {
      organization,
      store,
      storeLocationId,
      summary: {
        rows: rows.length,
        matchedByPlatformId: platformIds.length,
        matchedPreviouslyCreatedNewRows: resolvedNew.size,
        updates: updates.length,
        creates: creates.length,
        rowsChanging: rowChanges.length + creates.length,
        rowsAlreadyExact: rows.length - rowChanges.length - creates.length,
        blankRegularPricesPreserved: rows.filter((row) => row.price === null).length,
        uncategorizedRowsKeptUncategorized: rows.filter((row) => row.categories.length === 0).length,
        untouchedProducts: (await em.execute<Array<{ n: number }>>(`select count(*)::int n from products where organization_id=?::uuid`, [organization.id]))[0].n - updates.length,
        categoryRenames: categoryRenames.length,
        productsWithAvailableStockOutsideStore: outsideStock.length,
      },
      creates: creates.map((row) => ({ excelRow: row.excelRow, name: row.name, sku: row.sku, manufacturerCode: row.manufacturerCode })),
      categoryRenames,
      categoryDisambiguations,
      outsideStock,
    });
    if (args.mode === 'plan') {
      report.status = 'PLANNED';
      return;
    }

    const touchedIds: string[] = [];
    await em.transactional(async (tem) => {
      await tem.execute(`select pg_advisory_xact_lock(hashtext(?))`, [`${ORIGIN}:${organization.id}`]);
      for (const rename of categoryRenames) {
        await tem.execute(`update categories set name=?,updated_at=now() where id=?::uuid and organization_id=?::uuid`, [rename.to, rename.id, organization.id]);
      }
      const allLocations: Array<{ id: string }> = await tem.execute(
        `select id from inventory_locations where organization_id=?::uuid order by id`,
        [organization.id],
      );
      for (const row of rows) {
        let productId = row.platformId ?? resolvedNew.get(row.excelRow)?.id ?? null;
        if (!productId) {
          if (row.price === null) throw new Error(`Fila ${row.excelRow}: un producto nuevo necesita precio regular`);
          productId = randomUUID();
          let productSlug = slugify(row.name) || 'producto';
          const collision: Array<{ n: number }> = await tem.execute(
            `select count(*)::int n from products where organization_id=?::uuid and slug=?`,
            [organization.id, productSlug],
          );
          if (collision[0].n) productSlug = `${productSlug}-${slugify(row.manufacturerCode ?? row.sku ?? productId.slice(0, 8))}`;
          await tem.execute(
            `insert into products
              (id,name,slug,description,sku,manufacturer_code,status,sale_mode,organization_id,price,sale_price,cost,stock_quantity,track_inventory,created_at,updated_at)
             values (?::uuid,?,?,?,?,?,'PUBLISHED','DIRECT',?::uuid,?::numeric,?::numeric,0,0,true,now(),now())`,
            [productId, row.name, productSlug, row.description, row.sku, row.manufacturerCode, organization.id, row.price, row.salePrice],
          );
        } else {
          await tem.execute(
            `update products set name=?,description=?,sku=?,manufacturer_code=?,status='PUBLISHED',sale_mode='DIRECT',
              price=coalesce(?::numeric,price),sale_price=?::numeric,track_inventory=true,archived_at=null,updated_at=now()
              where id=?::uuid and organization_id=?::uuid and removed_at is null`,
            [row.name, row.description, row.sku, row.manufacturerCode, row.price, row.salePrice, productId, organization.id],
          );
        }
        touchedIds.push(productId);
        await tem.execute(`delete from product_categories where product_id=?::uuid and organization_id=?::uuid`, [productId, organization.id]);
        for (const categoryName of row.categories) {
          await tem.execute(
            `insert into product_categories(product_id,category_id,organization_id) values (?::uuid,?::uuid,?::uuid)`,
            [productId, categoryByRequestedName.get(categoryName)!.id, organization.id],
          );
        }
        await tem.execute(
          `insert into store_products
            (id,organization_id,store_id,product_id,published,price,sale_price,cost,stock_quantity,track_inventory,created_at,updated_at)
           values (gen_random_uuid(),?::uuid,?::uuid,?::uuid,true,null,null,null,0,true,now(),now())
           on conflict(store_id,product_id) do update set published=true,price=null,sale_price=null,track_inventory=true,updated_at=now()`,
          [organization.id, store.id, productId],
        );
        for (const location of allLocations) {
          if (location.id === storeLocationId) continue;
          await stock.setProductQuantity(tem as EntityManager, {
            organizationId: organization.id,
            productId,
            locationId: location.id,
            targetQuantity: 0,
            origin: ORIGIN,
            auditStoreId: store.id,
          });
        }
        await stock.setBranchQuantity(tem as EntityManager, {
          organizationId: organization.id,
          storeId: store.id,
          productId,
          targetQuantity: row.stock,
          origin: ORIGIN,
        });
      }
    });

    const verification = await em.execute<Array<{ total: number; ready: number }>>(
      `select count(*)::int total,
              count(*) filter(where p.status='PUBLISHED' and sp.published=true and sp.track_inventory=true
                and p.name=m.name and p.description is not distinct from m.description
                and (m.price is null or p.price=m.price) and p.sale_price is not distinct from m.sale_price
                and p.sku is not distinct from m.sku and p.manufacturer_code is not distinct from m.manufacturer_code
                and coalesce((select sum(b.quantity) from inventory_balances b where b.organization_id=p.organization_id
                  and b.product_id=p.id and b.physical_condition='GOOD' and b.operational_state='AVAILABLE'),0)=m.stock
                and (select count(*) from product_categories pc where pc.product_id=p.id)=jsonb_array_length(m.categories)
                and not exists(select 1 from product_categories pc join categories c on c.id=pc.category_id
                  where pc.product_id=p.id and not jsonb_exists(m.categories,c.name)))::int ready
         from products p join store_products sp on sp.product_id=p.id and sp.store_id=?::uuid
         join json_to_recordset(?::json) as m(id uuid,name text,description text,price numeric,sale_price numeric,sku text,manufacturer_code text,stock int,categories jsonb)
           on m.id=p.id`,
      [store.id, JSON.stringify(rows.map((row, index) => ({
        id: touchedIds[index], name: row.name, description: row.description, price: row.price, sale_price: row.salePrice,
        sku: row.sku, manufacturer_code: row.manufacturerCode, stock: row.stock,
        categories: [...row.categories].sort((a, b) => a.localeCompare(b, 'es')),
      })))],
    );
    if (verification[0].total !== rows.length || verification[0].ready !== rows.length) {
      throw new Error(`Verificación final falló: ${JSON.stringify(verification[0])}`);
    }
    report.status = 'EXECUTED';
    report.verification = verification[0];
    app.get(CatalogueRevalidationService).request();
    await new Promise((resolve) => setTimeout(resolve, 4_000));
  } catch (error) {
    report.status = 'FAILED';
    report.error = error instanceof Error ? { name: error.name, message: error.message, stack: error.stack } : String(error);
    throw error;
  } finally {
    report.finishedAt = new Date().toISOString();
    await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(JSON.stringify({ reportPath, status: report.status, summary: report.summary, verification: report.verification }));
    if (app) await app.close();
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
