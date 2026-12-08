/* eslint-disable no-console */
import 'reflect-metadata';
import { writeFileSync } from 'node:fs';
import { NestFactory } from '@nestjs/core';
import { EntityManager, MikroORM } from '@mikro-orm/postgresql';
import { AppModule } from '../app.module';

const ORGANIZATION = 'DesignHof';
const OUTPUT = process.env.AUDIT_OUTPUT ?? '/tmp/designhof-matrix-production.json';

async function main(): Promise<void> {
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  try {
    const em = app.get(MikroORM).em.fork() as EntityManager;
    const organizations: { id: string; name: string; slug: string }[] = await em.execute(
      `select id, name, slug from organizations where lower(name) = lower(?)`,
      [ORGANIZATION],
    );
    if (organizations.length !== 1) {
      throw new Error(`Expected exactly one ${ORGANIZATION} organization, found ${organizations.length}`);
    }

    const organization = organizations[0];
    const products = await em.execute(
      `select p.id,
              p.name,
              p.description,
              p.sku,
              p.manufacturer_code as "manufacturerCode",
              p.price::numeric as price,
              p.sale_price::numeric as "salePrice",
              p.status,
              p.track_inventory as "trackInventory",
              p.stock_quantity::int as "stockCache",
              coalesce((
                select sum(b.quantity)
                  from inventory_balances b
                 where b.organization_id = p.organization_id
                   and b.product_id = p.id
                   and b.operational_state = 'AVAILABLE'
              ), 0)::int as "availableStock",
              coalesce((
                select json_agg(json_build_object('id', c.id, 'name', c.name, 'slug', c.slug) order by c.name, c.id)
                  from product_categories pc
                  join categories c on c.id = pc.category_id
                 where pc.product_id = p.id
              ), '[]'::json) as categories,
              p.parent_id as "parentId",
              p.option_label as "optionLabel",
              p.archived_at as "archivedAt",
              p.removed_at as "removedAt",
              p.created_at as "createdAt",
              p.updated_at as "updatedAt"
         from products p
        where p.organization_id = ?::uuid
        order by p.name, p.id`,
      [organization.id],
    );

    const payload = {
      generatedAt: new Date().toISOString(),
      source: 'cataloguer-production-read-only',
      organization,
      productCount: products.length,
      products,
    };
    writeFileSync(OUTPUT, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    console.log(JSON.stringify({ output: OUTPUT, productCount: products.length }));
  } finally {
    await app.close();
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
