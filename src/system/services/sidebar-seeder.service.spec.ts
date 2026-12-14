import { SidebarSeederService } from './sidebar-seeder.service';

describe('SidebarSeederService', () => {
  it('grants client_item_access for Proforma Invoice using created_at and WHERE NOT EXISTS', async () => {
    const queries: Array<{ sql: string; options: any }> = [];
    const mockSequelize = {
      query: jest.fn(async (sql: string, options?: any) => {
        queries.push({ sql, options });
        if (sql.includes('SELECT id FROM clients')) {
          return [{ id: 2 }];
        }
        return [];
      }),
    };

    const mockSidebarFolderModel = {
      findOne: jest.fn().mockResolvedValue({ id: 11, name: 'Documents' }),
    };

    const itemByRoute: Record<string, any> = {
      '/documents/proforma-invoices': {
        id: 55,
        name: 'Proforma Invoice',
        route: '/documents/proforma-invoices',
        folder_id: 11,
        icon_name: 'FileSpreadsheet',
        sort_order: 5,
        permission_link: 'export_invoice:view',
        save: jest.fn(),
      },
      '/documents/shipment-stuffing-execution': {
        id: 51,
        name: 'Stuffing Documents',
        route: '/documents/shipment-stuffing-execution',
        folder_id: 11,
        icon_name: 'FileText',
        permission_link: 'shipment_stuffing_execution:view',
        save: jest.fn(),
      },
      '/documents/export-invoices': {
        id: 52,
        name: 'Export Invoice',
        route: '/documents/export-invoices',
        folder_id: 11,
        icon_name: 'Receipt',
        permission_link: 'export_invoice:view',
        save: jest.fn(),
      },
      '/documents/packing-lists': {
        id: 54,
        name: 'Packing List',
        route: '/documents/packing-lists',
        folder_id: 11,
        icon_name: 'ClipboardList',
        permission_link: 'packing_list:view',
        save: jest.fn(),
      },
    };

    const mockSidebarItemModel = {
      sequelize: mockSequelize,
      findAll: jest.fn(async ({ where }: any) => {
        const item = itemByRoute[where?.route];
        return item ? [item] : [];
      }),
    };

    const service = new SidebarSeederService(
      mockSidebarFolderModel as any,
      mockSidebarItemModel as any,
    );

    await (service as any).syncDocumentsSidebarItem();

    const piAccessQuery = queries.find(
      (q) =>
        q.sql.includes('INSERT INTO client_item_access') &&
        q.options?.replacements?.itemId === 55 &&
        q.options?.replacements?.clientId === 2,
    );

    expect(piAccessQuery).toBeDefined();
    expect(piAccessQuery!.sql).toContain('created_at');
    expect(piAccessQuery!.sql).toContain('WHERE NOT EXISTS');
    expect(piAccessQuery!.sql).not.toContain('"createdAt"');
    expect(piAccessQuery!.sql).not.toContain('ON CONFLICT');
  });
});
