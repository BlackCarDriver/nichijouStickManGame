/**
 * 数据校验器（纯逻辑，不依赖 Phaser / Vite / DOM）。
 *
 * 三个消费方共用：
 * 1. 游戏启动时（可选）快速自检
 * 2. 编辑器保存前实时提示
 * 3. CLI：`npm run validate`（AI Agent 改完地图后的护栏）
 *
 * 设计原则：错误尽量精确到「哪个字段」+「为什么」，方便人和 AI 直接修复。
 */
import type { MapData, MapObject } from './MapFormat';
import { MAP_FORMAT_VERSION } from './MapFormat';
import type { PrefabData } from './PrefabFormat';
import { PREFAB_FORMAT_VERSION } from './PrefabFormat';
import { expandPrefab } from './PrefabExpand';
import type { MaterialsFile } from '../config/materials';

export interface Issue {
  level: 'error' | 'warn';
  /** 数据路径，如 "objects[3].material" */
  path: string;
  message: string;
}

export interface ValidateContext {
  materialIds: string[];
  prefabs: Record<string, PrefabData>;
  /** 可用道具 id（data/items.json）。提供时校验 map.items[].type */
  itemIds?: string[];
  /** 可用武器 id（data/weapons.json）。提供时校验 map.weapons[].type */
  weaponIds?: string[];
}

/** 单张地图的物理体数量超过该值时给出警告（Matter 性能考虑） */
const BODY_COUNT_WARN = 200;

const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function err(path: string, message: string): Issue {
  return { level: 'error', path, message };
}
function warn(path: string, message: string): Issue {
  return { level: 'warn', path, message };
}

export function issueSummary(issues: Issue[]): { errors: number; warns: number } {
  let errors = 0;
  let warns = 0;
  for (const i of issues) i.level === 'error' ? errors++ : warns++;
  return { errors, warns };
}

/** 校验单个地图物体（也用于预制件部件） */
function validateObject(obj: unknown, path: string, ctx: ValidateContext, issues: Issue[]): void {
  if (!obj || typeof obj !== 'object') {
    issues.push(err(path, '不是对象'));
    return;
  }
  const o = obj as Record<string, unknown>;
  const type = o.type;
  if (type !== 'rect' && type !== 'circle' && type !== 'polygon') {
    issues.push(err(`${path}.type`, `未知形状类型 "${String(type)}"（应为 rect / circle / polygon）`));
    return;
  }

  if (typeof o.material !== 'string' || !ctx.materialIds.includes(o.material)) {
    issues.push(
      err(
        `${path}.material`,
        `未知材质 "${String(o.material)}"（可用：${ctx.materialIds.join(', ')}）`,
      ),
    );
  }

  for (const key of ['x', 'y'] as const) {
    if (!isFiniteNumber(o[key])) issues.push(err(`${path}.${key}`, '必须是有限数字'));
  }
  if (o.angle !== undefined && !isFiniteNumber(o.angle)) {
    issues.push(err(`${path}.angle`, '必须是有限数字（度）'));
  }
  if (o.layer !== undefined && o.layer !== 'solid' && o.layer !== 'decor') {
    issues.push(err(`${path}.layer`, `必须是 "solid" 或 "decor"`));
  }
  if (o.color !== undefined && (typeof o.color !== 'string' || !/^#?[0-9a-fA-F]{6}$/.test(o.color))) {
    issues.push(err(`${path}.color`, '颜色必须是 hex 字符串，如 "#8b5a2b"'));
  }
  if (o.label !== undefined) {
    const lb = o.label as Record<string, unknown> | null;
    if (!lb || typeof lb !== 'object') {
      issues.push(err(`${path}.label`, '文字配置必须是对象'));
    } else {
      if (typeof lb.text !== 'string' || lb.text.trim() === '') {
        issues.push(warn(`${path}.label.text`, '文案为空：不会显示文字（可以直接删掉 label）'));
      }
      if (lb.size !== undefined && (!isFiniteNumber(lb.size) || lb.size < 4 || lb.size > 400)) {
        issues.push(err(`${path}.label.size`, '字号必须是 4~400 的数字'));
      }
      if (lb.color !== undefined && (typeof lb.color !== 'string' || !/^#?[0-9a-fA-F]{6}$/.test(lb.color))) {
        issues.push(err(`${path}.label.color`, '颜色必须是 hex 字符串，如 "#ffffff"'));
      }
      const anchors = [
        'center', 'top', 'bottom', 'left', 'right',
        'topLeft', 'topRight', 'bottomLeft', 'bottomRight',
      ];
      if (lb.anchor !== undefined && !anchors.includes(String(lb.anchor))) {
        issues.push(err(`${path}.label.anchor`, `位置只能是：${anchors.join(' / ')}`));
      }
    }
  }
  if (o.oneWay === true && o.layer === 'decor') {
    issues.push(warn(`${path}.oneWay`, 'decor 图层没有物理体，oneWay 不会生效'));
  }

  if (type === 'rect') {
    if (!isFiniteNumber(o.w) || o.w <= 0) issues.push(err(`${path}.w`, '矩形宽度必须 > 0'));
    if (!isFiniteNumber(o.h) || o.h <= 0) issues.push(err(`${path}.h`, '矩形高度必须 > 0'));
  } else if (type === 'circle') {
    if (!isFiniteNumber(o.radius) || o.radius <= 0) issues.push(err(`${path}.radius`, '半径必须 > 0'));
  } else {
    const verts = o.vertices as Array<{ x: number; y: number }> | undefined;
    const sides = o.sides as number | undefined;
    if (verts) {
      if (!Array.isArray(verts) || verts.length < 3) {
        issues.push(err(`${path}.vertices`, '多边形至少需要 3 个顶点'));
      } else if (verts.some((v) => !isFiniteNumber(v?.x) || !isFiniteNumber(v?.y))) {
        issues.push(err(`${path}.vertices`, '顶点必须是有限数字'));
      } else if (Math.abs(polygonArea(verts)) < 1) {
        issues.push(err(`${path}.vertices`, '多边形面积接近 0（顶点退化/共线）'));
      }
    } else if (sides !== undefined) {
      if (!isFiniteNumber(sides) || sides < 3 || !Number.isInteger(sides)) {
        issues.push(err(`${path}.sides`, '正多边形边数必须是 >= 3 的整数'));
      }
      if (!isFiniteNumber(o.radius) || (o.radius as number) <= 0) {
        issues.push(err(`${path}.radius`, '正多边形半径必须 > 0'));
      }
    } else {
      issues.push(err(`${path}`, 'polygon 需要 vertices 或 sides+radius'));
    }
  }
}

function polygonArea(verts: Array<{ x: number; y: number }>): number {
  let area = 0;
  for (let i = 0; i < verts.length; i++) {
    const a = verts[i];
    const b = verts[(i + 1) % verts.length];
    area += a.x * b.y - b.x * a.y;
  }
  return area / 2;
}

/** 校验一张地图 */
export function validateMap(map: unknown, ctx: ValidateContext): Issue[] {
  const issues: Issue[] = [];
  if (!map || typeof map !== 'object') {
    return [err('map', '不是对象')];
  }
  const m = map as Record<string, unknown>;

  if (m.version !== MAP_FORMAT_VERSION) {
    issues.push(
      err('version', `地图版本 ${String(m.version)} 与当前支持版本 ${MAP_FORMAT_VERSION} 不一致`),
    );
  }
  if (typeof m.name !== 'string' || m.name.trim() === '') {
    issues.push(err('name', '地图名不能为空'));
  }
  if (!isFiniteNumber(m.width) || m.width <= 0) issues.push(err('width', '地图宽度必须 > 0'));
  if (!isFiniteNumber(m.height) || m.height <= 0) issues.push(err('height', '地图高度必须 > 0'));

  // ---- 对局模式（可选；不填 = random） ----
  const MAP_MODES = ['random', 'ffa', 'tdm'];
  if (m.mode !== undefined && !MAP_MODES.includes(String(m.mode))) {
    issues.push(err('mode', `mode 只能是 ${MAP_MODES.join(' / ')}（当前 ${JSON.stringify(m.mode)}）`));
  }

  // ---- 命数（可选；不填 = 1） ----
  if (m.lives !== undefined) {
    if (!isFiniteNumber(m.lives) || m.lives < 0 || !Number.isInteger(m.lives)) {
      issues.push(err('lives', '命数必须是 >= 0 的整数（0 = 一命到底）'));
    } else if (m.lives > 20) {
      issues.push(warn('lives', '命数超过 20 会让一局非常长，确认是有意为之？'));
    }
  }

  // ---- 出生点 ----
  const spawns = m.spawnPoints;
  if (!Array.isArray(spawns) || spawns.length === 0) {
    issues.push(err('spawnPoints', '至少需要 1 个出生点'));
  } else {
    spawns.forEach((s, i) => {
      if (!isFiniteNumber(s?.x) || !isFiniteNumber(s?.y)) {
        issues.push(err(`spawnPoints[${i}]`, '出生点坐标必须是有限数字'));
      }
    });
    if (spawns.length < 2) {
      issues.push(warn('spawnPoints', '双人对战建议至少 2 个出生点'));
    }
    if (spawns.length < 4) {
      issues.push(warn('spawnPoints', '多人乱斗建议至少 4 个出生点（人数超过时会被循环复用）'));
    }
    // 出生点不能落在实体物体内部（否则角色出生就被卡住，联机时表现为"按方向键不动"）
    const allObjects = Array.isArray(m.objects) ? (m.objects as MapObject[]) : [];
    const solids = allObjects.filter((o) => (o.layer ?? 'solid') === 'solid');
    spawns.forEach((sp, i) => {
      if (!isFiniteNumber(sp?.x) || !isFiniteNumber(sp?.y)) return;
      for (const o of solids) {
        const box = objectBounds(o);
        if (!box) continue;
        const pad = 4;
        if (
          sp.x > box.x - pad &&
          sp.x < box.x + box.w + pad &&
          sp.y > box.y - pad &&
          sp.y < box.y + box.h + pad
        ) {
          issues.push(
            err(`spawnPoints[${i}]`, `出生点落在物体 ${o.id ?? '(无 id)'}（${o.material}）内部，角色会被卡住`),
          );
          break;
        }
      }
    });
  }

  // ---- 物体 ----
  const ids = new Set<string>();
  let solidCount = 0;
  const objects = m.objects;
  if (!Array.isArray(objects)) {
    issues.push(err('objects', 'objects 必须是数组'));
  } else {
    objects.forEach((obj, i) => {
      const path = `objects[${i}]`;
      validateObject(obj, path, ctx, issues);
      const o = obj as Record<string, unknown>;
      if (typeof o.id === 'string') {
        if (ids.has(o.id)) issues.push(err(`${path}.id`, `id 重复: "${o.id}"`));
        ids.add(o.id);
      }
      if ((o.layer ?? 'solid') === 'solid') solidCount++;
    });
  }

  // ---- 预制件实例 ----
  const prefabs = m.prefabs;
  if (prefabs !== undefined) {
    if (!Array.isArray(prefabs)) {
      issues.push(err('prefabs', 'prefabs 必须是数组'));
    } else {
      prefabs.forEach((inst, i) => {
        const path = `prefabs[${i}]`;
        const it = inst as Record<string, unknown>;
        if (typeof it.ref !== 'string' || !ctx.prefabs[it.ref]) {
          issues.push(
            err(`${path}.ref`, `未知预制件 "${String(it.ref)}"（可用：${Object.keys(ctx.prefabs).join(', ') || '无'}）`),
          );
          return;
        }
        if (!isFiniteNumber(it.x) || !isFiniteNumber(it.y)) {
          issues.push(err(path, '预制件实例坐标必须是有限数字'));
        }
        if (typeof it.id === 'string') {
          if (ids.has(it.id)) issues.push(err(`${path}.id`, `id 重复: "${it.id}"`));
          ids.add(it.id);
        }
        const prefab = ctx.prefabs[it.ref];
        const parts = expandPrefab(prefab, {
          ref: it.ref,
          x: it.x as number,
          y: it.y as number,
          // 与 MapLoader 一致：有显式 id 的实例，部件 id 才是 `${instId}#i`
          id: typeof it.id === 'string' ? it.id : undefined,
        });
        solidCount += parts.length;
        // 松件：每个部件是独立刚体，关节可以指向它（焊接体只能指向实例 id 本身）
        if (typeof it.id === 'string' && (prefab.bodyMode ?? 'loose') !== 'compound') {
          for (const part of parts) {
            if (typeof part.id === 'string' && !ids.has(part.id)) ids.add(part.id);
          }
        }
      });
    }
  }

  // ---- 关节 ----
  const joints = m.joints;
  if (joints !== undefined) {
    if (!Array.isArray(joints)) {
      issues.push(err('joints', 'joints 必须是数组'));
    } else {
      joints.forEach((joint, i) => {
        const path = `joints[${i}]`;
        const j = joint as Record<string, unknown>;
        if (j.type !== 'revolute') {
          issues.push(err(`${path}.type`, '目前只支持 revolute（铰链）关节'));
        }
        const bodyA = j.bodyA;
        if (typeof bodyA !== 'string' || !ids.has(bodyA)) {
          issues.push(err(`${path}.bodyA`, `找不到物体 id "${String(bodyA)}"`));
        }
        if (j.bodyB !== undefined && j.bodyB !== 'world') {
          if (typeof j.bodyB !== 'string' || !ids.has(j.bodyB)) {
            issues.push(err(`${path}.bodyB`, `找不到物体 id "${String(j.bodyB)}"`));
          }
        }
        const anchor = j.anchor as Record<string, unknown> | undefined;
        if (!anchor || !isFiniteNumber(anchor.x) || !isFiniteNumber(anchor.y)) {
          issues.push(err(`${path}.anchor`, '锚点必须是 { x, y } 有限数字'));
        }
        if (j.noCollide !== undefined && typeof j.noCollide !== 'boolean') {
          issues.push(err(`${path}.noCollide`, 'noCollide 必须是布尔值'));
        }
      });
    }
  }

  // ---- 预留字段 ----
  if (m.weaponDropZones !== undefined) {
    if (!Array.isArray(m.weaponDropZones)) {
      issues.push(err('weaponDropZones', '必须是数组'));
    } else {
      m.weaponDropZones.forEach((z, i) => {
        const zz = z as Record<string, unknown>;
        if (!isFiniteNumber(zz?.x) || !isFiniteNumber(zz?.y) || !isFiniteNumber(zz?.w) || !isFiniteNumber(zz?.h)) {
          issues.push(err(`weaponDropZones[${i}]`, '需要 x/y/w/h 有限数字'));
        }
      });
    }
  }
  if (m.autoDrop !== undefined) {
    const ad = m.autoDrop as Record<string, unknown>;
    if (typeof ad !== 'object' || ad === null) {
      issues.push(err('autoDrop', '必须是对象'));
    } else {
      if (ad.enabled !== undefined && typeof ad.enabled !== 'boolean') {
        issues.push(err('autoDrop.enabled', '必须是布尔值'));
      }
      for (const key of ['count', 'intervalMs', 'initial'] as const) {
        if (ad[key] !== undefined && (!isFiniteNumber(ad[key]) || (ad[key] as number) < 0)) {
          issues.push(err(`autoDrop.${key}`, '必须是 >= 0 的数字'));
        }
      }
      if (ad.enabled !== true && (ad.count !== undefined || ad.intervalMs !== undefined)) {
        issues.push(warn('autoDrop', 'enabled 不为 true 时，count/intervalMs 不会生效'));
      }
    }
  }
  if (m.weapons !== undefined) {
    if (!Array.isArray(m.weapons)) {
      issues.push(err('weapons', '必须是数组'));
    } else {
      m.weapons.forEach((it, i) => validateWeaponSpawn(it, `weapons[${i}]`, ctx, issues));
    }
  }
  if (m.items !== undefined) {
    if (!Array.isArray(m.items)) {
      issues.push(err('items', '必须是数组'));
    } else {
      m.items.forEach((it, i) => {
        const o = it as Record<string, unknown>;
        if (typeof o?.type !== 'string') issues.push(err(`items[${i}].type`, '缺少物品类型'));
        else if (ctx.itemIds && !ctx.itemIds.includes(o.type)) {
          issues.push(
            err(
              `items[${i}].type`,
              `未知道具类型 "${o.type}"（可用：${ctx.itemIds.join(', ')}）`,
            ),
          );
        }
        if (!isFiniteNumber(o?.x) || !isFiniteNumber(o?.y)) {
          issues.push(err(`items[${i}]`, '坐标必须是有限数字'));
        }
      });
    }
  }

  if (solidCount > BODY_COUNT_WARN) {
    issues.push(warn('objects', `物理体数量 ${solidCount} 较多（>${BODY_COUNT_WARN}），可能影响性能`));
  }

  return issues;
}

/**
 * 校验单个武器掉落点。
 *
 * 地图的 `weapons[]` 与预制件的 `weapons[]` 字段完全一致，只有坐标系不同
 * （预制件是局部坐标），所以两边共用这一份校验。
 */
function validateWeaponSpawn(
  it: unknown,
  path: string,
  ctx: ValidateContext,
  issues: Issue[],
): void {
  const o = it as Record<string, unknown>;
  if (!isFiniteNumber(o?.x) || !isFiniteNumber(o?.y)) {
    issues.push(err(path, '坐标必须是有限数字'));
  }
  // 模式：默认 fixed（兼容只有 type 的旧格式）
  const mode = o?.mode === undefined ? 'fixed' : o.mode;
  if (mode !== 'fixed' && mode !== 'random') {
    issues.push(err(`${path}.mode`, `mode 只能是 "fixed" 或 "random"（当前 "${String(o.mode)}"）`));
  }
  /** 投放内容 id 可以是武器，也可以是补给道具（医疗包/防弹衣） */
  const isKnownContent = (id: string): boolean =>
    (ctx.weaponIds?.includes(id) ?? false) || (ctx.itemIds?.includes(id) ?? false);
  /** 上下文没提供 id 表时（例如校验预制件里的武器架）无法判断，跳过内容校验 */
  const canCheckContent = ctx.weaponIds !== undefined || ctx.itemIds !== undefined;
  const checkContent = (id: unknown, field: string): void => {
    if (typeof id !== 'string' || !id) {
      issues.push(err(`${path}.${field}`, '需要武器或道具 id 字符串'));
      return;
    }
    if (!canCheckContent) return;
    if (!isKnownContent(id)) {
      issues.push(
        err(
          `${path}.${field}`,
          `未知内容 "${id}"（武器：${(ctx.weaponIds ?? []).join(', ')}；道具：${(ctx.itemIds ?? []).join(', ')}）`,
        ),
      );
    }
  };
  if (mode === 'fixed') {
    if (typeof o?.item === 'string') {
      checkContent(o.item, 'item');
      if (typeof o?.weapon === 'string' || typeof o?.type === 'string') {
        issues.push(warn(path, 'item 与 weapon/type 同时存在：以 item 为准，建议删掉多余的字段'));
      }
    } else if (typeof o?.weapon === 'string') checkContent(o.weapon, 'weapon');
    else if (typeof o?.type === 'string') checkContent(o.type, 'type');
    else issues.push(err(path, '固定模式需要 item / weapon（或旧字段 type）'));
  }
  if (mode === 'random' && o?.pool !== undefined) {
    if (!Array.isArray(o.pool) || o.pool.length === 0) {
      issues.push(err(`${path}.pool`, 'pool 必须是非空数组（不填 = 全部武器）'));
    } else {
      (o.pool as unknown[]).forEach((id, k) => checkContent(id, `pool[${k}]`));
    }
  }
  if (o?.respawnMs !== undefined && (!isFiniteNumber(o.respawnMs) || o.respawnMs < 0)) {
    issues.push(err(`${path}.respawnMs`, '刷新间隔必须 >= 0（0 = 不刷新）'));
  }
  if (o?.maxRespawns !== undefined && (!isFiniteNumber(o.maxRespawns) || o.maxRespawns < 0)) {
    issues.push(err(`${path}.maxRespawns`, '刷新次数必须 >= 0（不填 = 无限）'));
  }
}

/** 校验一个预制件 */
export function validatePrefab(prefab: unknown, ctx: ValidateContext): Issue[] {
  const issues: Issue[] = [];
  if (!prefab || typeof prefab !== 'object') return [err('prefab', '不是对象')];
  const p = prefab as Record<string, unknown>;

  if (p.version !== PREFAB_FORMAT_VERSION) {
    issues.push(err('version', `预制件版本 ${String(p.version)} 与当前支持版本 ${PREFAB_FORMAT_VERSION} 不一致`));
  }
  if (typeof p.id !== 'string' || p.id.trim() === '') issues.push(err('id', '预制件 id 不能为空'));
  if (typeof p.name !== 'string' || p.name.trim() === '') issues.push(warn('name', '建议填写可读名称'));
  if (p.bodyMode !== undefined && p.bodyMode !== 'loose' && p.bodyMode !== 'compound') {
    issues.push(err('bodyMode', `bodyMode 只能是 "loose" 或 "compound"（当前 "${String(p.bodyMode)}"）`));
  }

  const parts = p.parts;
  if (!Array.isArray(parts) || parts.length === 0) {
    issues.push(err('parts', '预制件至少需要 1 个部件'));
  } else {
    parts.forEach((part, i) => validateObject(part, `parts[${i}]`, ctx, issues));

    // ---- 部件 id：预制件部件**禁止**带 id ----
    // 部件的真实 id 是实例化时按 `${实例id}#序号` 生成的；写死 id 会让同一个预制件的
    // 多个实例撞 id → buildMap 报“物体 id 重复”，联机的销毁事件会作用到别的实例上。
    const partIds = new Map<string, number>();
    parts.forEach((part, i) => {
      const id = (part as Record<string, unknown>)?.id;
      if (id === undefined) return;
      if (typeof id !== 'string' || id.trim() === '') {
        issues.push(err(`${'parts[' + i + '].id'}`, '部件 id 请直接删掉（预制件部件不应有 id）'));
        return;
      }
      const prev = partIds.get(id);
      if (prev !== undefined) {
        issues.push(err(`parts[${i}].id`, `部件 id 重复: "${id}"（与 parts[${prev}] 相同）→ 多个实例会撞 id，请删掉部件 id`));
      } else {
        partIds.set(id, i);
      }
      if (prev === undefined) {
        issues.push(
          err(`parts[${i}].id`, `预制件部件不要写 id（"${id}"）：部件 id 由实例化时自动生成，写死会让多个实例撞 id`),
        );
      }
    });

    // ---- 内部关节（只对松件有意义：焊接体整体就是一个刚体）----
    const joints = p.joints;
    if (joints !== undefined) {
      if (!Array.isArray(joints)) {
        issues.push(err('joints', 'joints 必须是数组'));
      } else if (p.bodyMode === 'compound') {
        issues.push(err('joints', '焊接体（bodyMode: "compound"）内部关节无意义，请改用 loose 或删除 joints'));
      } else {
        joints.forEach((joint, k) => {
          const path = `joints[${k}]`;
          const j = joint as Record<string, unknown>;
          const inRange = (v: unknown): v is number =>
            typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < parts.length;
          if (!inRange(j.bodyA)) {
            issues.push(err(`${path}.bodyA`, `bodyA 必须是 0~${parts.length - 1} 的部件下标`));
          }
          if (j.bodyB !== undefined && j.bodyB !== 'world' && !inRange(j.bodyB)) {
            issues.push(err(`${path}.bodyB`, `bodyB 必须是部件下标、"world" 或省略（当前 ${String(j.bodyB)}）`));
          }
          if (j.bodyA === j.bodyB) {
            issues.push(err(`${path}.bodyB`, '两端不能是同一个部件'));
          }
          const anchor = j.anchor as Record<string, unknown> | undefined;
          if (!anchor || !isFiniteNumber(anchor.x) || !isFiniteNumber(anchor.y)) {
            issues.push(err(`${path}.anchor`, '锚点必须是 { x, y } 有限数字（局部坐标）'));
          }
          if (j.noCollide !== undefined && typeof j.noCollide !== 'boolean') {
            issues.push(err(`${path}.noCollide`, 'noCollide 必须是布尔值'));
          }
        });
      }
    }

    // ---- 预制件自带的武器掉落点（局部坐标）----
    const weapons = p.weapons;
    if (weapons !== undefined) {
      if (!Array.isArray(weapons)) {
        issues.push(err('weapons', 'weapons 必须是数组'));
      } else {
        weapons.forEach((it, i) => validateWeaponSpawn(it, `weapons[${i}]`, ctx, issues));
      }
    }

    if (p.bodyMode === 'compound') {
      // 焊接体只能有一套物理属性 → 取面积最大部件的材质
      const materials = new Set(parts.map((part) => (part as Record<string, unknown>)?.material).filter(Boolean));
      if (materials.size > 1) {
        issues.push(
          warn(
            'parts',
            `焊接体包含 ${materials.size} 种材质（${[...materials].join(', ')}），物理属性只会取「面积最大部件」的材质；如需逐块材质差异请改用 loose`,
          ),
        );
      }
    }
  }
  return issues;
}

/** 校验 materials.json */
export function validateMaterialsFile(
  file: unknown,
  opts: { textureExists?: (path: string) => boolean } = {},
): Issue[] {
  const issues: Issue[] = [];
  if (!file || typeof file !== 'object') return [err('materials', '不是对象')];
  const f = file as Partial<MaterialsFile>;
  if (f.version !== 1) issues.push(err('version', '材质表版本应为 1'));

  const table = f.materials;
  if (!table || typeof table !== 'object') {
    issues.push(err('materials', '缺少 materials 对象'));
    return issues;
  }

  for (const [id, def] of Object.entries(table)) {
    const path = `materials.${id}`;
    if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(id)) {
      issues.push(err(path, 'id 只能包含字母、数字、下划线，且以字母开头'));
    }
    if (!def || typeof def !== 'object') {
      issues.push(err(path, '不是对象'));
      continue;
    }
    if (typeof def.name !== 'string' || def.name.trim() === '') {
      issues.push(warn(`${path}.name`, '建议填写中文名称'));
    }
    for (const key of ['durability', 'bounce', 'density', 'friction', 'frictionStatic'] as const) {
      if (!isFiniteNumber(def[key])) issues.push(err(`${path}.${key}`, '必须是有限数字'));
    }
    if (isFiniteNumber(def.durability) && def.durability < 0) {
      issues.push(err(`${path}.durability`, '耐受度不能为负'));
    }
    if (def.elasticity !== undefined && !isFiniteNumber(def.elasticity)) {
      issues.push(err(`${path}.elasticity`, '弹性必须是有限数字'));
    }
    for (const key of ['friction', 'frictionStatic', 'bounce', 'elasticity'] as const) {
      const v = def[key];
      if (isFiniteNumber(v) && (v < 0 || v > 1)) {
        issues.push(warn(`${path}.${key}`, `${v} 超出常规范围 0~1`));
      }
    }
    if (isFiniteNumber(def.density) && def.density <= 0) {
      issues.push(err(`${path}.density`, '密度必须 > 0'));
    }
    if (typeof def.color !== 'string' || !/^#?[0-9a-fA-F]{6}$/.test(def.color)) {
      issues.push(err(`${path}.color`, '颜色必须是 hex 字符串，如 "#8b5a2b"'));
    }

    // ---- 贴图 ----
    if (def.texture !== undefined) {
      if (typeof def.texture !== 'string' || def.texture.trim() === '') {
        issues.push(err(`${path}.texture`, '贴图必须是非空字符串（路径或 data: URL）'));
      } else if (def.texture.startsWith('data:')) {
        if (def.texture.length > 200_000) {
          issues.push(warn(`${path}.texture`, `内联贴图约 ${Math.round(def.texture.length / 1024)}KB，会明显撑大 JSON，建议改用文件路径`));
        }
      } else if (opts.textureExists && !opts.textureExists(def.texture)) {
        issues.push(err(`${path}.texture`, `贴图文件不存在于 public/ 下：${def.texture}`));
      }
    }
    if (def.opacity !== undefined) {
      if (!isFiniteNumber(def.opacity)) {
        issues.push(err(`${path}.opacity`, '透明度必须是数字'));
      } else if (def.opacity < 0 || def.opacity > 1) {
        issues.push(warn(`${path}.opacity`, `${def.opacity} 超出范围 0~1`));
      }
    }
    if (def.textureMode !== undefined && def.textureMode !== 'tile' && def.textureMode !== 'stretch') {
      issues.push(err(`${path}.textureMode`, '只能是 "tile" 或 "stretch"'));
    }
    if (def.hardness !== undefined) {
      if (!isFiniteNumber(def.hardness) || def.hardness < 0) {
        issues.push(err(`${path}.hardness`, '硬度必须 >= 0 的数字'));
      }
    }
    if (def.explosive !== undefined) {
      const ex = def.explosive;
      if (!ex || typeof ex !== 'object') {
        issues.push(err(`${path}.explosive`, '爆炸配置必须是对象'));
      } else {
        if (ex.damage !== undefined && (!isFiniteNumber(ex.damage) || ex.damage < 0)) {
          issues.push(err(`${path}.explosive.damage`, '爆炸伤害必须 >= 0 的数字'));
        }
        if (ex.radius !== undefined && (!isFiniteNumber(ex.radius) || ex.radius < 1 || ex.radius > 1200)) {
          issues.push(err(`${path}.explosive.radius`, '爆炸范围必须是 1~1200 的数字'));
        }
        if (ex.knockback !== undefined && (!isFiniteNumber(ex.knockback) || ex.knockback < 0 || ex.knockback > 80)) {
          issues.push(err(`${path}.explosive.knockback`, '击退强度必须是 0~80 的数字'));
        }
        if (ex.damage === 0 && ex.radius !== undefined) {
          issues.push(warn(`${path}.explosive`, '伤害为 0：只会推动刚体，不会掉血'));
        }
      }
    }
    if (def.glow !== undefined) {
      const g = def.glow;
      if (!g || typeof g !== 'object') {
        issues.push(err(`${path}.glow`, '发光配置必须是对象'));
      } else {
        if (g.color !== undefined && !/^#[0-9a-fA-F]{6}$/.test(String(g.color))) {
          issues.push(err(`${path}.glow.color`, '颜色必须是 #rrggbb'));
        }
        if (g.brightness !== undefined) {
          if (!isFiniteNumber(g.brightness) || g.brightness < 0 || g.brightness > 3) {
            issues.push(err(`${path}.glow.brightness`, '亮度必须是 0~3 的数字'));
          }
        }
        if (g.radius !== undefined) {
          if (!isFiniteNumber(g.radius) || g.radius < 1 || g.radius > 400) {
            issues.push(err(`${path}.glow.radius`, '范围必须是 1~400 的数字'));
          }
        }
        if (g.mode !== undefined && !['constant', 'pulse', 'flicker'].includes(String(g.mode))) {
          issues.push(err(`${path}.glow.mode`, '发光方式只能是 constant / pulse / flicker'));
        }
      }
    }
    if (def.damagePerSecond !== undefined) {
      if (!isFiniteNumber(def.damagePerSecond) || def.damagePerSecond < 0) {
        issues.push(err(`${path}.damagePerSecond`, '接触伤害（每秒）必须 >= 0 的数字'));
      } else if (def.damagePerSecond > 100) {
        issues.push(warn(`${path}.damagePerSecond`, `${def.damagePerSecond}/秒 偏高（玩家满血 100），1 秒内会致死`));
      }
    }
    if (def.damageMultiplier !== undefined) {
      if (!isFiniteNumber(def.damageMultiplier) || def.damageMultiplier < 0) {
        issues.push(err(`${path}.damageMultiplier`, '受伤倍率必须 >= 0 的数字'));
      }
    }
    if (def.stickable !== undefined && typeof def.stickable !== 'boolean') {
      issues.push(err(`${path}.stickable`, 'stickable 必须是布尔值（不填 = 按硬度判定）'));
    }
    for (const key of ['bulletBounce', 'bulletPierce', 'destructible', 'fixed'] as const) {
      const v = def[key];
      if (v !== undefined && typeof v !== 'boolean') {
        issues.push(err(`${path}.${key}`, '必须是 true / false'));
      }
    }
  }
  return issues;
}

/** 便捷入口：把材料表 + 预制件表（+ 可选道具表）打包成上下文 */
export function makeContext(
  materialIds: string[],
  prefabs: PrefabData[],
  itemIds?: string[],
  weaponIds?: string[],
): ValidateContext {
  const table: Record<string, PrefabData> = {};
  for (const p of prefabs) table[p.id] = p;
  return { materialIds, prefabs: table, itemIds, weaponIds };
}

/** 类型收窄辅助：把 unknown 当 MapData 使用（调用前应先 validateMap） */
export function asMapData(map: unknown): MapData {
  return map as MapData;
}

export function asMapObjects(map: MapData): MapObject[] {
  return map.objects ?? [];
}

/** 物体的包围盒（世界坐标）；多边形用顶点极值近似。用于出生点/摆放合法性检查 */
function objectBounds(o: MapObject): { x: number; y: number; w: number; h: number } | null {
  if (o.type === 'rect') return { x: o.x, y: o.y, w: o.w, h: o.h };
  if (o.type === 'circle') return { x: o.x - o.radius, y: o.y - o.radius, w: o.radius * 2, h: o.radius * 2 };
  if (o.type === 'polygon') {
    const verts = o.vertices ?? [];
    if (verts.length > 0) {
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const v of verts) {
        minX = Math.min(minX, v.x);
        minY = Math.min(minY, v.y);
        maxX = Math.max(maxX, v.x);
        maxY = Math.max(maxY, v.y);
      }
      // 多边形顶点是相对中心的局部坐标
      return { x: o.x + minX, y: o.y + minY, w: maxX - minX, h: maxY - minY };
    }
    if (o.radius) {
      return { x: o.x - o.radius, y: o.y - o.radius, w: o.radius * 2, h: o.radius * 2 };
    }
  }
  return null;
}
