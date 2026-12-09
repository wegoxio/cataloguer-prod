import ExcelJS = require('exceljs');
import { ConflictException, BadRequestException } from '@nestjs/common';
import { DesignhofMatrixImportService } from './designhof-matrix-import.service';

const headers = [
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

async function matrix(row: unknown[]): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Productos');
  sheet.addRow(headers);
  sheet.addRow(row);
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

describe('DesignhofMatrixImportService', () => {
  const service = new DesignhofMatrixImportService({} as never, {} as never, {} as never, {} as never);

  it('reads the exact DesignHof matrix contract', async () => {
    const rows = await (service as any).parse(
      await matrix(['Butaca', 'Descripción', 'Butacas|Mobiliario', 120, 99, 2, 'DH-01', 'PROV-01', '']),
    );

    expect(rows).toEqual([
      expect.objectContaining({
        excelRow: 2,
        name: 'Butaca',
        categories: ['Butacas', 'Mobiliario'],
        price: 120,
        salePrice: 99,
        stock: 2,
        sku: 'DH-01',
        manufacturerCode: 'PROV-01',
      }),
    ]);
  });

  it('rejects a modified platform identifier before touching the database', async () => {
    await expect(
      (service as any).parse(await matrix(['Butaca', '', '', 120, '', 2, '', '', 'not-an-id'])),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('refuses execution when the confirmed file digest does not match the preview', async () => {
    const file = {
      originalname: 'matriz.xlsx',
      buffer: await matrix(['Butaca', '', '', 120, '', 2, '', '', '']),
    };

    await expect(
      service.execute({ organizationId: 'company', file, expectedDigest: 'another-file', confirmed: true }),
    ).rejects.toBeInstanceOf(ConflictException);
  });
});
