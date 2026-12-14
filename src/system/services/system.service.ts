import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/sequelize';
import { SidebarFolder } from '../models/sidebar-folder.model';
import { SidebarItem } from '../models/sidebar-item.model';
import { ClientFolderAccess } from '../../clients/models/client-folder-access.model';
import { ClientItemAccess } from '../../clients/models/client-item-access.model';
import { TtlCache } from '../../common/utils/ttl-cache';

const sidebarCache = new TtlCache<any>(60_000, 500);

export function invalidateSidebarCache(clientId?: number): void {
  if (clientId !== undefined) {
    sidebarCache.delete(`client:${clientId}`);
  } else {
    sidebarCache.clear();
  }
}

@Injectable()
export class SystemService {
  constructor(
    @InjectModel(SidebarFolder)
    private readonly sidebarFolderModel: typeof SidebarFolder,
    @InjectModel(SidebarItem)
    private readonly sidebarItemModel: typeof SidebarItem,
    @InjectModel(ClientFolderAccess)
    private readonly clientFolderAccessModel: typeof ClientFolderAccess,
    @InjectModel(ClientItemAccess)
    private readonly clientItemAccessModel: typeof ClientItemAccess,
  ) {}

  async getSidebar(user: any) {
    // Check if Super Admin or Client Admin (both bypass client-level access filtering)
    const isSuperAdmin =
      user.type === 'super_admin' || user.type === 'client_admin';
    const clientId = user.clientId;
    if (!isSuperAdmin && !clientId) {
      return { folders: [], standaloneItems: [] };
    }

    const cacheKey = isSuperAdmin ? 'admin' : `client:${clientId}`;
    const cached = sidebarCache.get(cacheKey);
    if (cached) return cached;

    const [folders, standaloneItems, clientAccess] = await Promise.all([
      this.sidebarFolderModel.findAll({
        where: { is_active: true },
        order: [['sort_order', 'ASC']],
        include: [
          {
            model: SidebarItem,
            where: { is_active: true },
            required: false,
          },
        ],
      }),
      this.sidebarItemModel.findAll({
        where: { is_active: true, folder_id: null },
        order: [['sort_order', 'ASC']],
      }),
      isSuperAdmin
        ? Promise.resolve(null)
        : Promise.all([
            this.clientFolderAccessModel.findAll({
              where: { client_id: clientId },
              attributes: ['folder_id'],
              raw: true,
            }),
            this.clientItemAccessModel.findAll({
              where: { client_id: clientId },
              attributes: ['item_id'],
              raw: true,
            }),
          ]),
    ]);

    // Sort items within folders
    folders.forEach((f) => {
      if (f.items) {
        f.items.sort((a, b) => a.sort_order - b.sort_order);
      }
    });

    const mapFolder = (f: any) => {
      const jsonF = f.toJSON ? f.toJSON() : { ...f };
      jsonF.icon_color = jsonF.iconColor;
      jsonF.is_collapsible = jsonF.isCollapsible;
      if (jsonF.items) {
        jsonF.items = jsonF.items.map((i: any) => {
          const jsonI = i.toJSON ? i.toJSON() : { ...i };
          jsonI.icon_color = jsonI.iconColor;
          jsonI.use_folder_color = jsonI.useFolderColor;
          if (
            jsonI.useFolderColor === true ||
            jsonI.useFolderColor === null ||
            jsonI.useFolderColor === undefined
          ) {
            jsonI.final_color = jsonF.iconColor;
          } else {
            jsonI.final_color = jsonI.iconColor;
          }
          return jsonI;
        });
      }
      return jsonF;
    };

    const mapStandalone = (i: any) => {
      const jsonI = i.toJSON ? i.toJSON() : { ...i };
      jsonI.icon_color = jsonI.iconColor;
      jsonI.use_folder_color = jsonI.useFolderColor;
      jsonI.final_color = jsonI.iconColor;
      return jsonI;
    };

    if (isSuperAdmin) {
      return sidebarCache.set(cacheKey, {
        folders: folders.map(mapFolder),
        standaloneItems: standaloneItems.map(mapStandalone),
      });
    }

    const [folderAccessRows, itemAccessRows] = clientAccess!;
    const allowedFolderIds = new Set(folderAccessRows.map((a) => a.folder_id));
    const allowedItemIds = new Set(itemAccessRows.map((a) => a.item_id));

    const filteredFolders = folders
      .filter((f) => allowedFolderIds.has(f.id))
      .map((f) => {
        const jsonF = mapFolder(f);
        jsonF.items = (jsonF.items || []).filter((i: any) =>
          allowedItemIds.has(i.id),
        );
        return jsonF;
      });

    const filteredStandaloneItems = standaloneItems
      .filter((i) => allowedItemIds.has(i.id))
      .map(mapStandalone);

    return sidebarCache.set(cacheKey, {
      folders: filteredFolders,
      standaloneItems: filteredStandaloneItems,
    });
  }
}
