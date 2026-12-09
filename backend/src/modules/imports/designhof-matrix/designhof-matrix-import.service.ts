import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { EntityManager, MikroORM } from '@mikro-orm/postgresql';
import { createHash, randomUUID } from 'node:crypto';
import { XlsxAdapter } from '../parsing/xlsx-adapter';
import { JOB_LIMITS } from '../parsing/source-adapter';
import { verifySignature } from '../upload-security/content-signature';
import { InventoryStockService } from '../../inventory/ledger/inventory-stock.service';
import { CatalogueRevalidationService } from '../../../common/catalogue-revalidation/catalogue-revalidation.service';
import { AuditLogService } from '../../audit-log/audit-log.service';
import { Action, EntityType } from '../../audit-log/entities/audit-log.entity';
import { slugify } from '../appliers/products.applier';

const HEADERS = {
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

const ORIGIN = 'designhof-matrix-ui';
const MAX_ROWS = 5_000;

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
};

type Category = {
  id: string;
  name: string;
  slug: string;
  product_count: number;
  create?: boolean;
};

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
  outside_stock: number;
  categories: string[];
};

export type MatrixIssue = {
  severity: 'ERROR' | 'WARNING';
  code: string;
  message: string;
  excelRow?: number;
};

export type MatrixRowPlan = {
  excelRow: number;
  productId: string | null;
  name: string;
  action: 'CREATE' | 'UPDATE' | 'UNCHANGED';
  changes: string[];
};

export type DesignhofMatrixPlan = {
  valid: boolean;
  digest: string;
  fileName: string;
  organization: { id: string; name: string };
  store: { id: string; name: string; slug: string };
  summary: {
    totalRows: number;
    creates: number;
    updates: number;
    unchanged: number;
    categoriesToCreate: number;
    categoryRenames: number;
    stockChanges: number;
    blankPricesPreserved: number;
    uncategorizedProducts: number;
  };
  issues: MatrixIssue[];
  rows: MatrixRowPlan[];
  categoriesToCreate: string[];
  generatedAt: string;
};

type Prepared = {
  plan: DesignhofMatrixPlan;
  rows: MatrixRow[];
  storeLocationId: string;
  productsByRow: Map<number, Product | null>;
  categoriesByRequestedName: Map<string, Category>;
  categoryRenames: Array<{ id: string; from: string; to: string }>;
};

const clean = (value: unknown): string =>
  String(value ?? '')
    .replace(/\r\n/g, '\n')
    .trim();
const nullable = (value: unknown): string | null => clean(value) || null;
const normalize = (value: string): string =>
  clean(value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLocaleLowerCase('es')
    .replace(/\s+/g, ' ');
const placeholders = (values: readonly unknown[]): string => values.map(() => '?').join(',');

function numberValue(value: unknown, label: string, excelRow: number, optional = false): number | null {
  if (value === null || value === undefined || clean(value) === '') {
    if (optional) return null;
    throw new BadRequestException(`Fila ${excelRow}: ${label} está vacío.`);
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new BadRequestException(`Fila ${excelRow}: ${label} no es numérico.`);
  return parsed;
}

@Injectable()
export class DesignhofMatrixImportService {
  constructor(
    private readonly orm: MikroORM,
    private readonly inventory: InventoryStockService,
    private readonly revalidation: CatalogueRevalidationService,
    private readonly audit: AuditLogService,
  ) {}

  async preview(organizationId: string, file: { originalname: string; buffer: Buffer }): Promise<DesignhofMatrixPlan> {
    const digest = this.validateFile(file);
    const rows = await this.parse(file.buffer);
    const prepared = await this.prepare(
      this.orm.em.fork() as EntityManager,
      organizationId,
      file.originalname,
      digest,
      rows,
    );
    return prepared.plan;
  }

  async execute(params: {
    organizationId: string;
    file: { originalname: string; buffer: Buffer };
    expectedDigest: string;
    confirmed: boolean;
    actor?: { id?: string | null; email?: string | null } | null;
  }): Promise<DesignhofMatrixPlan & { executionId: string; executedAt: string }> {
    if (!params.confirmed) throw new BadRequestException('Debes confirmar la importación antes de ejecutarla.');
    const digest = this.validateFile(params.file);
    if (!params.expectedDigest || digest !== params.expectedDigest) {
      throw new ConflictException(
        'El archivo cambió después de la previsualización. Vuelve a revisarlo antes de importar.',
      );
    }
    const rows = await this.parse(params.file.buffer);
    const executionId = randomUUID();
    let result!: DesignhofMatrixPlan;

    await (this.orm.em.fork() as EntityManager).transactional(async (tem) => {
      await tem.execute(`select pg_advisory_xact_lock(hashtext(?))`, [`${ORIGIN}:${params.organizationId}`]);
      const prepared = await this.prepare(
        tem as EntityManager,
        params.organizationId,
        params.file.originalname,
        digest,
        rows,
      );
      if (!prepared.plan.valid) {
        throw new BadRequestException({
          message: 'El archivo contiene errores y no se importó nada.',
          issues: prepared.plan.issues,
        });
      }

      for (const category of prepared.categoriesByRequestedName.values()) {
        if (!category.create) continue;
        let slug = slugify(category.name) || 'categoria';
        const collision = await tem.execute<Array<{ n: number }>>(
          `select count(*)::int n from categories where organization_id=?::uuid and slug=? and removed_at is null`,
          [params.organizationId, slug],
        );
        if (collision[0].n) slug = `${slug}-${category.id.slice(0, 8)}`;
        category.slug = slug;
        await tem.execute(
          `insert into categories(id,name,slug,organization_id,sort_order,show_in_navigation,created_at,updated_at)
           values (?::uuid,?,?,?::uuid,0,true,now(),now())`,
          [category.id, category.name, category.slug, params.organizationId],
        );
      }
      for (const rename of prepared.categoryRenames) {
        await tem.execute(
          `update categories set name=?,updated_at=now() where id=?::uuid and organization_id=?::uuid`,
          [rename.to, rename.id, params.organizationId],
        );
      }

      const locations = await tem.execute<Array<{ id: string }>>(
        `select id from inventory_locations where organization_id=?::uuid order by id`,
        [params.organizationId],
      );
      const appliedRows: MatrixRowPlan[] = [];

      for (const row of rows) {
        const matched = prepared.productsByRow.get(row.excelRow) ?? null;
        let productId = matched?.id ?? null;
        const rowPlan = prepared.plan.rows.find((item) => item.excelRow === row.excelRow)!;
        if (!productId) {
          if (row.price === null)
            throw new BadRequestException(`Fila ${row.excelRow}: un producto nuevo necesita precio regular.`);
          productId = randomUUID();
          let slug = slugify(row.name) || 'producto';
          const collision = await tem.execute<Array<{ n: number }>>(
            `select count(*)::int n from products where organization_id=?::uuid and slug=?`,
            [params.organizationId, slug],
          );
          if (collision[0].n) slug = `${slug}-${slugify(row.manufacturerCode ?? row.sku ?? productId.slice(0, 8))}`;
          await tem.execute(
            `insert into products
              (id,name,slug,description,sku,manufacturer_code,status,sale_mode,organization_id,price,sale_price,cost,stock_quantity,track_inventory,created_at,updated_at)
             values (?::uuid,?,?,?,?,?,'PUBLISHED','DIRECT',?::uuid,?::numeric,?::numeric,0,0,true,now(),now())`,
            [
              productId,
              row.name,
              slug,
              row.description,
              row.sku,
              row.manufacturerCode,
              params.organizationId,
              row.price,
              row.salePrice,
            ],
          );
        } else {
          await tem.execute(
            `update products set name=?,description=?,sku=?,manufacturer_code=?,status='PUBLISHED',sale_mode='DIRECT',
              price=coalesce(?::numeric,price),sale_price=?::numeric,track_inventory=true,archived_at=null,updated_at=now()
             where id=?::uuid and organization_id=?::uuid and removed_at is null`,
            [
              row.name,
              row.description,
              row.sku,
              row.manufacturerCode,
              row.price,
              row.salePrice,
              productId,
              params.organizationId,
            ],
          );
        }

        await tem.execute(`delete from product_categories where product_id=?::uuid`, [productId]);
        for (const name of row.categories) {
          await tem.execute(`insert into product_categories(product_id,category_id) values (?::uuid,?::uuid)`, [
            productId,
            prepared.categoriesByRequestedName.get(name)!.id,
          ]);
        }
        await tem.execute(
          `insert into store_products
            (id,organization_id,store_id,product_id,published,price,sale_price,cost,stock_quantity,track_inventory,created_at,updated_at)
           values (gen_random_uuid(),?::uuid,?::uuid,?::uuid,true,null,null,null,0,true,now(),now())
           on conflict(store_id,product_id) do update set published=true,price=null,sale_price=null,track_inventory=true,updated_at=now()`,
          [params.organizationId, prepared.plan.store.id, productId],
        );
        for (const location of locations) {
          if (location.id === prepared.storeLocationId) continue;
          await this.inventory.setProductQuantity(tem as EntityManager, {
            organizationId: params.organizationId,
            productId,
            locationId: location.id,
            targetQuantity: 0,
            origin: `${ORIGIN}:${executionId}`,
            auditStoreId: prepared.plan.store.id,
            actor: params.actor?.id ? { id: params.actor.id, email: params.actor.email ?? undefined } : null,
          });
        }
        await this.inventory.setBranchQuantity(tem as EntityManager, {
          organizationId: params.organizationId,
          storeId: prepared.plan.store.id,
          productId,
          targetQuantity: row.stock,
          origin: `${ORIGIN}:${executionId}`,
          actor: params.actor?.id ? { id: params.actor.id, email: params.actor.email ?? undefined } : null,
        });
        appliedRows.push({ ...rowPlan, productId });
      }

      const exact = await this.prepare(
        tem as EntityManager,
        params.organizationId,
        params.file.originalname,
        digest,
        rows,
      );
      if (!exact.plan.valid || exact.plan.summary.creates || exact.plan.summary.updates) {
        throw new ConflictException(
          'La verificación final no coincidió con el archivo. Se revirtió toda la importación.',
        );
      }
      result = { ...prepared.plan, rows: appliedRows };
      await this.audit.recordAuditEntryIn(
        tem as EntityManager,
        params.actor?.id,
        params.actor?.email,
        EntityType.ORGANIZATION,
        params.organizationId,
        Action.UPDATE,
        { executionId, digest, summary: prepared.plan.summary },
        `Importación atómica de matriz DesignHof: ${rows.length} productos.`,
        { organizationId: params.organizationId, storeId: prepared.plan.store.id },
      );
    });

    this.revalidation.request();
    return { ...result, executionId, executedAt: new Date().toISOString() };
  }

  private validateFile(file: { originalname: string; buffer: Buffer }): string {
    if (!file?.buffer?.length) throw new BadRequestException('Selecciona un archivo .xlsx.');
    const signature = verifySignature(file.originalname, file.buffer);
    if (!signature.ok || signature.detected !== 'ZIP_CONTAINER' || !file.originalname.toLowerCase().endsWith('.xlsx')) {
      throw new BadRequestException(signature.reason ?? 'La matriz debe ser un archivo .xlsx válido.');
    }
    return createHash('sha256').update(file.buffer).digest('hex');
  }

  private async parse(buffer: Buffer): Promise<MatrixRow[]> {
    const adapter = new XlsxAdapter();
    const census = adapter.census(buffer, { ...JOB_LIMITS, maxRows: MAX_ROWS + 1 });
    const sheet = census.sheets.find((item) => item.name === 'Productos');
    if (!sheet) throw new BadRequestException('El archivo debe contener una hoja llamada “Productos”.');
    const range = await adapter.readRangeAsync(
      buffer,
      { sheetIndex: sheet.index, maxRows: MAX_ROWS + 1, maxCells: JOB_LIMITS.maxCells },
      { ...JOB_LIMITS, maxRows: MAX_ROWS + 1 },
    );
    if (range.truncated || range.rows.length > MAX_ROWS + 1) {
      throw new BadRequestException(`La matriz admite hasta ${MAX_ROWS.toLocaleString('es')} productos por archivo.`);
    }
    const [headerRow, ...dataRows] = range.rows;
    if (!headerRow) throw new BadRequestException('La hoja “Productos” está vacía.');
    const columns = new Map<string, number>();
    headerRow.forEach((value, index) => columns.set(clean(value), index));
    for (const header of Object.values(HEADERS)) {
      if (!columns.has(header)) throw new BadRequestException(`Falta la columna obligatoria “${header}”.`);
    }
    const rows: MatrixRow[] = [];
    for (let index = 0; index < dataRows.length; index += 1) {
      const source = dataRows[index];
      const excelRow = index + 2;
      const value = (key: keyof typeof HEADERS): unknown => source[columns.get(HEADERS[key])!] ?? null;
      if (!Object.keys(HEADERS).some((key) => clean(value(key as keyof typeof HEADERS)))) continue;
      const name = clean(value('name'));
      if (!name) throw new BadRequestException(`Fila ${excelRow}: falta el nombre del producto.`);
      const stock = numberValue(value('stock'), 'Stock disponible', excelRow)!;
      const price = numberValue(value('price'), 'Precio regular', excelRow, true);
      const salePrice = numberValue(value('salePrice'), 'Precio de oferta', excelRow, true);
      if (!Number.isInteger(stock) || stock < 0)
        throw new BadRequestException(`Fila ${excelRow}: el stock debe ser un entero igual o mayor que cero.`);
      if ((price !== null && price < 0) || (salePrice !== null && salePrice < 0)) {
        throw new BadRequestException(`Fila ${excelRow}: los precios no pueden ser negativos.`);
      }
      rows.push({
        excelRow,
        platformId: nullable(value('platformId')),
        name,
        description: nullable(value('description')),
        categories: [...new Set(clean(value('categories')).split('|').map(clean).filter(Boolean))],
        price,
        salePrice,
        stock,
        sku: nullable(value('sku')),
        manufacturerCode: nullable(value('manufacturerCode')),
      });
    }
    if (!rows.length) throw new BadRequestException('La hoja “Productos” no contiene productos.');
    const ids = rows.map((row) => row.platformId).filter((value): value is string => Boolean(value));
    const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    const invalidId = rows.find((row) => row.platformId && !uuidPattern.test(row.platformId));
    if (invalidId) {
      throw new BadRequestException(`Fila ${invalidId.excelRow}: el ID de plataforma no tiene un formato válido.`);
    }
    if (new Set(ids).size !== ids.length)
      throw new BadRequestException('El archivo contiene IDs de plataforma duplicados.');
    const skus = rows.map((row) => row.sku).filter((value): value is string => Boolean(value));
    if (new Set(skus).size !== skus.length)
      throw new BadRequestException('El archivo contiene SKU internos duplicados.');
    return rows;
  }

  private async prepare(
    em: EntityManager,
    organizationId: string,
    fileName: string,
    digest: string,
    rows: MatrixRow[],
  ): Promise<Prepared> {
    const issues: MatrixIssue[] = [];
    const organizations = await em.execute<Array<{ id: string; name: string }>>(
      `select id,name from organizations where id=?::uuid and archived_at is null and removed_at is null`,
      [organizationId],
    );
    if (!organizations[0]) throw new BadRequestException('La empresa ya no está disponible.');
    const stores = await em.execute<Array<{ id: string; name: string; slug: string }>>(
      `select id,name,slug from stores where organization_id=?::uuid and archived_at is null order by id`,
      [organizationId],
    );
    if (stores.length !== 1) {
      throw new BadRequestException(
        'La matriz requiere exactamente un sitio web activo para aplicar publicación e inventario.',
      );
    }
    const store = stores[0];
    const storeLocationId = await this.inventory.storeLocationId(em, organizationId, store.id);
    const platformIds = rows.map((row) => row.platformId).filter((value): value is string => Boolean(value));
    const products = platformIds.length
      ? await em.execute<Product[]>(
          `select id,name,sku,manufacturer_code from products where organization_id=?::uuid and id in (${placeholders(platformIds)}) and removed_at is null`,
          [organizationId, ...platformIds],
        )
      : [];
    const byId = new Map(products.map((product) => [product.id, product]));
    const productsByRow = new Map<number, Product | null>();
    for (const row of rows) {
      if (row.platformId) {
        const product = byId.get(row.platformId) ?? null;
        productsByRow.set(row.excelRow, product);
        if (!product)
          issues.push({
            severity: 'ERROR',
            code: 'UNKNOWN_PLATFORM_ID',
            excelRow: row.excelRow,
            message: `El ID ${row.platformId} no existe en esta empresa.`,
          });
        continue;
      }
      const candidates = await em.execute<Product[]>(
        `select id,name,sku,manufacturer_code from products where organization_id=?::uuid and removed_at is null
          and ((? is not null and sku=?) or (? is not null and upper(trim(manufacturer_code))=upper(trim(?))))`,
        [organizationId, row.sku, row.sku, row.manufacturerCode, row.manufacturerCode],
      );
      if (candidates.length > 1) {
        issues.push({
          severity: 'ERROR',
          code: 'AMBIGUOUS_PRODUCT',
          excelRow: row.excelRow,
          message: 'El SKU o código de proveedor coincide con varios productos.',
        });
        productsByRow.set(row.excelRow, null);
      } else {
        productsByRow.set(row.excelRow, candidates[0] ?? null);
        if (!candidates[0] && row.price === null) {
          issues.push({
            severity: 'ERROR',
            code: 'NEW_PRODUCT_WITHOUT_PRICE',
            excelRow: row.excelRow,
            message: 'Un producto nuevo necesita precio regular.',
          });
        }
      }
    }

    const sourceRowsByProduct = new Map<string, number[]>();
    for (const [excelRow, product] of productsByRow) {
      if (!product) continue;
      sourceRowsByProduct.set(product.id, [...(sourceRowsByProduct.get(product.id) ?? []), excelRow]);
    }
    for (const [productId, sourceRows] of sourceRowsByProduct) {
      if (sourceRows.length < 2) continue;
      issues.push({
        severity: 'ERROR',
        code: 'DUPLICATE_PRODUCT_TARGET',
        message: `Las filas ${sourceRows.join(', ')} apuntan al mismo producto (${productId}). Conserva una sola fila o corrige sus identificadores.`,
      });
    }

    const existingCategories = await em.execute<Category[]>(
      `select c.id,c.name,c.slug,count(pc.product_id)::int product_count from categories c
        left join product_categories pc on pc.category_id=c.id
       where c.organization_id=?::uuid and c.archived_at is null and c.removed_at is null
       group by c.id,c.name,c.slug`,
      [organizationId],
    );
    const normalizedCategories = new Map<string, Category[]>();
    for (const category of existingCategories) {
      const key = normalize(category.name);
      normalizedCategories.set(key, [...(normalizedCategories.get(key) ?? []), category]);
    }
    const categoriesByRequestedName = new Map<string, Category>();
    const categoryRenames: Array<{ id: string; from: string; to: string }> = [];
    const categoriesToCreate: string[] = [];
    for (const requested of [...new Set(rows.flatMap((row) => row.categories))]) {
      const candidates = normalizedCategories.get(normalize(requested)) ?? [];
      if (!candidates.length) {
        categoriesByRequestedName.set(requested, {
          id: randomUUID(),
          name: requested,
          slug: '',
          product_count: 0,
          create: true,
        });
        categoriesToCreate.push(requested);
        continue;
      }
      const exact = candidates.filter((candidate) => candidate.name === requested);
      const eligible = exact.length ? exact : candidates;
      const highest = Math.max(...eligible.map((candidate) => candidate.product_count));
      const dominant = eligible.filter((candidate) => candidate.product_count === highest);
      if (dominant.length !== 1) {
        issues.push({
          severity: 'ERROR',
          code: 'AMBIGUOUS_CATEGORY',
          message: `La categoría “${requested}” coincide con varias categorías igualmente utilizadas.`,
        });
        continue;
      }
      categoriesByRequestedName.set(requested, dominant[0]);
      if (dominant[0].name !== requested)
        categoryRenames.push({ id: dominant[0].id, from: dominant[0].name, to: requested });
      if (eligible.length > 1) {
        issues.push({
          severity: 'WARNING',
          code: 'DUPLICATE_CATEGORY',
          message: `“${requested}” tiene duplicados; se usará la categoría activa con más productos.`,
        });
      }
    }

    const matchedIds = [
      ...new Set([...productsByRow.values()].filter((item): item is Product => Boolean(item)).map((item) => item.id)),
    ];
    const liveStates = matchedIds.length
      ? await em.execute<LiveState[]>(
          `select p.id,p.name,p.description,p.sku,p.manufacturer_code,p.price,p.sale_price,p.status,p.track_inventory,
                  coalesce(sp.published,false) store_published,coalesce(sp.track_inventory,false) store_track_inventory,
                  sp.price store_price,sp.sale_price store_sale_price,
                  coalesce((select sum(b.quantity) from inventory_balances b where b.organization_id=p.organization_id
                    and b.product_id=p.id and b.location_id=?::uuid and b.physical_condition='GOOD' and b.operational_state='AVAILABLE'),0)::int stock,
                  coalesce((select sum(b.quantity) from inventory_balances b where b.organization_id=p.organization_id
                    and b.product_id=p.id and b.location_id<>?::uuid and b.physical_condition='GOOD' and b.operational_state='AVAILABLE'),0)::int outside_stock,
                  coalesce((select json_agg(c.name order by c.name) from product_categories pc
                    join categories c on c.id=pc.category_id where pc.product_id=p.id),'[]'::json) categories
             from products p left join store_products sp on sp.product_id=p.id and sp.store_id=?::uuid
            where p.organization_id=?::uuid and p.id in (${placeholders(matchedIds)})`,
          [storeLocationId, storeLocationId, store.id, organizationId, ...matchedIds],
        )
      : [];
    const liveById = new Map(liveStates.map((state) => [state.id, state]));
    const rowPlans: MatrixRowPlan[] = [];
    let stockChanges = 0;
    for (const row of rows) {
      const product = productsByRow.get(row.excelRow) ?? null;
      if (!product) {
        rowPlans.push({
          excelRow: row.excelRow,
          productId: null,
          name: row.name,
          action: 'CREATE',
          changes: ['Crear producto', 'Publicar en el sitio', `Stock: ${row.stock}`],
        });
        stockChanges += 1;
        continue;
      }
      const state = liveById.get(product.id);
      if (!state) continue;
      const changes: string[] = [];
      if (state.name !== row.name) changes.push('Nombre');
      if (state.description !== row.description) changes.push('Descripción');
      if (state.sku !== row.sku) changes.push('SKU interno');
      if (state.manufacturer_code !== row.manufacturerCode) changes.push('Código de proveedor');
      if (row.price !== null && Number(state.price) !== row.price) changes.push('Precio regular');
      if ((state.sale_price === null ? null : Number(state.sale_price)) !== row.salePrice)
        changes.push('Precio de oferta');
      if (state.stock !== row.stock || state.outside_stock !== 0) {
        changes.push(`Stock: ${state.stock + state.outside_stock} → ${row.stock}`);
        stockChanges += 1;
      }
      if (
        state.status !== 'PUBLISHED' ||
        !state.track_inventory ||
        !state.store_published ||
        !state.store_track_inventory
      )
        changes.push('Publicación');
      if (state.store_price !== null || state.store_sale_price !== null) changes.push('Usar precios base');
      const expectedCategories = [...row.categories].sort((a, b) => a.localeCompare(b, 'es'));
      if (
        JSON.stringify([...state.categories].sort((a, b) => a.localeCompare(b, 'es'))) !==
        JSON.stringify(expectedCategories)
      )
        changes.push('Categorías');
      rowPlans.push({
        excelRow: row.excelRow,
        productId: product.id,
        name: row.name,
        action: changes.length ? 'UPDATE' : 'UNCHANGED',
        changes,
      });
    }
    const summary = {
      totalRows: rows.length,
      creates: rowPlans.filter((row) => row.action === 'CREATE').length,
      updates: rowPlans.filter((row) => row.action === 'UPDATE').length,
      unchanged: rowPlans.filter((row) => row.action === 'UNCHANGED').length,
      categoriesToCreate: categoriesToCreate.length,
      categoryRenames: categoryRenames.length,
      stockChanges,
      blankPricesPreserved: rows.filter((row) => row.price === null).length,
      uncategorizedProducts: rows.filter((row) => row.categories.length === 0).length,
    };
    return {
      rows,
      storeLocationId,
      productsByRow,
      categoriesByRequestedName,
      categoryRenames,
      plan: {
        valid: !issues.some((issue) => issue.severity === 'ERROR'),
        digest,
        fileName,
        organization: organizations[0],
        store,
        summary,
        issues,
        rows: rowPlans,
        categoriesToCreate,
        generatedAt: new Date().toISOString(),
      },
    };
  }
}
