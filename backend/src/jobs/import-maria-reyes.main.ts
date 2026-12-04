/* eslint-disable no-console */
import 'reflect-metadata';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { NestFactory } from '@nestjs/core';
import { MikroORM } from '@mikro-orm/postgresql';
import { RequestContext } from '@mikro-orm/core';
import { HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import * as sharpModule from 'sharp';
import { AppModule } from '../app.module';
import { OrganizationsService } from '../modules/organizations/organizations.service';
import { StoresService } from '../modules/stores/stores.service';
import { ApiKeysService } from '../modules/api-keys/api-keys.service';
import { CatalogueRevalidationService } from '../common/catalogue-revalidation/catalogue-revalidation.service';

type Mode = 'analyze' | 'plan' | 'execute';
type Sculpture = {
  id: string;
  title: string;
  description: string;
  imageSrc: string;
  imageAlt: string;
  technicalSheet: {
    dimensions: { height: string; width: string; depth: string };
    material: string;
    technique: string;
    year: string;
  };
};
type Photo = { id: string; src: string; alt: string; caption?: string; isVertical?: boolean };
type PhotoSeries = { id: string; title: string; subtitle?: string; metaInfo?: string; photos: Photo[] };
type Project = {
  slug: string;
  name: string;
  description: string;
  categorySlug: 'esculturas' | 'fotografia';
  images: Array<{ source: string; alt: string }>;
  fields: Record<string, string | number>;
};

const sharp: any = sharpModule;
const CONFIRMATION = 'IMPORT_MARIA_REYES_PROJECTS';
const MAX_IMAGE_BYTES = 900 * 1024;

function parseArgs(argv: string[]) {
  const mode = (argv[0] ?? 'analyze') as Mode;
  if (!['analyze', 'plan', 'execute'].includes(mode)) throw new Error(`Modo desconocido: ${mode}`);
  const flags: Record<string, string | boolean> = {};
  for (let index = 1; index < argv.length; index += 1) {
    if (!argv[index].startsWith('--')) throw new Error(`Argumento inesperado: ${argv[index]}`);
    const key = argv[index].slice(2);
    flags[key] = argv[index + 1] && !argv[index + 1].startsWith('--') ? argv[++index] : true;
  }
  const sourceRoot = path.resolve(String(flags.source ?? path.join('..', '..', 'landing-maria-reyes')));
  return {
    mode,
    sourceRoot,
    organization: String(flags.organization ?? 'María Reyes'),
    store: String(flags.store ?? 'María Reyes Online'),
    websiteUrl: String(flags['website-url'] ?? ''),
    confirmation: String(flags.confirm ?? ''),
    envOutput: flags['env-output'] ? path.resolve(String(flags['env-output'])) : null,
    assetManifest: flags['asset-manifest'] ? path.resolve(String(flags['asset-manifest'])) : null,
    assetManifestOutput: flags['asset-manifest-output'] ? path.resolve(String(flags['asset-manifest-output'])) : null,
    reportDir: path.resolve(String(flags['report-dir'] ?? path.join('reports', 'maria-reyes-import'))),
  };
}

const numberFrom = (value: string) => {
  const match = String(value)
    .replace(',', '.')
    .match(/-?\d+(?:\.\d+)?/);
  if (!match) throw new Error(`No se pudo interpretar el número '${value}'`);
  return Number(match[0]);
};

async function sourceProjects(sourceRoot: string, validateImageFiles = true): Promise<Project[]> {
  const read = async <T>(relative: string) =>
    JSON.parse(await fs.readFile(path.join(sourceRoot, relative), 'utf8')) as T;
  const sculptures = await read<Sculpture[]>('data/projects/sculptures.json');
  const photography = await read<PhotoSeries[]>('data/projects/photography.json');
  const projects: Project[] = [
    ...sculptures.map((item) => ({
      slug: item.id,
      name: item.title,
      description: item.description,
      categorySlug: 'esculturas' as const,
      images: [{ source: item.imageSrc, alt: item.imageAlt }],
      fields: {
        year: numberFrom(item.technicalSheet.year),
        material: item.technicalSheet.material,
        technique: item.technicalSheet.technique,
        height: numberFrom(item.technicalSheet.dimensions.height),
        width: numberFrom(item.technicalSheet.dimensions.width),
        depth: numberFrom(item.technicalSheet.dimensions.depth),
      },
    })),
    ...photography.map((series) => ({
      slug: series.id,
      name: series.title,
      description: series.subtitle ?? '',
      categorySlug: 'fotografia' as const,
      images: series.photos.map((photo) => ({ source: photo.src, alt: photo.alt })),
      fields: { year: numberFrom(series.metaInfo ?? '') },
    })),
  ];
  const duplicate = projects.find(
    (project, index) => projects.findIndex((other) => other.slug === project.slug) !== index,
  );
  if (duplicate) throw new Error(`Slug duplicado en la fuente: ${duplicate.slug}`);
  for (const project of projects) {
    if (!project.images.length) throw new Error(`${project.slug} no tiene imágenes`);
    for (const image of validateImageFiles ? project.images : []) {
      const file = path.join(sourceRoot, 'public', image.source.replace(/^\//, ''));
      await fs.access(file);
    }
  }
  return projects;
}

async function optimize(file: string) {
  const input = await fs.readFile(file);
  const metadata = await sharp(input, { failOn: 'none' }).metadata();
  let quality = 90;
  let bytes = Buffer.alloc(0);
  do {
    bytes = await sharp(input, { failOn: 'none' })
      .rotate()
      .resize({ width: 2200, height: 2200, fit: 'inside', withoutEnlargement: true })
      .webp({ quality, effort: 5 })
      .toBuffer();
    quality -= 7;
  } while (bytes.length > MAX_IMAGE_BYTES && quality >= 48);
  if (bytes.length > MAX_IMAGE_BYTES) throw new Error(`${path.basename(file)} excede el límite optimizado`);
  return {
    bytes,
    width: metadata.width ?? null,
    height: metadata.height ?? null,
    hash: createHash('sha256').update(bytes).digest('hex'),
  };
}

const publicUrl = (base: string, key: string) =>
  `${base.replace(/\/$/, '')}/${key.split('/').map(encodeURIComponent).join('/')}`;

async function exists(client: S3Client, bucket: string, key: string) {
  try {
    await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return true;
  } catch (error: any) {
    if ([403, 404].includes(error?.$metadata?.httpStatusCode) || error?.name === 'NotFound') return false;
    throw error;
  }
}

async function run() {
  const options = parseArgs(process.argv.slice(2));
  const startedAt = new Date();
  const projects = await sourceProjects(options.sourceRoot, !options.assetManifest);
  await fs.mkdir(options.reportDir, { recursive: true });
  const reportFile = path.join(
    options.reportDir,
    `${startedAt.toISOString().replace(/[:.]/g, '-')}-${options.mode}.json`,
  );
  const report: any = {
    status: 'RUNNING',
    mode: options.mode,
    startedAt: startedAt.toISOString(),
    sourceRoot: options.sourceRoot,
    target: { organization: options.organization, store: options.store },
    summary: {
      projects: projects.length,
      sculptures: projects.filter((item) => item.categorySlug === 'esculturas').length,
      photographySeries: projects.filter((item) => item.categorySlug === 'fotografia').length,
      images: projects.reduce((total, item) => total + item.images.length, 0),
    },
    projects: projects.map((project) => ({
      slug: project.slug,
      name: project.name,
      category: project.categorySlug,
      images: project.images.length,
      action: 'NOT_PLANNED',
    })),
    warnings: [],
    errors: [],
  };
  const checkpoint = () => fs.writeFile(reportFile, JSON.stringify(report, null, 2));
  let app: any;
  try {
    await checkpoint();
    if (options.mode === 'analyze') {
      report.status = 'ANALYZED';
      return;
    }
    app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
    const orm = app.get(MikroORM) as MikroORM;
    const em = orm.em.fork();
    const db = em.getConnection();
    let [organization] = await db.execute(
      `select id,name,slug from organizations where lower(name)=lower(?) and archived_at is null and removed_at is null`,
      [options.organization],
    );
    let store = organization
      ? (
          await db.execute(
            `select id,name,slug from stores where organization_id=?::uuid and lower(name)=lower(?) and archived_at is null and removed_at is null`,
            [organization.id, options.store],
          )
        )[0]
      : null;
    const existing = organization
      ? await db.execute(
          `select id,slug,name,status from products where organization_id=?::uuid and slug in (?) and removed_at is null`,
          [organization.id, projects.map((project) => project.slug)],
        )
      : [];
    const existingBySlug = new Map(existing.map((item: any) => [item.slug, item]));
    report.projects = report.projects.map((item: any) => ({
      ...item,
      action: existingBySlug.has(item.slug) ? 'UPDATE' : 'CREATE',
    }));
    report.plan = {
      organization: organization ? 'REUSE' : 'CREATE',
      store: store ? 'REUSE' : 'CREATE',
      productsToCreate: report.projects.filter((item: any) => item.action === 'CREATE').length,
      productsToUpdate: report.projects.filter((item: any) => item.action === 'UPDATE').length,
    };
    if (options.assetManifestOutput) {
      const assets: Record<string, Array<{ source: string; alt: string; key: string; url: string; hash: string }>> = {};
      const base = process.env.STORAGE_PUBLIC_URL;
      if (!base) throw new Error('Falta STORAGE_PUBLIC_URL para crear el manifiesto de recursos');
      for (const project of projects) {
        const prior = existingBySlug.get(project.slug) as any;
        if (!prior?.id) throw new Error(`No existe un producto previo para ${project.slug}`);
        assets[project.slug] = [];
        for (let index = 0; index < project.images.length; index += 1) {
          const image = project.images[index];
          const file = path.join(options.sourceRoot, 'public', image.source.replace(/^\//, ''));
          const optimized = await optimize(file);
          const key = `products/${prior.id}/maria-reyes/${String(index + 1).padStart(3, '0')}-${optimized.hash.slice(0, 16)}.webp`;
          assets[project.slug].push({ ...image, key, url: publicUrl(base, key), hash: optimized.hash });
        }
      }
      await fs.writeFile(options.assetManifestOutput, JSON.stringify(assets, null, 2));
      report.assetManifestOutput = options.assetManifestOutput;
    }
    report.status = 'PLANNED';
    await checkpoint();
    if (options.mode === 'plan') return;
    if (options.confirmation !== CONFIRMATION) {
      throw new Error(`Use --confirm ${CONFIRMATION} después de revisar el plan`);
    }

    if (!organization) {
      organization = await app.get(OrganizationsService).create({
        name: options.organization,
        plan: 'GRATIS',
        billingStatus: 'ACTIVE',
      });
    }
    if (!store) {
      store = await app.get(StoresService).create(
        {
          name: options.store,
          organizationId: organization.id,
          websiteUrl: options.websiteUrl || undefined,
        },
        { platform: true, role: 'SUPER_ADMIN', organizationId: null, storeId: null } as any,
      );
    }
    if (!store) throw new Error('No fue posible resolver la tienda destino');
    const resolvedStore = store;
    report.resolvedTarget = {
      organization: { id: organization.id, name: organization.name },
      store: { id: resolvedStore.id, name: resolvedStore.name },
    };

    const bucket = process.env.STORAGE_BUCKET;
    const region = process.env.STORAGE_REGION;
    const base = process.env.STORAGE_PUBLIC_URL;
    if (!bucket || !region || !base) throw new Error('Faltan STORAGE_BUCKET, STORAGE_REGION o STORAGE_PUBLIC_URL');
    const credentials =
      process.env.STORAGE_ACCESS_KEY_ID && process.env.STORAGE_SECRET_ACCESS_KEY
        ? { accessKeyId: process.env.STORAGE_ACCESS_KEY_ID, secretAccessKey: process.env.STORAGE_SECRET_ACCESS_KEY }
        : undefined;
    const s3 = new S3Client({
      region,
      endpoint: process.env.STORAGE_ENDPOINT || undefined,
      forcePathStyle: Boolean(process.env.STORAGE_ENDPOINT),
      credentials,
    });

    const prepared = [] as Array<
      Project & {
        id: string;
        uploadedImages: Array<{ source: string; alt: string; key: string; url: string; hash: string }>;
      }
    >;
    const assetManifest = options.assetManifest
      ? (JSON.parse(await fs.readFile(options.assetManifest, 'utf8')) as Record<
          string,
          Array<{ source: string; alt: string; key: string; url: string; hash: string }>
        >)
      : null;
    for (const project of projects) {
      const prior = existingBySlug.get(project.slug) as any;
      const id = prior?.id ?? randomUUID();
      const uploadedImages = [];
      if (assetManifest) {
        const assets = assetManifest[project.slug];
        if (!assets || assets.length !== project.images.length) {
          throw new Error(`El manifiesto no coincide con las imágenes de ${project.slug}`);
        }
        for (const asset of assets) {
          if (!(await exists(s3, bucket, asset.key))) throw new Error(`No existe en S3: ${asset.key}`);
          uploadedImages.push(asset);
        }
      }
      for (let index = 0; !assetManifest && index < project.images.length; index += 1) {
        const image = project.images[index];
        const file = path.join(options.sourceRoot, 'public', image.source.replace(/^\//, ''));
        const optimized = await optimize(file);
        const key = `products/${id}/maria-reyes/${String(index + 1).padStart(3, '0')}-${optimized.hash.slice(0, 16)}.webp`;
        if (!(await exists(s3, bucket, key))) {
          await s3.send(
            new PutObjectCommand({
              Bucket: bucket,
              Key: key,
              Body: optimized.bytes,
              ContentType: 'image/webp',
              CacheControl: 'public,max-age=31536000,immutable',
              Metadata: { project: project.slug },
            }),
          );
        }
        uploadedImages.push({ ...image, key, url: publicUrl(base, key), hash: optimized.hash });
      }
      prepared.push({ ...project, id, uploadedImages });
      report.currentProject = project.slug;
      await checkpoint();
    }

    const categorySpecs = [
      { slug: 'esculturas', name: 'Esculturas', description: 'Colección de esculturas de María Reyes.', sortOrder: 0 },
      { slug: 'fotografia', name: 'Fotografía', description: 'Series fotográficas de María Reyes.', sortOrder: 1 },
    ];
    const fieldSpecs = [
      { key: 'year', label: 'Año', type: 'NUMBER', unit: null, group: 'ficha-tecnica', order: 0 },
      { key: 'material', label: 'Material', type: 'TEXT', unit: null, group: 'ficha-tecnica', order: 1 },
      { key: 'technique', label: 'Técnica', type: 'TEXT', unit: null, group: 'ficha-tecnica', order: 2 },
      { key: 'height', label: 'Alto', type: 'NUMBER', unit: 'cm', group: 'dimensiones', order: 3 },
      { key: 'width', label: 'Ancho', type: 'NUMBER', unit: 'cm', group: 'dimensiones', order: 4 },
      { key: 'depth', label: 'Profundidad', type: 'NUMBER', unit: 'cm', group: 'dimensiones', order: 5 },
    ];

    await em.transactional(async (tx) => {
      const sql = tx.getConnection();
      await sql.execute('select pg_advisory_xact_lock(hashtext(?))', [`maria-reyes-import:${organization.id}`]);
      const categoryBySlug = new Map<string, any>();
      for (const category of categorySpecs) {
        const [existingCategory] = await sql.execute(
          `select id,name,slug from categories
           where organization_id=?::uuid and slug=? and removed_at is null limit 1`,
          [organization.id, category.slug],
        );
        const [row] = existingCategory
          ? await sql.execute(
              `update categories
               set name=?,description=?,kind='COLLECTION',public_label=?,sort_order=?,show_in_navigation=true,archived_at=null,updated_at=now()
               where id=?::uuid returning id,name,slug`,
              [category.name, category.description, category.name, category.sortOrder, existingCategory.id],
            )
          : await sql.execute(
              `insert into categories(id,name,slug,description,organization_id,kind,public_label,sort_order,show_in_navigation,created_at,updated_at)
               values(gen_random_uuid(),?,?,?,?::uuid,'COLLECTION',?,?,true,now(),now())
               returning id,name,slug`,
              [category.name, category.slug, category.description, organization.id, category.name, category.sortOrder],
            );
        categoryBySlug.set(category.slug, row);
      }
      const [channel] = await sql.execute(
        `insert into catalogue_channels(id,organization_id,store_id,key,name,is_default,active,sort_order,created_at,updated_at)
         values(gen_random_uuid(),?::uuid,?::uuid,'projects','Proyectos',true,true,0,now(),now())
         on conflict(store_id,key) do update set name=excluded.name,active=true,updated_at=now() returning id,key,name`,
        [organization.id, resolvedStore.id],
      );
      for (const category of categorySpecs) {
        const row = categoryBySlug.get(category.slug);
        await sql.execute(
          `insert into store_category_publications(id,organization_id,store_id,channel_id,category_id,public_label,placements,visible,sort_order,created_at,updated_at)
           values(gen_random_uuid(),?::uuid,?::uuid,?::uuid,?::uuid,?,?::jsonb,true,?,now(),now())
           on conflict(store_id,channel_id,category_id) do update set public_label=excluded.public_label,placements=excluded.placements,visible=true,sort_order=excluded.sort_order,updated_at=now()`,
          [
            organization.id,
            resolvedStore.id,
            channel.id,
            row.id,
            category.name,
            JSON.stringify(['CATALOG', 'NAVIGATION']),
            category.sortOrder,
          ],
        );
      }
      const definitionByKey = new Map<string, any>();
      for (const field of fieldSpecs) {
        const [definition] = await sql.execute(
          `insert into product_field_definitions(id,organization_id,key,label,type,unit,source,field_group,applicability,child_override_allowed,sort_order,created_at,updated_at)
           values(gen_random_uuid(),?::uuid,?,?,?,?,'CUSTOM',?,'BOTH',true,?,now(),now())
           on conflict(organization_id,key) do update set label=excluded.label,field_group=excluded.field_group,sort_order=excluded.sort_order,archived_at=null,updated_at=now()
           returning id,key,type`,
          [organization.id, field.key, field.label, field.type, field.unit, field.group, field.order],
        );
        if (definition.type !== field.type)
          throw new Error(`El campo ${field.key} ya existe con tipo ${definition.type}`);
        definitionByKey.set(field.key, definition);
        await sql.execute(
          `insert into store_field_settings(id,organization_id,store_id,definition_id,active,required,publicly_visible,importable,filterable,sort_order,created_at,updated_at)
           values(gen_random_uuid(),?::uuid,?::uuid,?::uuid,true,false,true,true,false,?,now(),now())
           on conflict(store_id,definition_id) do update set active=true,required=false,publicly_visible=true,importable=true,sort_order=excluded.sort_order,updated_at=now()`,
          [organization.id, resolvedStore.id, definition.id, field.order],
        );
      }
      for (const project of prepared) {
        const [existingProduct] = await sql.execute(
          `select id from products where organization_id=?::uuid and slug=? and removed_at is null`,
          [organization.id, project.slug],
        );
        if (existingProduct) {
          project.id = existingProduct.id;
          await sql.execute(
            `update products
             set name=?,description=?,status='PUBLISHED',sale_mode='ON_REQUEST',price=0,stock_quantity=0,track_inventory=false,archived_at=null,updated_at=now()
             where id=?::uuid`,
            [project.name, project.description, project.id],
          );
        } else {
          await sql.execute(
            `insert into products(id,name,slug,description,status,sale_mode,organization_id,price,stock_quantity,track_inventory,created_at,updated_at)
             values(?::uuid,?,?,?,'PUBLISHED','ON_REQUEST',?::uuid,0,0,false,now(),now())`,
            [project.id, project.name, project.slug, project.description, organization.id],
          );
        }
        await sql.execute(
          `insert into store_products(id,organization_id,store_id,product_id,published,price,stock_quantity,track_inventory,created_at,updated_at)
           values(gen_random_uuid(),?::uuid,?::uuid,?::uuid,true,null,0,false,now(),now())
           on conflict(store_id,product_id) do update set published=true,stock_quantity=0,track_inventory=false,updated_at=now()`,
          [organization.id, resolvedStore.id, project.id],
        );
        await sql.execute(
          `insert into product_categories(product_id,category_id) values(?::uuid,?::uuid) on conflict do nothing`,
          [project.id, categoryBySlug.get(project.categorySlug).id],
        );
        for (const [key, value] of Object.entries(project.fields)) {
          const definition = definitionByKey.get(key);
          if (!definition) continue;
          const isNumber = definition.type === 'NUMBER';
          await sql.execute(
            `insert into product_field_values(id,organization_id,product_id,definition_id,definition_type,value_text,value_number,created_at,updated_at)
             values(gen_random_uuid(),?::uuid,?::uuid,?::uuid,?,?,?,now(),now())
             on conflict(product_id,definition_id) do update set value_text=excluded.value_text,value_number=excluded.value_number,updated_at=now()`,
            [
              organization.id,
              project.id,
              definition.id,
              definition.type,
              isNumber ? null : String(value),
              isNumber ? Number(value) : null,
            ],
          );
        }
        const currentImages = await sql.execute(
          `select id,source_url,content_hash from product_images where product_id=?::uuid`,
          [project.id],
        );
        for (let index = 0; index < project.uploadedImages.length; index += 1) {
          const image = project.uploadedImages[index];
          const sourceUrl = `maria-reyes:${image.source}`;
          const current = currentImages.find(
            (item: any) => item.source_url === sourceUrl || item.content_hash === image.hash,
          );
          if (current) {
            await sql.execute(
              `update product_images set url=?,storage_key=?,source_url=?,content_hash=?,alt_text=?,is_primary=?,display_mode='COVER',sort_order=?,archived_at=null where id=?::uuid`,
              [image.url, image.key, sourceUrl, image.hash, image.alt, index === 0, index, current.id],
            );
          } else {
            await sql.execute(
              `insert into product_images(id,product_id,url,storage_key,source_url,content_hash,alt_text,is_primary,display_mode,sort_order,created_at)
               values(gen_random_uuid(),?::uuid,?,?,?,?,?,?,'COVER',?,now())`,
              [project.id, image.url, image.key, sourceUrl, image.hash, image.alt, index === 0, index],
            );
          }
        }
      }
    });

    const activeKeys = await db.execute(
      `select id,prefix from api_keys where store_id=?::uuid and name='maria-reyes-landing' and revoked_at is null`,
      [resolvedStore.id],
    );
    if (!activeKeys.length) {
      const created = await RequestContext.create(orm.em, () =>
        app.get(ApiKeysService).create('maria-reyes-landing', resolvedStore.id, undefined, ['CATALOGUE_READ']),
      );
      report.apiKey = { id: created.id, prefix: created.prefix, key: created.key, capabilities: created.capabilities };
      if (options.envOutput) {
        await fs.writeFile(options.envOutput, `CATALOGUER_API_KEY=${created.key}\nCATALOGUER_CHANNEL=projects\n`, {
          flag: 'wx',
        });
        report.apiKey.envOutput = options.envOutput;
      }
    } else {
      report.apiKey = { ...activeKeys[0], reused: true, note: 'El secreto existente no puede recuperarse.' };
    }
    app.get(CatalogueRevalidationService).request();
    await new Promise((resolve) => setTimeout(resolve, 3500));
    report.status = 'EXECUTED';
  } catch (error: any) {
    report.status = 'FAILED';
    report.errors.push({ name: error?.name, message: error?.message ?? String(error), stack: error?.stack });
    process.exitCode = 1;
  } finally {
    report.finishedAt = new Date().toISOString();
    await checkpoint();
    if (app) await app.close();
    console.log(`Estado: ${report.status}\nReporte: ${reportFile}\n${JSON.stringify(report.summary, null, 2)}`);
  }
}

if (require.main === module) void run();
