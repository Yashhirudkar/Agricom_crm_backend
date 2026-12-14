import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  RequestMethod,
} from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { DiscoveryService, MetadataScanner, Reflector } from '@nestjs/core';
import { InjectConnection } from '@nestjs/sequelize';
import { createHash } from 'crypto';
import { Sequelize } from 'sequelize-typescript';
import { PERMISSIONS_KEY } from '../../rbac/decorators/require-permission.decorator';

export interface ErpColumnMetadata {
  name: string;
  field: string;
  type: string;
  primaryKey: boolean;
  unique: boolean;
  allowNull: boolean;
  enumValues: string[];
  references: { table: string; key: string } | null;
}

export interface ErpRelationshipMetadata {
  sourceEntity: string;
  targetEntity: string;
  associationType: string;
  foreignKey: string;
  targetKey: string | null;
  alias: string;
}

export interface ErpEntityMetadata {
  name: string;
  tableName: string;
  primaryKeys: string[];
  uniqueKeys: string[];
  displayFields: string[];
  searchFields: string[];
  statusFields: string[];
  ownerFields: string[];
  foreignKeys: Array<{
    column: string;
    targetTable: string;
    targetColumn: string;
  }>;
  enums: Record<string, string[]>;
  columns: ErpColumnMetadata[];
  crudCapabilities: string[];
}

export interface ErpEndpointMetadata {
  method: string;
  path: string;
  controller: string;
  moduleName: string;
  handler: string;
  permissions: string[];
  crudAction: string;
  isCollectionGet: boolean;
  pathParams: string[];
  entityName: string | null;
}

export interface ErpMetadataSnapshot {
  version: string;
  generatedAt: string;
  entityCount: number;
  endpointCount: number;
  relationshipCount: number;
  entities: ErpEntityMetadata[];
  relationships: ErpRelationshipMetadata[];
  endpoints: ErpEndpointMetadata[];
}

const REQUEST_METHOD_MAP: Record<number, string> = {
  [RequestMethod.GET]: 'GET',
  [RequestMethod.POST]: 'POST',
  [RequestMethod.PUT]: 'PUT',
  [RequestMethod.PATCH]: 'PATCH',
  [RequestMethod.DELETE]: 'DELETE',
  [RequestMethod.OPTIONS]: 'OPTIONS',
  [RequestMethod.HEAD]: 'HEAD',
  [RequestMethod.ALL]: 'ALL',
};

const DISPLAY_FIELD_REGEX =
  /(entityname|fullname|firstname|lastname|name|title|businessreference|contractnumber|pcnumber|invoicenumber|exportinvoiceno|packinglistnumber|enquirynumber|enquiryno|employeecode|email|code|subject|label)/i;

const STATUS_FIELD_REGEX =
  /(status|stage|state|isactive|isexecuted|iscompleted|isdeleted|approval|workflow|cancelled)/i;

const OWNER_FIELD_REGEX =
  /^(companyid|createdby|updatedby|assignedto|salesexecutiveid|employeeid|userid|ownerid|managerid|approverid|partnerid|buyerid|sellerid|brokerid)$/i;

@Injectable()
export class ErpMetadataService implements OnApplicationBootstrap {
  private readonly logger = new Logger(ErpMetadataService.name);
  private cachedSnapshot: ErpMetadataSnapshot | null = null;

  constructor(
    private readonly discoveryService: DiscoveryService,
    private readonly metadataScanner: MetadataScanner,
    private readonly reflector: Reflector,
    @InjectConnection() private readonly sequelize: Sequelize,
  ) {}

  onApplicationBootstrap(): void {
    const snap = this.buildSnapshot();
    this.logger.log(
      `Discovered ERP Knowledge Graph: entities=${snap.entityCount} endpoints=${snap.endpointCount} relationships=${snap.relationshipCount} version=${snap.version.slice(0, 12)}`,
    );
  }

  getSnapshot(forceRefresh = false): ErpMetadataSnapshot {
    if (!this.cachedSnapshot || forceRefresh) {
      return this.buildSnapshot();
    }
    return this.cachedSnapshot;
  }

  getVersionSummary(): {
    version: string;
    generatedAt: string;
    entityCount: number;
    endpointCount: number;
    relationshipCount: number;
  } {
    const snap = this.getSnapshot(false);
    return {
      version: snap.version,
      generatedAt: snap.generatedAt,
      entityCount: snap.entityCount,
      endpointCount: snap.endpointCount,
      relationshipCount: snap.relationshipCount,
    };
  }

  private normalizePathSegment(raw: string | string[] | undefined): string {
    if (!raw) return '';
    const first = Array.isArray(raw) ? raw[0] : raw;
    if (!first || first === '/') return '';
    return String(first).replace(/^\/+|\/+$/g, '');
  }

  private normalizeToken(text: string): string {
    return text.toLowerCase().replace(/[^a-z0-9]/g, '');
  }

  private singularizeToken(token: string): string {
    if (token.endsWith('ies') && token.length > 4) {
      return `${token.slice(0, -3)}y`;
    }
    if (token.endsWith('ses') && token.length > 4) {
      return token.slice(0, -2);
    }
    if (token.endsWith('s') && !token.endsWith('ss') && token.length > 3) {
      return token.slice(0, -1);
    }
    return token;
  }

  private inferCrudAction(
    httpMethod: string,
    fullPath: string,
    handlerName: string,
  ): string {
    const combined = `${fullPath} ${handlerName}`.toLowerCase();
    if (/\bapprove\b|approve/.test(combined)) return 'APPROVE';
    if (/\breject\b|reject/.test(combined)) return 'REJECT';
    if (/\bassign\b|handover/.test(combined)) return 'ASSIGN';
    if (/\bpdf\b/.test(combined)) return 'PDF';
    if (/\bexcel\b|\bxlsx\b|\bcsv\b/.test(combined)) return 'EXCEL';
    if (/\bexport\b/.test(combined)) return 'EXPORT';
    if (/\bimport\b/.test(combined)) return 'IMPORT';
    if (/\bemail\b|\bsend\b/.test(combined)) return 'EMAIL';
    if (/\bprint\b/.test(combined)) return 'PRINT';
    if (/\barchive\b/.test(combined)) return 'ARCHIVE';
    if (/\brestore\b/.test(combined)) return 'RESTORE';
    if (/\bstats\b|\bsummary\b|\bcount\b|\banalytics\b/.test(combined)) {
      return 'STATS';
    }
    switch (httpMethod) {
      case 'POST':
        return 'CREATE';
      case 'PUT':
      case 'PATCH':
        return 'UPDATE';
      case 'DELETE':
        return 'DELETE';
      default:
        return 'READ';
    }
  }

  private resolveEntityNameForEndpoint(
    controllerName: string,
    fullPath: string,
    entityLookup: Map<string, string>,
  ): string | null {
    const cleanedController = this.normalizeToken(
      controllerName.replace(/Controller$/i, ''),
    );
    const controllerCandidates = [
      cleanedController,
      this.singularizeToken(cleanedController),
    ];
    for (const c of controllerCandidates) {
      if (entityLookup.has(c)) {
        return entityLookup.get(c) ?? null;
      }
    }

    const segments = fullPath
      .split('/')
      .filter((seg) => seg && !seg.startsWith(':'));
    for (let i = segments.length - 1; i >= 0; i--) {
      const segNorm = this.normalizeToken(segments[i]);
      for (const cand of [segNorm, this.singularizeToken(segNorm)]) {
        if (entityLookup.has(cand)) {
          return entityLookup.get(cand) ?? null;
        }
      }
    }
    return null;
  }

  buildSnapshot(): ErpMetadataSnapshot {
    const entities: ErpEntityMetadata[] = [];
    const relationships: ErpRelationshipMetadata[] = [];
    const entityLookup = new Map<string, string>();
    const stemEntityLookup = new Map<string, string>();
    const crudMap = new Map<string, Set<string>>();

    const models = Object.values(this.sequelize?.models ?? {});
    for (const model of models) {
      const rawAttrs =
        typeof model.getAttributes === 'function'
          ? model.getAttributes()
          : (model as unknown as { rawAttributes?: Record<string, any> })
              .rawAttributes || {};
      const tableName =
        typeof model.getTableName === 'function'
          ? String(model.getTableName())
          : model.tableName || model.name;

      const primaryKeys: string[] = [];
      const uniqueKeys: string[] = [];
      const displayFields: string[] = [];
      const searchFields: string[] = [];
      const statusFields: string[] = [];
      const ownerFields: string[] = [];
      const foreignKeys: Array<{
        column: string;
        targetTable: string;
        targetColumn: string;
      }> = [];
      const enums: Record<string, string[]> = {};
      const columns: ErpColumnMetadata[] = [];

      for (const [attrName, attrDef] of Object.entries(rawAttrs)) {
        const def = attrDef as Record<string, any>;
        const dataTypeObj = def?.type;
        const typeStr = dataTypeObj?.key
          ? String(dataTypeObj.key)
          : String(dataTypeObj || 'UNKNOWN');
        const enumValues: string[] = Array.isArray(dataTypeObj?.values)
          ? dataTypeObj.values.map((v: unknown) => String(v))
          : Array.isArray(def?.values)
            ? def.values.map((v: unknown) => String(v))
            : [];

        const primaryKey = Boolean(def?.primaryKey);
        const unique = Boolean(def?.unique);
        const allowNull = def?.allowNull !== false;

        let references: { table: string; key: string } | null = null;
        if (def?.references && typeof def.references === 'object') {
          const refModel = def.references.model;
          const refTable =
            typeof refModel === 'string'
              ? refModel
              : typeof refModel === 'object' && refModel?.tableName
                ? String(refModel.tableName)
                : String(refModel || '');
          references = {
            table: refTable,
            key: String(def.references.key || 'id'),
          };
          foreignKeys.push({
            column: attrName,
            targetTable: refTable,
            targetColumn: String(def.references.key || 'id'),
          });
        }

        if (primaryKey) primaryKeys.push(attrName);
        if (unique) uniqueKeys.push(attrName);
        if (enumValues.length > 0) enums[attrName] = enumValues;
        if (DISPLAY_FIELD_REGEX.test(attrName)) displayFields.push(attrName);
        if (STATUS_FIELD_REGEX.test(attrName)) statusFields.push(attrName);
        if (OWNER_FIELD_REGEX.test(attrName)) ownerFields.push(attrName);

        if (
          /STRING|TEXT|CHAR|CITEXT/i.test(typeStr) &&
          !/password|token|secret|hash/i.test(attrName)
        ) {
          searchFields.push(attrName);
        }

        columns.push({
          name: attrName,
          field: String(def?.field || attrName),
          type: typeStr,
          primaryKey,
          unique,
          allowNull,
          enumValues,
          references,
        });
      }

      const entityName = model.name;
      const normName = this.normalizeToken(entityName);
      const normTable = this.normalizeToken(tableName);
      entityLookup.set(normName, entityName);
      entityLookup.set(this.singularizeToken(normName), entityName);
      entityLookup.set(normTable, entityName);
      entityLookup.set(this.singularizeToken(normTable), entityName);
      const stemParts = entityName
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .toLowerCase()
        .split(/\s+/);
      if (
        stemParts.length >= 2 &&
        ['record', 'request', 'log', 'config', 'setting'].includes(
          stemParts[stemParts.length - 1],
        )
      ) {
        stemEntityLookup.set(this.normalizeToken(stemParts[0]), entityName);
      }
      crudMap.set(entityName, new Set<string>());

      for (const assoc of Object.values(model.associations ?? {})) {
        const assocObj = assoc as unknown as Record<string, any>;
        const targetEntity = assocObj?.target?.name;
        if (!targetEntity) continue;
        relationships.push({
          sourceEntity: entityName,
          targetEntity: String(targetEntity),
          associationType: String(assocObj.associationType || 'Association'),
          foreignKey: String(assocObj.foreignKey || ''),
          targetKey: assocObj.targetKey ? String(assocObj.targetKey) : null,
          alias: String(assocObj.as || ''),
        });
      }

      entities.push({
        name: entityName,
        tableName,
        primaryKeys,
        uniqueKeys,
        displayFields,
        searchFields,
        statusFields,
        ownerFields,
        foreignKeys,
        enums,
        columns,
        crudCapabilities: [],
      });
    }

    const endpoints: ErpEndpointMetadata[] = [];
    const controllers = this.discoveryService?.getControllers?.() ?? [];
    for (const wrapper of controllers) {
      const { instance, metatype, host } = wrapper;
      if (!instance || typeof instance !== 'object' || !metatype) continue;
      if (metatype.name === 'ErpMetadataController') continue;

      const controllerPath = this.normalizePathSegment(
        this.reflector.get<string | string[]>(PATH_METADATA, metatype),
      );
      const prototype = Object.getPrototypeOf(instance);
      const methodNames = this.metadataScanner.getAllMethodNames(prototype);
      const moduleName = host?.metatype?.name || 'AppModule';

      for (const methodName of methodNames) {
        const handlerFn = instance[methodName];
        if (typeof handlerFn !== 'function') continue;

        const httpMethodNum = this.reflector.get<number>(
          METHOD_METADATA,
          handlerFn,
        );
        if (httpMethodNum === undefined || httpMethodNum === null) continue;

        const httpMethod =
          REQUEST_METHOD_MAP[httpMethodNum] ?? String(httpMethodNum);
        const routeSegment = this.normalizePathSegment(
          this.reflector.get<string | string[]>(PATH_METADATA, handlerFn),
        );
        const parts = [controllerPath, routeSegment].filter(Boolean);
        const fullPath = `/${parts.join('/')}`.replace(/\/+/g, '/');

        const permissions =
          this.reflector.get<string[]>(PERMISSIONS_KEY, handlerFn) ?? [];
        const pathParams = Array.from(fullPath.matchAll(/:([A-Za-z0-9_]+)/g)).map(
          (m) => m[1],
        );
        const crudAction = this.inferCrudAction(
          httpMethod,
          fullPath,
          methodName,
        );
        const isCollectionGet =
          httpMethod === 'GET' &&
          pathParams.length === 0 &&
          crudAction !== 'STATS';
        const entityName = this.resolveEntityNameForEndpoint(
          metatype.name,
          fullPath,
          entityLookup,
        ) ?? this.resolveEntityNameForEndpoint(
          metatype.name,
          fullPath,
          stemEntityLookup,
        );
        if (entityName && crudMap.has(entityName)) {
          crudMap.get(entityName)?.add(crudAction);
        }

        endpoints.push({
          method: httpMethod,
          path: fullPath,
          controller: metatype.name,
          moduleName,
          handler: methodName,
          permissions,
          crudAction,
          isCollectionGet,
          pathParams,
          entityName,
        });
      }
    }

    for (const entity of entities) {
      entity.crudCapabilities = Array.from(
        crudMap.get(entity.name) ?? [],
      ).sort();
    }

    entities.sort((a, b) => a.name.localeCompare(b.name));
    endpoints.sort((a, b) =>
      `${a.path}:${a.method}`.localeCompare(`${b.path}:${b.method}`),
    );
    relationships.sort((a, b) =>
      `${a.sourceEntity}->${a.targetEntity}:${a.foreignKey}`.localeCompare(
        `${b.sourceEntity}->${b.targetEntity}:${b.foreignKey}`,
      ),
    );

    const fingerprintInput = JSON.stringify({
      entities: entities.map((e) => ({
        name: e.name,
        table: e.tableName,
        cols: e.columns.map((c) => `${c.name}:${c.type}`).sort(),
      })),
      endpoints: endpoints.map((ep) => `${ep.method}:${ep.path}`),
      relationships: relationships.map(
        (r) => `${r.sourceEntity}:${r.associationType}:${r.targetEntity}:${r.foreignKey}`,
      ),
    });
    const version = createHash('sha256')
      .update(fingerprintInput)
      .digest('hex');

    const snapshot: ErpMetadataSnapshot = {
      version,
      generatedAt: new Date().toISOString(),
      entityCount: entities.length,
      endpointCount: endpoints.length,
      relationshipCount: relationships.length,
      entities,
      relationships,
      endpoints,
    };
    this.cachedSnapshot = snapshot;
    return snapshot;
  }
}
