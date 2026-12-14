import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { DiscoveryService, MetadataScanner, Reflector } from '@nestjs/core';
import { PERMISSIONS_KEY } from '../../rbac/decorators/require-permission.decorator';
import { ErpMetadataService } from './erp-metadata.service';

describe('ErpMetadataService (Automatic ERP Discovery)', () => {
  it('discovers Sequelize models, foreign keys, enums, relationships, controllers, and CRUD capabilities dynamically', () => {
    class MockWarehouseController {
      findAll() {}
      approve() {}
    }
    Reflect.defineMetadata(PATH_METADATA, 'warehouses', MockWarehouseController);
    Reflect.defineMetadata(PATH_METADATA, '', MockWarehouseController.prototype.findAll);
    Reflect.defineMetadata(METHOD_METADATA, RequestMethod.GET, MockWarehouseController.prototype.findAll);
    Reflect.defineMetadata(PERMISSIONS_KEY, ['warehouses:read'], MockWarehouseController.prototype.findAll);

    Reflect.defineMetadata(PATH_METADATA, ':id/approve', MockWarehouseController.prototype.approve);
    Reflect.defineMetadata(METHOD_METADATA, RequestMethod.POST, MockWarehouseController.prototype.approve);
    Reflect.defineMetadata(PERMISSIONS_KEY, ['warehouses:approve'], MockWarehouseController.prototype.approve);

    const instance = new MockWarehouseController();

    const mockDiscovery = {
      getControllers: () => [
        {
          instance,
          metatype: MockWarehouseController,
          host: { metatype: { name: 'WarehouseModule' } },
        },
      ],
    } as unknown as DiscoveryService;

    const mockSequelize = {
      models: {
        Warehouse: {
          name: 'Warehouse',
          getTableName: () => 'warehouses',
          getAttributes: () => ({
            id: { type: { key: 'INTEGER' }, primaryKey: true, allowNull: false },
            name: { type: { key: 'STRING' }, unique: true, allowNull: false },
            status: {
              type: { key: 'ENUM', values: ['ACTIVE', 'INACTIVE'] },
              allowNull: false,
            },
            managerId: {
              type: { key: 'INTEGER' },
              references: { model: 'employees', key: 'id' },
            },
          }),
          associations: {
            manager: {
              target: { name: 'Employee' },
              associationType: 'BelongsTo',
              foreignKey: 'managerId',
              targetKey: 'id',
              as: 'manager',
            },
          },
        },
        Employee: {
          name: 'Employee',
          getTableName: () => 'employees',
          getAttributes: () => ({
            id: { type: { key: 'INTEGER' }, primaryKey: true, allowNull: false },
            firstName: { type: { key: 'STRING' }, allowNull: false },
          }),
          associations: {},
        },
      },
    } as any;

    const service = new ErpMetadataService(
      mockDiscovery,
      new MetadataScanner(),
      new Reflector(),
      mockSequelize,
    );

    const snapshot = service.getSnapshot(true);

    expect(snapshot.entityCount).toBe(2);
    expect(snapshot.endpointCount).toBe(2);
    expect(snapshot.relationshipCount).toBe(1);
    expect(snapshot.version).toHaveLength(64);

    const wh = snapshot.entities.find((e) => e.name === 'Warehouse');
    expect(wh).toBeDefined();
    expect(wh?.enums.status).toEqual(['ACTIVE', 'INACTIVE']);
    expect(wh?.foreignKeys).toEqual([
      { column: 'managerId', targetTable: 'employees', targetColumn: 'id' },
    ]);
    expect(wh?.crudCapabilities).toEqual(['APPROVE', 'READ']);

    const listEp = snapshot.endpoints.find((e) => e.path === '/warehouses');
    expect(listEp?.isCollectionGet).toBe(true);
    expect(listEp?.entityName).toBe('Warehouse');
    expect(listEp?.permissions).toEqual(['warehouses:read']);
  });
});
