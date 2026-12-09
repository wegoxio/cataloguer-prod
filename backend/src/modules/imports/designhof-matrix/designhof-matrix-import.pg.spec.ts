import ExcelJS = require('exceljs');
import { EntityManager } from '@mikro-orm/postgresql';
import { randomUUID } from 'crypto';
import { DisposablePg, pgTestsEnabled, withDisposablePg } from '../../../../test/pg-harness';
import { DesignhofMatrixImportService } from './designhof-matrix-import.service';
import { InventoryPostingService } from '../../inventory/ledger/inventory-posting.service';
import { InventoryStockService } from '../../inventory/ledger/inventory-stock.service';
import { InventoryTransaction } from '../../inventory/entities/inventory-transaction.entity';
import { AuditLogService } from '../../audit-log/audit-log.service';
import { AuditLog } from '../../audit-log/entities/audit-log.entity';
import { defaultWarehouseCode } from '../../inventory/opening/inventory-opening.types';
import { storeLocationCode } from '../../inventory/ledger/inventory.types';

const HEADERS = [
  'Nombre del producto',
  'Descripción',
  'Categorías',
  'Precio regular',
  'Precio de oferta',
  'Stock disponible',
  'SKU interno DesignHof',
  'Código de proveedor',
  'ID plataforma (no editar)',
];

type MatrixValues = {
  name: string;
  description?: string;
  categories?: string;
  price?: number | null;
  salePrice?: number | null;
  stock: number;
  sku?: string;
  manufacturerCode?: string;
  platformId?: string;
};

async function workbook(rows: MatrixValues[]): Promise<{ originalname: string; buffer: Buffer }> {
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet('Productos');
  sheet.addRow(HEADERS);
  for (const row of rows) {
    sheet.addRow([
      row.name,
      row.description ?? '',
      row.categories ?? '',
      row.price ?? '',
      row.salePrice ?? '',
      row.stock,
      row.sku ?? '',
      row.manufacturerCode ?? '',
      row.platformId ?? '',
    ]);
  }
  return { originalname: 'matriz-designhof.xlsx', buffer: Buffer.from(await book.xlsx.writeBuffer()) };
}

const gate = pgTestsEnabled();
const d = gate.enabled ? describe : describe.skip;

d('DesignHof matrix importer E2E (real PostgreSQL)', () => {
  jest.setTimeout(300_000);

  let pg: DisposablePg;
  let organizationId: string;
  let storeId: string;
  let storeLocationId: string;
  let warehouseLocationId: string;
  let existingProductId: string;
  let untouchedProductId: string;
  let inventory: InventoryStockService;
  let audit: AuditLogService;
  let revalidationCalls: number;

  const exec = async <T>(sql: string, params: unknown[] = []): Promise<T> =>
    pg.orm.em.getConnection().execute(sql, params) as Promise<T>;

  const service = (auditService: AuditLogService = audit) =>
    new DesignhofMatrixImportService(
      pg.orm,
      inventory,
      { request: () => (revalidationCalls += 1) } as never,
      auditService,
    );

  const state = async () => ({
    products: await exec(
      `select id,name,description,sku,manufacturer_code,status,price::text,sale_price::text,track_inventory,stock_quantity
         from products where organization_id=?::uuid order by id`,
      [organizationId],
    ),
    categories: await exec(
      `select c.id,c.name,c.slug,pc.product_id from categories c
         left join product_categories pc on pc.category_id=c.id
        where c.organization_id=?::uuid order by c.id,pc.product_id`,
      [organizationId],
    ),
    publications: await exec(
      `select product_id,published,price::text,sale_price::text,track_inventory,stock_quantity
         from store_products where organization_id=?::uuid order by product_id`,
      [organizationId],
    ),
    balances: await exec(
      `select product_id,location_id,physical_condition,operational_state,quantity
         from inventory_balances where organization_id=?::uuid order by product_id,location_id`,
      [organizationId],
    ),
    transactions: await exec(
      `select id,type,idempotency_key,command_fingerprint
         from inventory_transactions where organization_id=?::uuid order by id`,
      [organizationId],
    ),
    audits: await exec(
      `select entity_type,entity_id,action,message,changes
         from audit_logs where organization_id=?::uuid order by created_at,id`,
      [organizationId],
    ),
  });

  beforeAll(async () => {
    pg = await withDisposablePg();
    const em = pg.orm.em.fork() as EntityManager;
    inventory = new InventoryStockService(new InventoryPostingService(em.getRepository(InventoryTransaction) as never));
    audit = new AuditLogService(em.getRepository(AuditLog));
    revalidationCalls = 0;

    organizationId = (
      await exec<{ id: string }[]>(
        `insert into organizations(id,name,slug,created_at,updated_at)
         values(gen_random_uuid(),'DesignHof E2E',?,now(),now()) returning id`,
        [`designhof-e2e-${randomUUID().slice(0, 8)}`],
      )
    )[0].id;
    storeId = (
      await exec<{ id: string }[]>(
        `insert into stores(id,name,slug,organization_id,created_at,updated_at)
         values(gen_random_uuid(),'DesignHof Online',?,?::uuid,now(),now()) returning id`,
        [`designhof-online-${randomUUID().slice(0, 8)}`, organizationId],
      )
    )[0].id;
    warehouseLocationId = (
      await exec<{ id: string }[]>(
        `insert into inventory_locations(id,organization_id,kind,code,name,is_default,created_at,updated_at)
         values(gen_random_uuid(),?::uuid,'WAREHOUSE',?,'Almacén',true,now(),now()) returning id`,
        [organizationId, defaultWarehouseCode(organizationId)],
      )
    )[0].id;
    storeLocationId = (
      await exec<{ id: string }[]>(
        `insert into inventory_locations(id,organization_id,kind,code,name,store_id,is_default,created_at,updated_at)
         values(gen_random_uuid(),?::uuid,'STORE',?,'DesignHof Online',?::uuid,false,now(),now()) returning id`,
        [organizationId, storeLocationCode(storeId), storeId],
      )
    )[0].id;
    const oldCategoryId = (
      await exec<{ id: string }[]>(
        `insert into categories(id,name,slug,organization_id,created_at,updated_at)
         values(gen_random_uuid(),'Categoría anterior',?,?::uuid,now(),now()) returning id`,
        [`categoria-anterior-${randomUUID().slice(0, 8)}`, organizationId],
      )
    )[0].id;
    existingProductId = (
      await exec<{ id: string }[]>(
        `insert into products(id,name,slug,description,sku,manufacturer_code,status,organization_id,price,sale_price,track_inventory,created_at,updated_at)
         values(gen_random_uuid(),'Butaca anterior',?,'Antes','DH-OLD','PROV-OLD','DRAFT',?::uuid,100,null,false,now(),now()) returning id`,
        [`butaca-anterior-${randomUUID().slice(0, 8)}`, organizationId],
      )
    )[0].id;
    untouchedProductId = (
      await exec<{ id: string }[]>(
        `insert into products(id,name,slug,description,sku,status,organization_id,price,track_inventory,created_at,updated_at)
         values(gen_random_uuid(),'Producto ausente',?,'No tocar','UNTOUCHED','DRAFT',?::uuid,777,false,now(),now()) returning id`,
        [`producto-ausente-${randomUUID().slice(0, 8)}`, organizationId],
      )
    )[0].id;
    await exec(`insert into product_categories(product_id,category_id) values(?::uuid,?::uuid)`, [
      existingProductId,
      oldCategoryId,
    ]);
    await em.transactional(async (tem) => {
      await inventory.setProductQuantity(tem as EntityManager, {
        organizationId,
        productId: existingProductId,
        locationId: warehouseLocationId,
        targetQuantity: 5,
        origin: 'designhof-e2e-seed',
      });
      await inventory.setBranchQuantity(tem as EntityManager, {
        organizationId,
        storeId,
        productId: existingProductId,
        targetQuantity: 1,
        origin: 'designhof-e2e-seed',
      });
    });
  }, 300_000);

  afterAll(async () => {
    await pg?.close();
  });

  it('previews without writes, imports the complete matrix and verifies every domain result', async () => {
    const file = await workbook([
      {
        name: 'Butaca renovada',
        description: 'Descripción actualizada',
        categories: 'Butacas|Mobiliario',
        price: 120,
        salePrice: 110,
        stock: 7,
        sku: 'DH-001',
        manufacturerCode: 'PROV-001',
        platformId: existingProductId,
      },
      {
        name: 'Mesa nueva',
        description: 'Creada desde matriz',
        categories: 'Mobiliario',
        price: 50,
        stock: 3,
        sku: 'DH-002',
        manufacturerCode: 'PROV-002',
      },
    ]);
    const beforePreview = await state();
    const plan = await service().preview(organizationId, file);
    expect(await state()).toEqual(beforePreview);
    expect(plan.valid).toBe(true);
    expect(plan.summary).toEqual(
      expect.objectContaining({ totalRows: 2, creates: 1, updates: 1, categoriesToCreate: 2, stockChanges: 2 }),
    );

    const result = await service().execute({
      organizationId,
      file,
      expectedDigest: plan.digest,
      confirmed: true,
    });
    expect(result.executionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(revalidationCalls).toBe(1);

    const existing = (
      await exec<any[]>(
        `select name,description,sku,manufacturer_code,status,price::text,sale_price::text,track_inventory
           from products where id=?::uuid`,
        [existingProductId],
      )
    )[0];
    expect(existing).toEqual({
      name: 'Butaca renovada',
      description: 'Descripción actualizada',
      sku: 'DH-001',
      manufacturer_code: 'PROV-001',
      status: 'PUBLISHED',
      price: '120.00',
      sale_price: '110.00',
      track_inventory: true,
    });
    const created = (
      await exec<any[]>(
        `select id,status,price::text,track_inventory from products where organization_id=? and sku='DH-002'`,
        [organizationId],
      )
    )[0];
    expect(created).toEqual(expect.objectContaining({ status: 'PUBLISHED', price: '50.00', track_inventory: true }));
    expect(
      await exec(
        `select c.name from product_categories pc join categories c on c.id=pc.category_id where pc.product_id=? order by c.name`,
        [existingProductId],
      ),
    ).toEqual([{ name: 'Butacas' }, { name: 'Mobiliario' }]);
    expect(
      await exec(
        `select product_id,published,price,sale_price,track_inventory from store_products
          where product_id in (?::uuid,?::uuid) order by product_id`,
        [existingProductId, created.id],
      ),
    ).toEqual([
      expect.objectContaining({ published: true, price: null, sale_price: null, track_inventory: true }),
      expect.objectContaining({ published: true, price: null, sale_price: null, track_inventory: true }),
    ]);
    expect(
      await inventory.locationAvailable(pg.orm.em as EntityManager, organizationId, storeLocationId, existingProductId),
    ).toBe(7);
    expect(
      await inventory.locationAvailable(
        pg.orm.em as EntityManager,
        organizationId,
        warehouseLocationId,
        existingProductId,
      ),
    ).toBe(0);
    expect(
      await inventory.locationAvailable(pg.orm.em as EntityManager, organizationId, storeLocationId, created.id),
    ).toBe(3);
    expect(
      (
        await exec<any[]>(`select name,description,price::text,status from products where id=?::uuid`, [
          untouchedProductId,
        ])
      )[0],
    ).toEqual({ name: 'Producto ausente', description: 'No tocar', price: '777.00', status: 'DRAFT' });
    expect(
      (await exec<any[]>(`select count(*)::int n from audit_logs where organization_id=?`, [organizationId]))[0].n,
    ).toBe(1);
  });

  it('is idempotent: a second preview and execution produce no catalogue or inventory changes', async () => {
    const file = await workbook([
      {
        name: 'Butaca renovada',
        description: 'Descripción actualizada',
        categories: 'Butacas|Mobiliario',
        price: 120,
        salePrice: 110,
        stock: 7,
        sku: 'DH-001',
        manufacturerCode: 'PROV-001',
        platformId: existingProductId,
      },
      {
        name: 'Mesa nueva',
        description: 'Creada desde matriz',
        categories: 'Mobiliario',
        price: 50,
        stock: 3,
        sku: 'DH-002',
        manufacturerCode: 'PROV-002',
      },
    ]);
    const plan = await service().preview(organizationId, file);
    expect(plan.summary).toEqual(expect.objectContaining({ creates: 0, updates: 0, unchanged: 2, stockChanges: 0 }));
    const transactionCount = (
      await exec<any[]>(`select count(*)::int n from inventory_transactions where organization_id=?`, [organizationId])
    )[0].n;
    const result = await service().execute({ organizationId, file, expectedDigest: plan.digest, confirmed: true });
    expect(result.summary).toEqual(expect.objectContaining({ creates: 0, updates: 0, unchanged: 2, stockChanges: 0 }));
    expect(
      (
        await exec<any[]>(`select count(*)::int n from inventory_transactions where organization_id=?`, [
          organizationId,
        ])
      )[0].n,
    ).toBe(transactionCount);
  });

  it('rolls back products, categories, publication, inventory and audit when a late step fails', async () => {
    const file = await workbook([
      {
        name: 'No debe persistir',
        description: 'Rollback',
        categories: 'Categoría rollback',
        price: 999,
        stock: 99,
        sku: 'ROLLBACK',
        manufacturerCode: 'ROLLBACK',
        platformId: existingProductId,
      },
    ]);
    const plan = await service().preview(organizationId, file);
    const before = await state();
    const failingAudit = {
      recordAuditEntryIn: async () => {
        throw new Error('forced audit failure after all catalogue writes');
      },
    } as never;
    await expect(
      service(failingAudit).execute({ organizationId, file, expectedDigest: plan.digest, confirmed: true }),
    ).rejects.toThrow('forced audit failure');
    expect(await state()).toEqual(before);
  });

  it('blocks an ambiguous normalized category before any write', async () => {
    await exec(
      `insert into categories(id,name,slug,organization_id,created_at,updated_at) values
       (gen_random_uuid(),'Duplicada',?,?::uuid,now(),now()),
       (gen_random_uuid(),'DÚPLICADA',?,?::uuid,now(),now())`,
      [
        `duplicada-a-${randomUUID().slice(0, 8)}`,
        organizationId,
        `duplicada-b-${randomUUID().slice(0, 8)}`,
        organizationId,
      ],
    );
    const file = await workbook([
      {
        name: 'Butaca renovada',
        categories: 'duplicada',
        price: 120,
        stock: 7,
        sku: 'DH-001',
        platformId: existingProductId,
      },
    ]);
    const before = await state();
    const plan = await service().preview(organizationId, file);
    expect(plan.valid).toBe(false);
    expect(plan.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'AMBIGUOUS_CATEGORY' })]));
    await expect(
      service().execute({ organizationId, file, expectedDigest: plan.digest, confirmed: true }),
    ).rejects.toThrow();
    expect(await state()).toEqual(before);
  });

  it('blocks two spreadsheet rows that resolve to the same product', async () => {
    const file = await workbook([
      {
        name: 'Butaca duplicada A',
        price: 120,
        stock: 7,
        sku: 'DUPLICATE-A',
        manufacturerCode: 'PROV-001',
      },
      {
        name: 'Butaca duplicada B',
        price: 121,
        stock: 8,
        sku: 'DUPLICATE-B',
        manufacturerCode: 'PROV-001',
      },
    ]);
    const before = await state();
    const plan = await service().preview(organizationId, file);
    expect(plan.valid).toBe(false);
    expect(plan.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'DUPLICATE_PRODUCT_TARGET' })]),
    );
    await expect(
      service().execute({ organizationId, file, expectedDigest: plan.digest, confirmed: true }),
    ).rejects.toThrow();
    expect(await state()).toEqual(before);
  });
});
