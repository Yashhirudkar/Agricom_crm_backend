import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/sequelize';
import { SidebarFolder } from '../models/sidebar-folder.model';
import { SidebarItem } from '../models/sidebar-item.model';
import { SystemAuditService } from './system-audit.service';
import { invalidateSidebarCache } from './system.service';

@Injectable()
export class SidebarService {
  constructor(
    @InjectModel(SidebarFolder)
    private readonly sidebarFolderModel: typeof SidebarFolder,
    @InjectModel(SidebarItem)
    private readonly sidebarItemModel: typeof SidebarItem,
    private readonly systemAuditService: SystemAuditService,
  ) {}

  async getTree(includeInactive: boolean = true) {
    const folderWhere: any = {};
    const itemWhere: any = {};
    if (!includeInactive) {
      folderWhere.is_active = true;
      itemWhere.is_active = true;
    }

    const folders = await this.sidebarFolderModel.findAll({
      where: folderWhere,
      order: [
        ['sort_order', 'ASC'],
        [{ model: SidebarItem, as: 'items' }, 'sort_order', 'ASC'],
      ],
      include: [
        {
          model: SidebarItem,
          as: 'items',
          where: itemWhere,
          required: false,
        },
      ],
    });

    const standaloneWhere: any = { folder_id: null };
    if (!includeInactive) {
      standaloneWhere.is_active = true;
    }

    const standaloneItems = await this.sidebarItemModel.findAll({
      where: standaloneWhere,
      order: [['sort_order', 'ASC']],
    });

    const mappedFolders = folders.map((f) => {
      const folderData: any = f.toJSON();
      folderData.icon_color = folderData.iconColor;
      folderData.is_collapsible = folderData.isCollapsible;
      folderData.is_active = f.is_active;
      if (folderData.items) {
        folderData.items = folderData.items.map((i: any) => {
          i.icon_color = i.iconColor;
          i.use_folder_color = i.useFolderColor;
          i.is_active = i.is_active;
          return i;
        });
      }
      return folderData;
    });

    if (standaloneItems.length > 0) {
      mappedFolders.push({
        id: 0,
        name: 'Standalone Items (Root)',
        icon_name: 'Layout',
        icon_color: '#6b7280',
        is_collapsible: false,
        is_active: true,
        items: standaloneItems.map((i) => {
          const itemData: any = i.toJSON();
          itemData.icon_color = itemData.iconColor;
          itemData.use_folder_color = itemData.useFolderColor;
          itemData.is_active = i.is_active;
          return itemData;
        }),
      });
    }

    return mappedFolders;
  }

  async createFolder(
    userId: number | null,
    dto: {
      name: string;
      icon_name?: string;
      icon_color?: string;
      is_collapsible?: boolean;
      sort_order?: number;
      is_active?: boolean;
    },
  ) {
    const t = await this.sidebarFolderModel.sequelize.transaction();
    try {
      const folder = await this.sidebarFolderModel.create(
        {
          name: dto.name,
          icon_name: dto.icon_name || null,
          iconColor: dto.icon_color || null,
          isCollapsible:
            dto.is_collapsible !== undefined ? dto.is_collapsible : false,
          sort_order: dto.sort_order || 0,
          is_active: dto.is_active !== undefined ? dto.is_active : true,
        },
        { transaction: t },
      );

      await this.systemAuditService.logAction(userId, 'SIDEBAR_FOLDER_CREATE', {
        folder,
      });
      await t.commit();
      invalidateSidebarCache();
      return folder;
    } catch (err) {
      await t.rollback();
      throw err;
    }
  }

  async createItem(
    userId: number | null,
    dto: {
      name: string;
      route: string;
      folder_id?: number;
      icon_name?: string;
      icon_color?: string;
      use_folder_color?: boolean;
      permission_link?: string;
      sort_order?: number;
      is_active?: boolean;
    },
  ) {
    const t = await this.sidebarItemModel.sequelize.transaction();
    try {
      const item = await this.sidebarItemModel.create(
        {
          name: dto.name,
          route: dto.route,
          folder_id: dto.folder_id || null,
          icon_name: dto.icon_name || null,
          iconColor: dto.icon_color || null,
          useFolderColor:
            dto.use_folder_color !== undefined ? dto.use_folder_color : true,
          permission_link: dto.permission_link || null,
          sort_order: dto.sort_order || 0,
          is_active: dto.is_active !== undefined ? dto.is_active : true,
        },
        { transaction: t },
      );

      await this.systemAuditService.logAction(userId, 'SIDEBAR_ITEM_CREATE', {
        item,
      });
      await t.commit();
      invalidateSidebarCache();
      return item;
    } catch (err) {
      await t.rollback();
      throw err;
    }
  }

  async updateFolder(
    userId: number | null,
    id: number,
    dto: {
      name?: string;
      icon_name?: string;
      icon_color?: string;
      is_collapsible?: boolean;
      is_active?: boolean;
    },
  ) {
    const folder = await this.sidebarFolderModel.findByPk(id);
    if (!folder) throw new NotFoundException('Folder not found');
    const updateData: any = { ...dto };
    if (dto.icon_color !== undefined) {
      updateData.iconColor = dto.icon_color;
      delete updateData.icon_color;
    }
    if (dto.is_collapsible !== undefined) {
      updateData.isCollapsible = dto.is_collapsible;
      delete updateData.is_collapsible;
    }
    if (dto.is_active !== undefined) {
      updateData.is_active = dto.is_active;
    }
    await folder.update(updateData);
    invalidateSidebarCache();
    await this.systemAuditService.logAction(userId, 'SIDEBAR_FOLDER_UPDATE', {
      id,
      dto,
    });
    return folder;
  }

  async updateItem(
    userId: number | null,
    id: number,
    dto: {
      name?: string;
      route?: string;
      icon_name?: string;
      icon_color?: string;
      use_folder_color?: boolean;
      permission_link?: string;
      is_active?: boolean;
    },
  ) {
    const item = await this.sidebarItemModel.findByPk(id);
    if (!item) throw new NotFoundException('Item not found');
    const updateData: any = { ...dto };
    if (dto.icon_color !== undefined) {
      updateData.iconColor = dto.icon_color;
      delete updateData.icon_color;
    }
    if (dto.use_folder_color !== undefined) {
      updateData.useFolderColor = dto.use_folder_color;
      delete updateData.use_folder_color;
    }
    if (dto.is_active !== undefined) {
      updateData.is_active = dto.is_active;
    }
    await item.update(updateData);
    invalidateSidebarCache();
    await this.systemAuditService.logAction(userId, 'SIDEBAR_ITEM_UPDATE', {
      id,
      dto,
    });
    return item;
  }

  async moveItem(
    userId: number | null,
    itemId: number,
    newFolderId: number | null,
  ) {
    const t = await this.sidebarItemModel.sequelize.transaction();
    try {
      const item = await this.sidebarItemModel.findByPk(itemId, {
        transaction: t,
      });
      if (!item) throw new NotFoundException('Item not found');

      if (newFolderId === 0) newFolderId = null;

      if (newFolderId !== null) {
        const folder = await this.sidebarFolderModel.findByPk(newFolderId, {
          transaction: t,
        });
        if (!folder) throw new NotFoundException('Target folder not found');
      }

      item.folder_id = newFolderId;
      await item.save({ transaction: t });

      await this.systemAuditService.logAction(userId, 'SIDEBAR_ITEM_MOVE', {
        id: itemId,
        newFolderId,
      });
      await t.commit();
      invalidateSidebarCache();
      return item;
    } catch (err) {
      await t.rollback();
      throw err;
    }
  }

  async reorder(
    userId: number | null,
    updates: { id: number; type: 'FOLDER' | 'ITEM'; sort_order: number }[],
  ) {
    const t = await this.sidebarFolderModel.sequelize.transaction();
    try {
      for (const update of updates) {
        if (update.type === 'FOLDER') {
          await this.sidebarFolderModel.update(
            { sort_order: update.sort_order },
            { where: { id: update.id }, transaction: t },
          );
        } else if (update.type === 'ITEM') {
          await this.sidebarItemModel.update(
            { sort_order: update.sort_order },
            { where: { id: update.id }, transaction: t },
          );
        }
      }

      await this.systemAuditService.logAction(userId, 'SIDEBAR_REORDER', {
        updates,
      });
      await t.commit();
      invalidateSidebarCache();
      return { success: true };
    } catch (err) {
      await t.rollback();
      throw err;
    }
  }

  async deleteFolder(userId: number | null, id: number) {
    const t = await this.sidebarFolderModel.sequelize.transaction();
    try {
      const folder = await this.sidebarFolderModel.findByPk(id, {
        transaction: t,
      });
      if (!folder) throw new NotFoundException('Folder not found');

      await this.sidebarItemModel.destroy({
        where: { folder_id: id },
        transaction: t,
      });
      await folder.destroy({ transaction: t });

      await this.systemAuditService.logAction(userId, 'SIDEBAR_FOLDER_DELETE', {
        id,
        name: folder.name,
      });
      await t.commit();
      invalidateSidebarCache();
      return { success: true };
    } catch (err) {
      await t.rollback();
      throw err;
    }
  }

  async deleteItem(userId: number | null, id: number) {
    const t = await this.sidebarItemModel.sequelize.transaction();
    try {
      const item = await this.sidebarItemModel.findByPk(id, { transaction: t });
      if (!item) throw new NotFoundException('Item not found');

      await item.destroy({ transaction: t });

      await this.systemAuditService.logAction(userId, 'SIDEBAR_ITEM_DELETE', {
        id,
        name: item.name,
      });
      await t.commit();
      invalidateSidebarCache();
      return { success: true };
    } catch (err) {
      await t.rollback();
      throw err;
    }
  }
}
