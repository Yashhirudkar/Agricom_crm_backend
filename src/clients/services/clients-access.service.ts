import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/sequelize';
import { ClientFolderAccess } from '../models/client-folder-access.model';
import { ClientItemAccess } from '../models/client-item-access.model';
import { ClientModuleAccess } from '../models/client-module-access.model';
import { ClientActionAccess } from '../models/client-action-access.model';
import { Client } from '../models/client.model';
import { SystemAuditService } from '../../system/services/system-audit.service';
import { invalidateSidebarCache } from '../../system/services/system.service';

@Injectable()
export class ClientsAccessService {
  constructor(
    @InjectModel(Client)
    private readonly clientModel: typeof Client,
    @InjectModel(ClientFolderAccess)
    private readonly clientFolderAccessModel: typeof ClientFolderAccess,
    @InjectModel(ClientItemAccess)
    private readonly clientItemAccessModel: typeof ClientItemAccess,
    @InjectModel(ClientModuleAccess)
    private readonly clientModuleAccessModel: typeof ClientModuleAccess,
    @InjectModel(ClientActionAccess)
    private readonly clientActionAccessModel: typeof ClientActionAccess,
    private readonly systemAuditService: SystemAuditService,
  ) {}

  async updateAccessConfig(
    userId: number | null,
    clientId: number,
    dto: {
      folder_ids: number[];
      item_ids: number[];
      module_ids: number[];
      action_ids: number[];
    },
  ) {
    const client = await this.clientModel.findByPk(clientId);
    if (!client) throw new NotFoundException('Client not found');

    // Clear old mappings concurrently
    await Promise.all([
      this.clientFolderAccessModel.destroy({ where: { client_id: clientId } }),
      this.clientItemAccessModel.destroy({ where: { client_id: clientId } }),
      this.clientModuleAccessModel.destroy({ where: { client_id: clientId } }),
      this.clientActionAccessModel.destroy({ where: { client_id: clientId } }),
    ]);

    const validFolderIds = (dto.folder_ids || []).filter((id) => id > 0);
    const validItemIds = (dto.item_ids || []).filter((id) => id > 0);
    const validModuleIds = (dto.module_ids || []).filter((id) => id > 0);
    const validActionIds = (dto.action_ids || []).filter((id) => id > 0);
    const now = new Date();

    await Promise.all([
      validFolderIds.length > 0
        ? this.clientFolderAccessModel.bulkCreate(
            validFolderIds.map(
              (id) =>
                ({
                  client_id: clientId,
                  folder_id: id,
                  created_at: now,
                }) as any,
            ),
            { fields: ['client_id', 'folder_id', 'created_at'] },
          )
        : Promise.resolve(),
      validItemIds.length > 0
        ? this.clientItemAccessModel.bulkCreate(
            validItemIds.map(
              (id) =>
                ({
                  client_id: clientId,
                  item_id: id,
                  created_at: now,
                }) as any,
            ),
            { fields: ['client_id', 'item_id', 'created_at'] },
          )
        : Promise.resolve(),
      validModuleIds.length > 0
        ? this.clientModuleAccessModel.bulkCreate(
            validModuleIds.map(
              (id) =>
                ({
                  client_id: clientId,
                  module_id: id,
                  created_at: now,
                }) as any,
            ),
            { fields: ['client_id', 'module_id', 'created_at'] },
          )
        : Promise.resolve(),
      validActionIds.length > 0
        ? this.clientActionAccessModel.bulkCreate(
            validActionIds.map(
              (id) =>
                ({
                  client_id: clientId,
                  resource_action_id: id,
                  created_at: now,
                }) as any,
            ),
            { fields: ['client_id', 'resource_action_id', 'created_at'] },
          )
        : Promise.resolve(),
    ]);

    invalidateSidebarCache(clientId);

    await this.systemAuditService.logAction(userId, 'CLIENT_ACCESS_UPDATE', {
      clientId,
      dto,
    });
    return {
      success: true,
      message: 'Client access config updated successfully',
    };
  }

  async getAccessConfig(clientId: number): Promise<Client> {
    const client = await this.clientModel.findByPk(clientId, {
      attributes: { exclude: ['password'] },
      include: ['folderAccess', 'itemAccess', 'moduleAccess', 'actionAccess'],
    });
    if (!client) throw new NotFoundException('Client not found');
    return client;
  }
}
